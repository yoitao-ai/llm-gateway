// Scope 4: fall back only before the first content event, and only on
// 5xx / 429 / connection failure / first-token timeout / early end.
import assert from 'node:assert/strict';
import { after, before, beforeEach, describe, test } from 'node:test';
import type { Profile } from '../src/fake-upstream/server.ts';
import { anthropicBody, jsonData, openaiBody, post, rig, sseMessages, type Rig } from './helpers.ts';

let r: Rig;
before(async () => {
  r = await rig({
    upstreams: {
      primary: { protocol: 'openai', firstTokenTimeoutMs: 150 },
      backup: { protocol: 'anthropic' },
      dead: { protocol: 'openai', dead: true },
    },
    routes: [
      { match: 'm', targets: [{ upstream: 'primary', model: 'up-a' }, { upstream: 'backup', model: 'up-b', priority: 1 }] },
      { match: 'dead-first', targets: [{ upstream: 'dead', model: 'up-a' }, { upstream: 'backup', model: 'up-b', priority: 1 }] },
      { match: 'all-bad', targets: [{ upstream: 'dead', model: 'up-a' }, { upstream: 'primary', model: 'up-b', priority: 1 }] },
    ],
  });
});
after(() => r.close());

const primary = (p: Partial<Profile>) => r.fake.profiles.set('primary', { ttftMs: 5, chunks: 5, intervalMs: 2, ...p });
beforeEach(() => primary({}));

async function records() {
  return (await r.store.list(0)).slice(-2);
}

describe('switches to the backup before first content', () => {
  const cases: [string, Partial<Profile>, RegExp][] = [
    ['503', { fault: { kind: 'status', status: 503 } }, /status 503/],
    ['429', { fault: { kind: 'status', status: 429 } }, /status 429/],
    ['connection reset', { fault: { kind: 'reset' } }, /socket hang up|ECONNRESET/],
    ['first-token timeout', { fault: { kind: 'hang' } }, /first token timeout/],
    ['stream ended before content', { fault: { kind: 'truncate', afterChunks: 0 } }, /ended early|aborted|ECONNRESET/],
    ['in-stream error before content', { fault: { kind: 'stream-error', afterChunks: 0 } }, /injected stream error/],
  ];
  for (const [name, profile, error] of cases) {
    test(name, async () => {
      primary(profile);
      const res = await post(r.url, '/v1/chat/completions', openaiBody('m', { stream: true }));
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('x-gateway-fallback'), 'true');
      assert.equal(res.headers.get('x-gateway-upstream'), 'backup');
      assert.equal(res.headers.get('x-gateway-attempt'), '2');
      const text = jsonData(await sseMessages(res)).map((c) => c.choices[0]?.delta.content ?? '').join('');
      assert.equal(text, 'alpha bravo charlie delta echo ');
      const [first, second] = await records();
      assert.equal(first!.upstream, 'primary');
      assert.equal(first!.outcome, 'error');
      assert.match(first!.error!, error);
      assert.equal(second!.upstream, 'backup');
      assert.equal(second!.fallback, true);
      assert.equal(second!.outcome, 'ok');
      assert.equal(first!.requestId, second!.requestId);
    });
  }

  test('connection refused', async () => {
    const res = await post(r.url, '/v1/messages', anthropicBody('dead-first'));
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('x-gateway-fallback'), 'true');
    const [first] = await records();
    assert.match(first!.error!, /ECONNREFUSED/);
    assert.equal(first!.status, null);
  });

  test('non-streaming requests follow the same rule', async () => {
    primary({ fault: { kind: 'status', status: 500 } });
    const res = await post(r.url, '/v1/messages', anthropicBody('m'));
    assert.equal(res.headers.get('x-gateway-fallback'), 'true');
    assert.equal((await res.json()).content[0].text, 'alpha bravo charlie delta echo ');
  });
});

test('does not fall back on other 4xx and passes the status through', async () => {
  primary({ fault: { kind: 'status', status: 400 } });
  const res = await post(r.url, '/v1/chat/completions', openaiBody('m'));
  assert.equal(res.status, 400);
  assert.match((await res.json()).error.message, /injected status 400/);
  const recs = await r.store.list(0);
  assert.equal(recs.at(-1)!.upstream, 'primary');
  assert.equal(recs.at(-1)!.status, 400);
});

test('does not retry or switch after content was sent; ends the stream with an error', async () => {
  primary({ fault: { kind: 'truncate', afterChunks: 2 } });
  const started = r.fake.stats.started;
  const res = await post(r.url, '/v1/chat/completions', openaiBody('m', { stream: true }));
  assert.equal(res.headers.get('x-gateway-fallback'), 'false');
  const msgs = await sseMessages(res);
  const data = jsonData(msgs);
  assert.equal(data.map((c) => c.choices?.[0]?.delta.content ?? '').join(''), 'alpha bravo ');
  assert.match(data.at(-1).error.message, /ended early|aborted|ECONNRESET/);
  assert.notEqual(msgs.at(-1)!.data, '[DONE]');
  assert.equal(r.fake.stats.started, started + 1, 'exactly one upstream stream');
  const last = (await r.store.list(0)).at(-1)!;
  assert.equal(last.outcome, 'error');
  assert.equal(last.upstream, 'primary');
  assert.ok(last.ttftMs !== null);
});

test('Anthropic clients get an error event after partial content', async () => {
  primary({ fault: { kind: 'stream-error', afterChunks: 1 } });
  const res = await post(r.url, '/v1/messages', anthropicBody('m', { stream: true }));
  const msgs = await sseMessages(res);
  assert.equal(msgs.at(-1)!.event, 'error');
  assert.ok(!msgs.some((m) => m.event === 'message_stop'));
});

test('returns 502 with every failure listed when all candidates fail', async () => {
  primary({ fault: { kind: 'status', status: 503 } });
  const res = await post(r.url, '/v1/messages', anthropicBody('all-bad'));
  assert.equal(res.status, 502);
  const body = await res.json();
  assert.equal(body.error.type, 'upstream_unavailable');
  assert.match(body.error.message, /dead: .*ECONNREFUSED.*primary: upstream status 503/);
});
