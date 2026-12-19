// One benchmark run: starts the fake upstream and the gateway as separate
// processes, runs k6, samples both processes' CPU time and RSS once per
// second, and writes one JSON file with everything measured.
//
// node bench/run.ts --vus 100 --keys 1 --duration 60s --label vus100-1key-run1 [--mode complete|disconnect]
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import { parseArgs } from 'node:util';

const { values: a } = parseArgs({ options: {
  vus: { type: 'string', default: '10' }, keys: { type: 'string', default: '1' }, duration: { type: 'string', default: '60s' },
  label: { type: 'string' }, mode: { type: 'string', default: 'complete' }, out: { type: 'string', default: 'docs/results' },
  'gateway-args': { type: 'string', default: '' }, stagger: { type: 'string', default: '5' },
} });
const label = a.label ?? `vus${a.vus}-keys${a.keys}-${a.mode}`;
const GATEWAY = 'http://127.0.0.1:8090';
const FAKE = 'http://127.0.0.1:9190';
const ADMIN = { authorization: 'Bearer admin-bench-token' };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function start(args: string[], env: Record<string, string> = {}): ChildProcess {
  const p = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], { env: { ...process.env, ...env }, stdio: ['ignore', 'inherit', 'inherit'] });
  return p;
}

async function waitUp(url: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(url);
      return;
    } catch {
      await sleep(100);
    }
  }
  throw new Error(`${url} did not start`);
}

/** Cumulative CPU seconds and RSS (MB) from ps. */
function psSample(pid: number): { cpuS: number; rssMb: number } {
  const [time, rss] = execFileSync('ps', ['-o', 'time=,rss=', '-p', String(pid)], { encoding: 'utf8' }).trim().split(/\s+/);
  const parts = time!.split(':').map(Number);
  const cpuS = parts.reduce((s, v) => s * 60 + v, 0);
  return { cpuS, rssMb: Number(rss) / 1024 };
}

function summarizeSamples(samples: { t: number; cpuS: number; rssMb: number }[]) {
  const cpu: number[] = [];
  for (let i = 1; i < samples.length; i++) {
    cpu.push((100 * (samples[i]!.cpuS - samples[i - 1]!.cpuS)) / ((samples[i]!.t - samples[i - 1]!.t) / 1000));
  }
  const rss = samples.map((s) => s.rssMb);
  const avg = (xs: number[]) => xs.reduce((s, x) => s + x, 0) / Math.max(1, xs.length);
  return {
    cpuPercentAvg: +avg(cpu).toFixed(1), cpuPercentMax: +Math.max(...cpu).toFixed(1),
    rssMbAvg: +avg(rss).toFixed(1), rssMbMax: +Math.max(...rss).toFixed(1),
    cpuPercentSeries: cpu.map((c) => +c.toFixed(1)), rssMbSeries: rss.map((r) => +r.toFixed(1)),
  };
}

rmSync('bench/out', { recursive: true, force: true });
mkdirSync('bench/out', { recursive: true });
mkdirSync(a.out!, { recursive: true });

const fake = start(['src/fake-upstream/main.ts', 'bench/fake-profiles.json', '9190']);
const gwArgs = a['gateway-args'] ? a['gateway-args'].split(' ') : [];
const gateway = start([...gwArgs, 'src/main.ts', 'config/bench.json']);
try {
  await waitUp(`${FAKE}/_stats`);
  await waitUp(`${GATEWAY}/healthz`);
  // Warm-up: a few requests so JIT and connection pools are not in the numbers.
  for (let i = 0; i < 20; i++) {
    await (await fetch(`${GATEWAY}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer sk-bench-key-0' }, body: JSON.stringify({ model: 'bench-model', stream: true, max_tokens: 64, messages: [{ role: 'user', content: 'warm up' }] }) })).text();
  }
  await fetch(`${FAKE}/_stats?reset=1`);

  const samples: Record<'gateway' | 'fake', { t: number; cpuS: number; rssMb: number }[]> = { gateway: [], fake: [] };
  const sampler = setInterval(() => {
    const t = Date.now();
    samples.gateway.push({ t, ...psSample(gateway.pid!) });
    samples.fake.push({ t, ...psSample(fake.pid!) });
  }, 1000);

  const summaryPath = `bench/out/k6-summary.json`;
  const loadBefore = os.loadavg();
  const k6Started = Date.now();
  const k6 = spawn('k6', ['run', '--quiet', '--summary-export', summaryPath, 'bench/stream.js'], {
    env: { ...process.env, GATEWAY, VUS: a.vus!, KEYS: a.keys!, DURATION: a.duration!, MODE: a.mode!, STAGGER_S: a.stagger! },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  await new Promise((r) => k6.on('exit', r));
  const k6Seconds = (Date.now() - k6Started) / 1000;
  const loadAfter = os.loadavg();
  clearInterval(sampler);

  // Let in-flight cancellations settle, then read both sides' counters.
  await sleep(2000);
  const upstream = await (await fetch(`${FAKE}/_stats`)).json();
  const since = k6Started - 1000;
  const usage = await (await fetch(`${GATEWAY}/admin/usage?hours=1`, { headers: ADMIN })).json();
  const gwCounts = usage.keys.reduce((acc: Record<string, number>, k: Record<string, number>) => {
    for (const f of ['attempts', 'ok', 'errors', 'cancelled']) acc[f] = (acc[f] ?? 0) + k[f]!;
    return acc;
  }, {});
  const k6Summary = JSON.parse(readFileSync(summaryPath, 'utf8'));
  const m = k6Summary.metrics;
  const reqs = m.http_reqs?.count ?? 0;
  const result = {
    label, mode: a.mode, staggerSeconds: Number(a.stagger), vus: Number(a.vus), keys: Number(a.keys), duration: a.duration, gatewayArgs: a['gateway-args'],
    startedAt: new Date(k6Started).toISOString(), k6WallSeconds: k6Seconds,
    headline: {
      requests: reqs,
      requestsPerSecond: +(m.http_reqs?.rate ?? 0).toFixed(1),
      ttftMs: m.ttft_ms ? { p50: m.ttft_ms.med, p95: m.ttft_ms['p(95)'], p99: m.ttft_ms['p(99)'], max: m.ttft_ms.max } : null,
      durationMs: { p50: m.http_req_duration.med, p95: m.http_req_duration['p(95)'], p99: m.http_req_duration['p(99)'] },
      errorRate: m.stream_ok ? +(1 - m.stream_ok.value).toFixed(5) : null,
      gateway: summarizeSamples(samples.gateway),
      fakeUpstream: summarizeSamples(samples.fake),
    },
    hostLoadAverage1m: { atStart: +loadBefore[0]!.toFixed(2), atEnd: +loadAfter[0]!.toFixed(2) },
    upstreamStats: upstream,
    gatewayUsageCounts: gwCounts,
    upstreamAllTerminated: upstream.active === 0,
    machine: { cpu: os.cpus()[0]?.model, cores: os.cpus().length, memoryGb: Math.round(os.totalmem() / 2 ** 30), os: `${os.type()} ${os.release()}`, node: process.version, k6: execFileSync('k6', ['version'], { encoding: 'utf8' }).trim() },
    k6: k6Summary,
    sinceMs: since,
  };
  writeFileSync(`${a.out}/${label}.json`, JSON.stringify(result, null, 2));
  const h = result.headline;
  console.log(`${label}: ${h.requestsPerSecond} req/s, ttft p50/p95/p99 ${h.ttftMs?.p50?.toFixed(1)}/${h.ttftMs?.p95?.toFixed(1)}/${h.ttftMs?.p99?.toFixed(1)} ms, errors ${h.errorRate}, gw cpu avg ${h.gateway.cpuPercentAvg}% max ${h.gateway.cpuPercentMax}%, rss max ${h.gateway.rssMbMax} MB, upstream active after ${upstream.active}, aborted ${upstream.aborted}`);
} finally {
  gateway.kill('SIGTERM');
  fake.kill('SIGTERM');
}
