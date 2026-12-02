import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { AsyncLocalStorage } from 'node:async_hooks';
import { createServer, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { FeatureflipClient } from '../src/client.js';
import { createNodePlatform } from '../src/platform/node.js';
import type { FlagDto } from '../src/core/types.js';

// #6341: Next.js replaces `globalThis.fetch` with a wrapper that memoizes GET
// requests for the lifetime of a request, keyed by URL + headers, through an
// AsyncLocalStorage-backed React.cache. The SDK's stream listeners and poll
// timer inherit the async context of whatever first initialised the client, so
// a client created inside a Server Component ran every later refetch inside that
// (finished) request's scope: the first `flag.updated` refetch reached the
// network, every later one was answered from the memo, and the flag served the
// stale value forever.
//
// This stub reproduces Next's contract (next/dist/server/lib/dedupe-fetch.js,
// verified against 16.4.6): GET/HEAD is memoized per request scope, a request
// carrying `init.signal` is never memoized ("effectively the opt-out
// mechanism"), and `init.cache` is NOT part of the key, so `cache: 'no-store'`
// alone does not opt out.
const requestScope = new AsyncLocalStorage<Map<string, Promise<Response>>>();

function nextLikeDedupeFetch(realFetch: typeof fetch): typeof fetch {
  return (input, init) => {
    const memo = requestScope.getStore();
    if (!memo || init?.signal) return realFetch(input, init);
    const method = (init?.method ?? 'GET').toUpperCase();
    if (method !== 'GET' && method !== 'HEAD') return realFetch(input, init);
    const url = input instanceof Request ? input.url : String(input);
    let hit = memo.get(url);
    if (!hit) {
      hit = realFetch(input, init);
      memo.set(url, hit);
    }
    return hit.then((response) => response.clone());
  };
}

function boolFlag(enabled: boolean, version: number): FlagDto {
  return {
    key: 'promo-banner',
    version,
    type: 'Boolean',
    enabled,
    variations: [
      { key: 'on', value: true },
      { key: 'off', value: false },
    ],
    rules: [],
    fallthrough: { type: 'Fixed', variation: 'on' },
    offVariation: 'off',
  };
}

describe('framework-patched fetch (#6341)', () => {
  let server: Server;
  let baseUrl: string;
  let flag: FlagDto;
  let stream: ServerResponse | null;
  const requests: string[] = [];
  const realFetch = globalThis.fetch;

  beforeEach(async () => {
    flag = boolFlag(true, 1);
    stream = null;
    requests.length = 0;
    server = createServer((req, res) => {
      requests.push(`${req.method} ${req.url}`);
      if (req.url === '/v1/sdk/stream') {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' });
        res.flushHeaders();
        stream = res;
        return;
      }
      if (req.url === '/v1/sdk/flags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ environment: 'test', version: 1, flags: [flag], segments: [] }));
        return;
      }
      if (req.url === '/v1/sdk/flags/promo-banner') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(flag));
        return;
      }
      res.writeHead(202);
      res.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    globalThis.fetch = nextLikeDedupeFetch(realFetch);
  });

  afterEach(async () => {
    await FeatureflipClient.resetForTesting();
    globalThis.fetch = realFetch;
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  const refetches = () => requests.filter((r) => r === 'GET /v1/sdk/flags/promo-banner').length;

  it('platform.fetch reaches the network on every call inside one request scope', async () => {
    const platform = createNodePlatform();

    await requestScope.run(new Map(), async () => {
      await platform.fetch(`${baseUrl}/v1/sdk/flags/promo-banner`);
      await platform.fetch(`${baseUrl}/v1/sdk/flags/promo-banner`);
    });

    expect(refetches()).toBe(2);
  });

  it('applies every flag.updated when the client was created inside a request', async () => {
    // Created and initialised inside a "request", as a Server Component would.
    const client = await requestScope.run(new Map(), async () => {
      const c = FeatureflipClient.get(
        { sdkKey: 'test-key', baseUrl },
        createNodePlatform(),
      );
      await c.waitForInitialization();
      return c;
    });
    await vi.waitFor(() => expect(stream).not.toBeNull());
    expect(client.boolVariation('promo-banner', {}, false)).toBe(true);

    flag = boolFlag(false, 2);
    stream!.write('event: flag.updated\ndata: {"key":"promo-banner"}\n\n');
    await vi.waitFor(() => expect(client.boolVariation('promo-banner', {}, true)).toBe(false));

    flag = boolFlag(true, 3);
    stream!.write('event: flag.updated\ndata: {"key":"promo-banner"}\n\n');
    await vi.waitFor(() => expect(client.boolVariation('promo-banner', {}, false)).toBe(true), {
      timeout: 3000,
    });
    expect(refetches()).toBe(2);
  });
});
