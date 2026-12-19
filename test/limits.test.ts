// Scope 5: per-key rate limit and monthly budget (reserve upper bound, settle actual).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Budget, RateLimiter } from '../src/gateway/limits.ts';
import { costUsd, upperBoundUsd } from '../src/usage/cost.ts';
import { KEY, KEY_B, openaiBody, post, rig } from './helpers.ts';

test('token bucket allows the per-minute rate and refills over time', () => {
  const rl = new RateLimiter();
  const t = 1_000_000;
  for (let i = 0; i < 3; i++) assert.equal(rl.take('k', 3, t), 0);
  assert.equal(rl.take('k', 3, t), 20); // one token per 20 s
  assert.equal(rl.take('k', 3, t + 20_000), 0);
  assert.equal(rl.take('other', 3, t), 0, 'keys are independent');
});

test('budget reserves, rejects past the limit, and settles to the measured cost', () => {
  const b = new Budget(new Map([['k', 0.5]]), '2026-12');
  const now = Date.parse('2026-12-10T00:00:00Z');
  const r1 = b.reserve('k', 1, 0.4, now)!;
  assert.ok(r1);
  assert.equal(b.reserve('k', 1, 0.2, now), undefined, '0.5 spent + 0.4 reserved + 0.2 > 1');
  b.settle(r1, 0.1);
  assert.equal(b.spentUsd('k', now), 0.6);
  assert.ok(b.reserve('k', 1, 0.3, now), 'reservation released after settle');
  assert.ok(b.reserve('k', 1, 0.9, Date.parse('2027-01-01T00:00:00Z')), 'a new month starts at zero');
});

test('upper bound covers the worst candidate price and max_tokens', () => {
  const req = { model: 'm', messages: [{ role: 'user' as const, content: 'x'.repeat(1000) }], maxTokens: 500, stream: false };
  const cheap = { input: 1, output: 2 };
  const pricey = { input: 10, output: 30 };
  const bound = upperBoundUsd(req, [cheap, pricey]);
  assert.ok(bound >= costUsd(pricey, { inputTokens: 1000, outputTokens: 500 }));
  assert.ok(bound < costUsd(pricey, { inputTokens: 2000, outputTokens: 500 }));
});

test('gateway returns 429 with retry-after when a key exceeds its rate', async () => {
  const r = await rig({
    upstreams: { u: { protocol: 'openai' } },
    routes: [{ match: 'm', targets: [{ upstream: 'u', model: 'm' }] }],
    keys: [{ id: 'a', key: KEY, requestsPerMinute: 2 }, { id: 'b', key: KEY_B, requestsPerMinute: 2 }],
  });
  try {
    for (let i = 0; i < 2; i++) assert.equal((await post(r.url, '/v1/chat/completions', openaiBody('m'))).status, 200);
    const limited = await post(r.url, '/v1/chat/completions', openaiBody('m'));
    assert.equal(limited.status, 429);
    assert.equal(limited.headers.get('retry-after'), '30');
    assert.equal((await limited.json()).error.type, 'rate_limit_error');
    assert.equal((await post(r.url, '/v1/chat/completions', openaiBody('m'), { key: KEY_B })).status, 200);
  } finally {
    await r.close();
  }
});

test('gateway enforces the monthly budget using the reservation, then the settled spend', async () => {
  // Price 1 / 2 USD per 1M tokens. Each request reserves about
  // (prompt bytes * 1 + 1000 * 2) / 1e6 USD and settles at a few tokens.
  const r = await rig({
    upstreams: { u: { protocol: 'openai' } },
    routes: [{ match: 'm', targets: [{ upstream: 'u', model: 'm' }] }],
    keys: [{ id: 'a', key: KEY, monthlyBudgetUsd: 0.0025 }],
  });
  try {
    const big = openaiBody('m', { max_tokens: 2000 }); // reserves > 0.004 USD
    const rejected = await post(r.url, '/v1/chat/completions', big);
    assert.equal(rejected.status, 429);
    assert.equal((await rejected.json()).error.type, 'budget_exceeded');
    assert.equal((await r.store.list(0)).length, 0, 'rejected before any upstream attempt');

    const small = openaiBody('m', { max_tokens: 1000 }); // reserves ~0.0021 USD, settles ~0.00002
    for (let i = 0; i < 3; i++) assert.equal((await post(r.url, '/v1/chat/completions', small)).status, 200);
    const spent = r.gateway.budget.spentUsd('a');
    const recorded = (await r.store.list(0)).reduce((s, x) => s + x.costUsd, 0);
    assert.ok(Math.abs(spent - recorded) < 1e-12, 'budget spend equals the sum of recorded costs');
    assert.ok(spent < 0.0001);
  } finally {
    await r.close();
  }
});

test('budget is seeded from the store at startup', async () => {
  const r = await rig({ upstreams: { u: { protocol: 'openai' } }, routes: [{ match: 'm', targets: [{ upstream: 'u', model: 'm' }] }] });
  try {
    await post(r.url, '/v1/chat/completions', openaiBody('m'));
    const spend = await r.store.monthSpend(new Date().toISOString().slice(0, 7));
    assert.ok(spend.get('team-a')! > 0);
    assert.equal(spend.get('team-a'), r.gateway.budget.spentUsd('team-a'));
  } finally {
    await r.close();
  }
});
