// Prints the markdown tables used in docs/load-report.md from docs/results/*.json,
// so every number in the report comes from a raw result file.
import { readFileSync, readdirSync } from 'node:fs';

interface Result {
  label: string; mode: string; vus: number; keys: number;
  headline: {
    requests: number; requestsPerSecond: number; errorRate: number | null;
    ttftMs: { p50: number; p95: number; p99: number; max: number } | null;
    gateway: { cpuPercentAvg: number; cpuPercentMax: number; rssMbAvg: number; rssMbMax: number };
    fakeUpstream: { cpuPercentAvg: number };
  };
  upstreamStats: { started: number; completed: number; aborted: number; active: number };
  gatewayUsageCounts: { cancelled: number };
}

const dir = 'docs/results';
// Raw results live in one subfolder per group; profiles/ and probes/ are not part of the tables.
const all = new Map<string, Result>(readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith('.json') && !/^(profiles|probes)\//.test(f)).map((f) => {
  const r = JSON.parse(readFileSync(`${dir}/${f}`, 'utf8')) as Result;
  return [r.label, r];
}));
const f1 = (n: number | undefined) => (n === undefined ? '-' : n.toFixed(1));
const pct = (n: number | null) => (n === null ? '-' : `${(100 * n).toFixed(2)}%`);
const TIERS = [10, 100, 500, 1000];

function row(r: Result | undefined, name: string): string {
  if (!r) return `| ${name} | missing |`;
  const h = r.headline;
  return `| ${name} | ${f1(h.requestsPerSecond)} | ${f1(h.ttftMs?.p50)} | ${f1(h.ttftMs?.p95)} | ${f1(h.ttftMs?.p99)} | ${pct(h.errorRate)} | ${f1(h.gateway.cpuPercentAvg)} / ${f1(h.gateway.cpuPercentMax)} | ${f1(h.gateway.rssMbAvg)} / ${f1(h.gateway.rssMbMax)} | ${f1(h.fakeUpstream.cpuPercentAvg)} | ${r.upstreamStats.active} |`;
}
const HEAD = '| Run | req/s | TTFT p50 ms | p95 | p99 | errors | gateway CPU % avg / max | gateway RSS MB avg / max | fake upstream CPU % avg | upstream streams open after |\n|---|---|---|---|---|---|---|---|---|---|';

for (const keys of [1, 10]) {
  console.log(`\n### ${keys === 1 ? 'Single key' : '10 keys'}\n\n${HEAD}`);
  for (const v of TIERS) for (const run of [1, 2]) console.log(row(all.get(`vus${v}-${keys}key-run${run}`), `${v} VUs, run ${run}`));
}

console.log('\n### Run-to-run difference (run 2 minus run 1)\n\n| Tier | req/s | TTFT p50 ms | p95 | p99 | gateway CPU % avg |\n|---|---|---|---|---|---|');
for (const keys of [1, 10]) for (const v of TIERS) {
  const a = all.get(`vus${v}-${keys}key-run1`)?.headline;
  const b = all.get(`vus${v}-${keys}key-run2`)?.headline;
  if (!a || !b) continue;
  const d = (x: number | undefined, y: number | undefined) => (x === undefined || y === undefined ? '-' : (y - x >= 0 ? '+' : '') + (y - x).toFixed(1));
  console.log(`| ${v} VUs, ${keys} key${keys > 1 ? 's' : ''} | ${d(a.requestsPerSecond, b.requestsPerSecond)} | ${d(a.ttftMs?.p50, b.ttftMs?.p50)} | ${d(a.ttftMs?.p95, b.ttftMs?.p95)} | ${d(a.ttftMs?.p99, b.ttftMs?.p99)} | ${d(a.gateway.cpuPercentAvg, b.gateway.cpuPercentAvg)} |`);
}

console.log(`\n### Before and after the optimization (single key)\n\n${HEAD}`);
for (const v of TIERS) {
  console.log(row(all.get(`before-vus${v}-1key`), `${v} VUs, before`));
  for (const run of [1, 2]) console.log(row(all.get(`vus${v}-1key-run${run}`), `${v} VUs, after run ${run}`));
}

for (const [title, prefix] of [['Client disconnects, 10 s streams cut at 5 s', 'disconnect-vus'], ['Client disconnects, first attempt: 800 ms streams cut at 400 ms', 'disconnect-short-vus']] as const) {
  console.log(`\n### ${title}\n\n| Tier | k6 requests (cut or failed) | upstream streams started | aborted by gateway | ran to completion | gateway rows: cancelled / error | upstream streams open after |\n|---|---|---|---|---|---|---|`);
  for (const v of TIERS) {
    const r = all.get(`${prefix}${v}`) as (Result & { gatewayUsageCounts: { errors: number } }) | undefined;
    if (!r) continue;
    console.log(`| ${v} VUs | ${r.headline.requests} | ${r.upstreamStats.started} | ${r.upstreamStats.aborted} | ${r.upstreamStats.completed} | ${r.gatewayUsageCounts.cancelled} / ${r.gatewayUsageCounts.errors} | ${r.upstreamStats.active} |`);
  }
}

console.log(`\n### Interleaved before/after pairs, 1000 VUs, single key\n\n${HEAD}`);
const ab: Record<'before' | 'after', Result[]> = { before: [], after: [] };
for (const i of [1, 2, 3]) for (const v of ['before', 'after'] as const) {
  const r = all.get(`ab${i}-${v}-vus1000`);
  if (r) ab[v].push(r);
  console.log(row(r, `pair ${i}, ${v}`));
}
const mean = (rs: Result[], f: (h: Result['headline']) => number | undefined) => rs.reduce((s, r) => s + (f(r.headline) ?? 0), 0) / Math.max(1, rs.length);
console.log('\n| Mean of 3 | req/s | TTFT p50 ms | p95 | p99 | gateway CPU % avg | gateway RSS MB max |\n|---|---|---|---|---|---|---|');
for (const v of ['before', 'after'] as const) {
  const rs = ab[v];
  console.log(`| ${v} | ${f1(mean(rs, (h) => h.requestsPerSecond))} | ${f1(mean(rs, (h) => h.ttftMs?.p50))} | ${f1(mean(rs, (h) => h.ttftMs?.p95))} | ${f1(mean(rs, (h) => h.ttftMs?.p99))} | ${f1(mean(rs, (h) => h.gateway.cpuPercentAvg))} | ${f1(mean(rs, (h) => h.gateway.rssMbMax))} |`);
}

console.log('\n### Host load average (1 min) at start of each run\n');
console.log([...all.values()].filter((r) => (r as any).hostLoadAverage1m).map((r) => `${r.label}: ${(r as any).hostLoadAverage1m.atStart}`).join(', ') || '(not recorded)');
