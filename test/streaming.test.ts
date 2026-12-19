// Scope 3: SSE is forwarded as it arrives, and a client disconnect cancels the
// upstream request.
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { SseParser } from '../src/protocols/sse.ts';
import { anthropicBody, openaiBody, post, rig, until, type Rig } from './helpers.ts';

let r: Rig;
before(async () => {
  r = await rig({
    upstreams: {
      slow: { protocol: 'openai', profile: { ttftMs: 20, chunks: 10, intervalMs: 100 } },
      slowan: { protocol: 'anthropic', profile: { ttftMs: 20, chunks: 10, intervalMs: 100 } },
    },
    routes: [
      { match: 'slow', targets: [{ upstream: 'slow', model: 'up' }] },
      { match: 'slowan', targets: [{ upstream: 'slowan', model: 'up' }] },
    ],
  });
});
after(() => r.close());

test('forwards each chunk as the upstream sends it, without buffering the body', async () => {
  const t0 = performance.now();
  const res = await post(r.url, '/v1/chat/completions', openaiBody('slow', { stream: true }));
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  const parser = new SseParser();
  const arrivals: number[] = [];
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    for (const m of parser.push(decoder.decode(value, { stream: true }))) {
      if (m.data !== '[DONE]' && JSON.parse(m.data).choices[0]?.delta.content) arrivals.push(performance.now() - t0);
    }
  }
  assert.equal(arrivals.length, 10);
  // Upstream needs ~920 ms in total; the first word must arrive long before that,
  // and words must keep arriving spread over time rather than in one burst.
  assert.ok(arrivals[0]! < 400, `first chunk at ${arrivals[0]} ms`);
  assert.ok(arrivals[9]! - arrivals[0]! > 600, `spread ${arrivals[9]! - arrivals[0]!} ms`);
});

for (const [entry, path, body] of [
  ['OpenAI', '/v1/chat/completions', openaiBody('slow', { stream: true })],
  ['Anthropic', '/v1/messages', anthropicBody('slowan', { stream: true })],
] as const) {
  test(`${entry} client disconnect aborts the upstream stream and is recorded`, async () => {
    const before = { ...r.fake.stats };
    const ctl = new AbortController();
    const res = await post(r.url, path, body, { signal: ctl.signal });
    const reader = res.body!.getReader();
    await reader.read(); // first content is flowing
    ctl.abort();
    await until(() => r.fake.stats.aborted === before.aborted + 1);
    assert.equal(r.fake.stats.active, 0);
    assert.equal(r.fake.stats.completed, before.completed, 'upstream must not run to completion');
    await until(async () => (await r.store.list(0)).some((x) => x.outcome === 'cancelled' && x.entrypoint === entry.toLowerCase()));
    const rec = (await r.store.list(0)).find((x) => x.outcome === 'cancelled' && x.entrypoint === entry.toLowerCase())!;
    assert.equal(rec.error, 'client disconnected');
    assert.ok(rec.ttftMs !== null);
    assert.ok(rec.costUsd > 0, 'upstream accepted the request, so cancelled usage is estimated and billed');
    assert.equal(rec.usageEstimated, true, 'output of an interrupted stream is estimated');
    if (entry === 'Anthropic') assert.ok(rec.inputTokens > 0 && rec.outputTokens >= 1, 'keeps the input count reported in message_start');
  });
}

test('disconnect before the first token also aborts the upstream', async () => {
  r.fake.profiles.set('slow', { ttftMs: 1000, chunks: 3, intervalMs: 10 });
  const before = { ...r.fake.stats };
  const ctl = new AbortController();
  const pending = post(r.url, '/v1/chat/completions', openaiBody('slow', { stream: true }), { signal: ctl.signal }).catch(() => undefined);
  await until(() => r.fake.stats.active === 1);
  ctl.abort();
  await pending;
  await until(() => r.fake.stats.aborted === before.aborted + 1);
  assert.equal(r.fake.stats.active, 0);
  r.fake.profiles.set('slow', { ttftMs: 20, chunks: 10, intervalMs: 100 });
});

test('a client that hangs up right after sending its request never leaves an upstream stream running', async () => {
  // Request bytes and FIN arrive together, so the gateway sees the close while
  // it is still reading the body or right after.
  r.fake.profiles.set('slow', { ttftMs: 20, chunks: 10, intervalMs: 100 });
  const before = { ...r.fake.stats };
  const { connect } = await import('node:net');
  const body = JSON.stringify(openaiBody('slow', { stream: true }));
  const raw = `POST /v1/chat/completions HTTP/1.1\r\nhost: x\r\nauthorization: Bearer sk-sample-key-a\r\ncontent-type: application/json\r\ncontent-length: ${Buffer.byteLength(body)}\r\n\r\n${body}`;
  const port = Number(new URL(r.url).port);
  for (let i = 0; i < 20; i++) {
    await new Promise<void>((resolve) => {
      const s = connect(port, '127.0.0.1', () => s.end(raw));
      s.on('close', () => resolve());
      s.on('error', () => resolve());
      s.resume();
    });
  }
  await new Promise((res) => setTimeout(res, 1300)); // longer than a full upstream stream
  assert.equal(r.fake.stats.completed, before.completed, 'no upstream stream ran to completion');
  assert.equal(r.fake.stats.active, 0);
});
