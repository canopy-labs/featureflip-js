/**
 * In-process flag-evaluation microbenchmark (@featureflip/js shared evaluator,
 * the same core @featureflip/node uses).
 *
 * Measures only `evaluate(flag, context, deps, allFlags)`: no network, no
 * store lookup, no event queue. Scenarios are the `bench-*` flagVectors in
 * tests/golden/vectors.json, built the same way tests/golden.test.ts builds them.
 * Each evaluation is timed individually with process.hrtime.bigint().
 *
 * Run (plain Node, not vitest; Node 22.6+ strips the types natively):
 *   npm install
 *   npm run bench            # from packages/js-sdk
 *
 * Env: FEATUREFLIP_BENCH_WARMUP (default 100000), FEATUREFLIP_BENCH_ITERATIONS (default 200000).
 * Output: one compact JSON line per scenario on stdout; everything else on stderr.
 */
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { evaluate } from '../src/core/evaluator.ts';
import type { EvaluatorDeps } from '../src/core/evaluator.ts';

interface Vector {
  id: string;
  flagKey: string;
  flags: Array<{ key: string }>;
  segments: Array<{ key: string }>;
  context?: { userId: string; attributes: Record<string, unknown> };
  wireContext?: Record<string, unknown>;
  expected: { variation: string; reason: { kind: string; ruleId?: string } };
}

const md5 = (s: string): Uint8Array => new Uint8Array(createHash('md5').update(s).digest());

function envInt(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number.parseInt(raw, 10);
  if (!Number.isInteger(n) || n <= 0) {
    console.error(`${name} must be a positive integer, got "${raw}"`);
    process.exit(2);
  }
  return n;
}

const warmup = envInt('FEATUREFLIP_BENCH_WARMUP', 100000);
const iterations = envInt('FEATUREFLIP_BENCH_ITERATIONS', 200000);

const fixture = JSON.parse(
  readFileSync(new URL('../tests/golden/vectors.json', import.meta.url), 'utf8'),
) as { flagVectors: Vector[] };
const scenarios = fixture.flagVectors.filter((v) => v.id.startsWith('bench-'));
if (scenarios.length === 0) {
  console.error('no bench-* flagVectors found in tests/golden/vectors.json');
  process.exit(1);
}

const runtime = `Node.js ${process.version}`;
let sink = 0;

for (const v of scenarios) {
  // Everything below is built once, outside the timed loop.
  const allFlags: Record<string, never> = {};
  for (const f of v.flags) allFlags[f.key] = f as never;
  const segmentMap = new Map(v.segments.map((s) => [s.key, s]));
  const deps: EvaluatorDeps = {
    md5,
    getSegment: segmentMap.size > 0 ? (key: string) => segmentMap.get(key) as never : undefined,
  };
  const ctx: Record<string, unknown> = v.wireContext
    ? { ...v.wireContext }
    : { userId: v.context!.userId, ...v.context!.attributes };
  const targetFlag = allFlags[v.flagKey];

  // Correctness gate.
  const r = evaluate(targetFlag, ctx, deps, allFlags);
  const wantRule = v.expected.reason.ruleId;
  if (
    r.variationKey !== v.expected.variation ||
    r.reason !== v.expected.reason.kind ||
    (wantRule != null && r.ruleId !== wantRule)
  ) {
    console.error(
      `correctness gate failed for ${v.id}: got variation=${r.variationKey} reason=${r.reason} ruleId=${r.ruleId}; ` +
        `expected variation=${v.expected.variation} reason=${v.expected.reason.kind} ruleId=${wantRule}`,
    );
    process.exit(1);
  }

  for (let i = 0; i < warmup; i++) {
    sink += evaluate(targetFlag, ctx, deps, allFlags).variationKey.length;
  }

  const durations = new Float64Array(iterations);
  for (let i = 0; i < iterations; i++) {
    const t0 = process.hrtime.bigint();
    const res = evaluate(targetFlag, ctx, deps, allFlags);
    const t1 = process.hrtime.bigint();
    durations[i] = Number(t1 - t0);
    sink += res.variationKey.length;
  }

  durations.sort();
  let total = 0;
  for (let i = 0; i < iterations; i++) total += durations[i];
  const p50Ns = durations[Math.ceil(0.5 * iterations) - 1];
  const p99Ns = durations[Math.ceil(0.99 * iterations) - 1];
  const meanNs = Math.round(total / iterations);

  console.log(
    JSON.stringify({
      featureflipBench: 1,
      sdk: 'node',
      scenario: v.id,
      warmup,
      iterations,
      p50Ns,
      p99Ns,
      meanNs,
      runtime,
    }),
  );
}

console.error(`sink=${sink}`);
