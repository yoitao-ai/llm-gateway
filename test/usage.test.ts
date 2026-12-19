// Scope 6: one usage record per upstream attempt, including failures and
// cancellations; costs from the price table; dashboard summary and admin API.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { after, before, test } from 'node:test';
import { SqliteUsageStore } from '../src/usage/sqlite.ts';
import type { UsageRecord } from '../src/usage/store.ts';
import { percentile, summarize } from '../src/usage/summary.ts';
import { ADMIN, KEY_B, anthropicBody, openaiBody, post, rig, type Rig } from './helpers.ts';

let r: Rig;
before(async () => {
  r = await rig({
    upstreams: {
      flaky: { protocol: 'openai', profile: { fault: { kind: 'status', status: 503 } } },
      good: { protocol: 'anthropic', profile: { chunks: 4 } },
    },
    routes: [{ match: 'm', targets: [{ upstream: 'flaky', model: 'cheap' }, { upstream: 'good', model: 'pricey', priority: 1 }] }],
  });
  r.config.prices.pricey = { input: 3, output: 15 };
});
after(() => r.close());

test('records every attempt with tokens, cost, fallback flag and timings', async () => {
  const res = await post(r.url, '/v1/chat/completions', openaiBody('m'));
  const body = await res.json();
  const [failed, served] = await r.store.list(0);
  assert.deepEqual(
    { key: failed!.keyId, upstream: failed!.upstream, outcome: failed!.outcome, status: failed!.status, tokens: failed!.inputTokens + failed!.outputTokens, cost: failed!.costUsd, fallback: failed!.fallback, ttft: failed!.ttftMs },
    { key: 'team-a', upstream: 'flaky', outcome: 'error', status: 503, tokens: 0, cost: 0, fallback: false, ttft: null },
  );
  assert.equal(served!.upstream, 'good');
  assert.equal(served!.upstreamModel, 'pricey');
  assert.equal(served!.model, 'm');
  assert.equal(served!.entrypoint, 'openai');
  assert.equal(served!.fallback, true);
  assert.equal(served!.attempt, 1);
  assert.equal(served!.usageEstimated, false);
  assert.equal(served!.inputTokens, body.usage.prompt_tokens);
  assert.equal(served!.outputTokens, 4);
  assert.equal(served!.costUsd, (served!.inputTokens * 3 + 4 * 15) / 1e6);
  assert.ok(served!.ttftMs! >= 0 && served!.durationMs >= served!.ttftMs!);
});

test('admin summary groups by key and by key x model x upstream', async () => {
  await post(r.url, '/v1/messages', anthropicBody('m'), { key: KEY_B });
  const denied = await fetch(`${r.url}/admin/usage`);
  assert.equal(denied.status, 401);
  const res = await fetch(`${r.url}/admin/usage?hours=1`, { headers: { authorization: `Bearer ${ADMIN}` } });
  const s = await res.json();
  const a = s.keys.find((k: any) => k.keyId === 'team-a');
  assert.equal(a.requests, 1);
  assert.equal(a.attempts, 2);
  assert.equal(a.fallbacks, 1);
  assert.equal(a.errors, 1);
  const rows = s.breakdown.filter((b: any) => b.keyId === 'team-b').map((b: any) => [b.upstream, b.attempts]).sort();
  assert.deepEqual(rows, [['flaky', 1], ['good', 1]]);
  const keys = await (await fetch(`${r.url}/admin/keys`, { headers: { authorization: `Bearer ${ADMIN}` } })).json();
  assert.ok(keys.every((k: any) => !('key' in k)), 'never echoes API keys');
});

test('nearest-rank percentiles', () => {
  const xs = Array.from({ length: 100 }, (_, i) => i + 1);
  assert.equal(percentile(xs, 50), 50);
  assert.equal(percentile(xs, 95), 95);
  assert.equal(percentile(xs, 99), 99);
  assert.equal(percentile([], 50), null);
});

test('summary counts cancellations and skips missing first-token times', () => {
  const base: UsageRecord = {
    ts: 0, requestId: 'r1', keyId: 'k', entrypoint: 'openai', model: 'm', upstream: 'u', upstreamModel: 'm', attempt: 0,
    fallback: false, outcome: 'ok', status: 200, error: null, inputTokens: 10, outputTokens: 5, usageEstimated: false, costUsd: 0.5, ttftMs: 100, durationMs: 200,
  };
  const s = summarize([base, { ...base, requestId: 'r2', outcome: 'cancelled', ttftMs: null, costUsd: 0.25 }], 0);
  assert.equal(s.keys[0]!.cancelled, 1);
  assert.equal(s.keys[0]!.costUsd, 0.75);
  assert.deepEqual(s.keys[0]!.ttftMs, { p50: 100, p95: 100, p99: 100 });
});

test('SQLite store persists across reopen and sums spend by month', async () => {
  const path = `${process.env.TMPDIR ?? '/tmp'}/llm-gateway-test-${process.pid}.db`;
  const s1 = new SqliteUsageStore(path);
  const rec: UsageRecord = {
    ts: Date.parse('2026-11-30T23:59:59Z'), requestId: 'r', keyId: 'k', entrypoint: 'anthropic', model: 'm', upstream: 'u', upstreamModel: 'm',
    attempt: 0, fallback: false, outcome: 'ok', status: 200, error: null, inputTokens: 1, outputTokens: 1, usageEstimated: false, costUsd: 1, ttftMs: 1, durationMs: 1,
  };
  s1.record(rec);
  s1.record({ ...rec, ts: Date.parse('2026-12-01T00:00:00Z'), costUsd: 2 });
  await s1.close();
  const s2 = new SqliteUsageStore(path);
  assert.equal((await s2.monthSpend('2026-11')).get('k'), 1);
  assert.equal((await s2.monthSpend('2026-12')).get('k'), 2);
  assert.equal((await s2.list(0)).length, 2);
  await s2.close();
  for (const suffix of ['', '-wal', '-shm']) rmSync(path + suffix, { force: true });
});

test('SQLite store batches rows into one transaction per flush', async () => {
  const store = new SqliteUsageStore(':memory:', { flushMs: 50 });
  const db = (store as unknown as { db: import('node:sqlite').DatabaseSync }).db;
  const count = () => Number(db.prepare('SELECT COUNT(*) AS n FROM usage').get()!.n);
  const rec: UsageRecord = {
    ts: 1, requestId: 'r', keyId: 'k', entrypoint: 'openai', model: 'm', upstream: 'u', upstreamModel: 'm',
    attempt: 0, fallback: false, outcome: 'ok', status: 200, error: null, inputTokens: 1, outputTokens: 1, usageEstimated: false, costUsd: 1, ttftMs: 1, durationMs: 1,
  };
  for (let i = 0; i < 3; i++) store.record(rec);
  assert.equal(count(), 0, 'buffered, not yet written');
  await new Promise((r) => setTimeout(r, 80));
  assert.equal(count(), 3, 'timer flushed');
  store.record(rec);
  assert.equal((await store.list(0)).length, 4, 'reads flush first');
  const direct = new SqliteUsageStore(':memory:', { flushMs: 0 });
  direct.record(rec);
  assert.equal(Number((direct as unknown as { db: import('node:sqlite').DatabaseSync }).db.prepare('SELECT COUNT(*) AS n FROM usage').get()!.n), 1);
  await store.close();
  await direct.close();
});
