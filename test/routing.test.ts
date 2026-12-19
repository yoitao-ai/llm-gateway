// Scope 2: model -> upstream selection by rules, priority and weight.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseConfig } from '../src/gateway/config.ts';
import { createRouter } from '../src/gateway/router.ts';

const config = parseConfig({
  adminToken: 'x',
  upstreams: ['a', 'b', 'c', 'd'].map((name) => ({ name, protocol: 'openai', baseUrl: `http://${name}/v1` })),
  prices: { 'm-a': { input: 1, output: 1 }, 'm-b': { input: 1, output: 1 }, 'm-c': { input: 1, output: 1 }, 'claude-x': { input: 1, output: 1 } },
  routes: [
    { match: 'chat', targets: [
      { upstream: 'a', model: 'm-a', priority: 0, weight: 3 },
      { upstream: 'b', model: 'm-b', priority: 0, weight: 1 },
      { upstream: 'c', model: 'm-c', priority: 1 },
    ] },
    { match: 'claude-*', targets: [{ upstream: 'd' }] },
  ],
});

test('orders candidates by priority, then by weighted draw', () => {
  const lowDraw = createRouter(config, () => 0.1)('chat')!;
  assert.deepEqual(lowDraw.map((c) => c.upstream.name), ['a', 'b', 'c']);
  const highDraw = createRouter(config, () => 0.9)('chat')!;
  assert.deepEqual(highDraw.map((c) => c.upstream.name), ['b', 'a', 'c']);
  assert.equal(highDraw[2]!.model, 'm-c');
});

test('weights decide the share of first picks', () => {
  const route = createRouter(config);
  let a = 0;
  for (let i = 0; i < 4000; i++) if (route('chat')![0]!.upstream.name === 'a') a++;
  assert.ok(a / 4000 > 0.7 && a / 4000 < 0.8, `share of a was ${a / 4000}`);
});

test('glob routes pass the requested model through and need a price', () => {
  const route = createRouter(config);
  assert.deepEqual(route('claude-x')!.map((c) => [c.upstream.name, c.model]), [['d', 'claude-x']]);
  assert.equal(route('claude-unpriced'), undefined);
  assert.equal(route('other'), undefined);
});

test('config rejects unknown upstreams and unpriced explicit models', () => {
  const base = { adminToken: 'x', upstreams: [{ name: 'a', protocol: 'openai', baseUrl: 'http://a' }], prices: {} };
  assert.throws(() => parseConfig({ ...base, routes: [{ match: 'm', targets: [{ upstream: 'zz' }] }] }), /unknown upstream/);
  assert.throws(() => parseConfig({ ...base, routes: [{ match: 'm', targets: [{ upstream: 'a', model: 'm' }] }] }), /no price/);
  assert.throws(() => parseConfig({ ...base, upstreams: [{ name: 'a', protocol: 'grpc', baseUrl: 'x' }] }), /protocol/);
});
