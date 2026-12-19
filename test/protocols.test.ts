// Scope 1: two entrypoints x two upstream protocols, stream and non-stream,
// system / max_tokens / stop / tools (parallel), and explicit 400s.
import assert from 'node:assert/strict';
import { after, before, describe, test } from 'node:test';
import { anthropicUpstream } from '../src/protocols/anthropic/outbound.ts';
import { SseParser } from '../src/protocols/sse.ts';
import { anthropicBody, jsonData, openaiBody, post, rig, sseMessages, type Rig } from './helpers.ts';

const TOOLS_OPENAI = [
  { type: 'function', function: { name: 'search', description: 'web search', parameters: { type: 'object', properties: { query: { type: 'string' } } } } },
  { type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: { query: { type: 'string' } } } } },
];
const TOOLS_ANTHROPIC = [
  { name: 'search', description: 'web search', input_schema: { type: 'object', properties: { query: { type: 'string' } } } },
  { name: 'lookup', input_schema: { type: 'object', properties: { query: { type: 'string' } } } },
];

let r: Rig;
before(async () => {
  r = await rig({
    upstreams: {
      oa: { protocol: 'openai' },
      an: { protocol: 'anthropic' },
      oatools: { protocol: 'openai', profile: { toolCalls: 2 } },
      antools: { protocol: 'anthropic', profile: { toolCalls: 2 } },
    },
    routes: [
      { match: 'via-openai', targets: [{ upstream: 'oa', model: 'up-openai' }] },
      { match: 'via-anthropic', targets: [{ upstream: 'an', model: 'up-anthropic' }] },
      { match: 'tools-openai', targets: [{ upstream: 'oatools', model: 'up-openai' }] },
      { match: 'tools-anthropic', targets: [{ upstream: 'antools', model: 'up-anthropic' }] },
    ],
  });
});
after(() => r.close());

const EXPECTED_TEXT = 'alpha bravo charlie delta echo ';

describe('OpenAI entrypoint', () => {
  for (const model of ['via-openai', 'via-anthropic']) {
    test(`streams from ${model}`, async () => {
      const res = await post(r.url, '/v1/chat/completions', openaiBody(model, { stream: true, stream_options: { include_usage: true } }));
      assert.equal(res.status, 200);
      assert.equal(res.headers.get('content-type'), 'text/event-stream');
      const msgs = await sseMessages(res);
      assert.equal(msgs.at(-1)!.data, '[DONE]');
      const chunks = jsonData(msgs);
      assert.equal(chunks[0].choices[0].delta.role, 'assistant');
      assert.equal(chunks.map((c) => c.choices[0]?.delta.content ?? '').join(''), EXPECTED_TEXT);
      assert.equal(chunks.find((c) => c.choices[0]?.finish_reason)!.choices[0].finish_reason, 'stop');
      const usage = chunks.at(-1).usage;
      assert.equal(usage.completion_tokens, 5);
      assert.ok(usage.prompt_tokens > 0);
    });

    test(`returns one JSON body from ${model}`, async () => {
      const res = await post(r.url, '/v1/chat/completions', openaiBody(model));
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.object, 'chat.completion');
      assert.equal(body.model, model);
      assert.equal(body.choices[0].message.content, EXPECTED_TEXT);
      assert.equal(body.usage.completion_tokens, 5);
    });
  }

  test('omits the usage chunk unless stream_options.include_usage is set', async () => {
    const chunks = jsonData(await sseMessages(await post(r.url, '/v1/chat/completions', openaiBody('via-openai', { stream: true }))));
    assert.ok(chunks.every((c) => c.usage === undefined));
  });

  test('forwards system, max_tokens and stop to an Anthropic-shaped upstream', async () => {
    const res = await post(r.url, '/v1/chat/completions', openaiBody('via-anthropic', {
      messages: [{ role: 'system', content: 'be brief' }, { role: 'user', content: 'hi' }],
      max_tokens: 3, stop: ['END'],
    }));
    const body = await res.json();
    const sent = r.fake.received.at(-1)!;
    assert.equal(sent.protocol, 'anthropic');
    assert.equal(sent.body.system, 'be brief');
    assert.equal(sent.body.max_tokens, 3);
    assert.deepEqual(sent.body.stop_sequences, ['END']);
    assert.equal(sent.body.model, 'up-anthropic');
    assert.equal(body.choices[0].finish_reason, 'length');
    assert.equal(body.usage.completion_tokens, 3);
  });

  test('streams parallel tool calls from an Anthropic-shaped upstream', async () => {
    const res = await post(r.url, '/v1/chat/completions', openaiBody('tools-anthropic', { stream: true, tools: TOOLS_OPENAI, tool_choice: 'auto' }));
    const chunks = jsonData(await sseMessages(res));
    const calls: Record<number, { id?: string; name?: string; args: string }> = {};
    for (const c of chunks) {
      for (const tc of c.choices[0]?.delta.tool_calls ?? []) {
        const slot = (calls[tc.index] ??= { args: '' });
        if (tc.id) Object.assign(slot, { id: tc.id, name: tc.function.name });
        slot.args += tc.function.arguments ?? '';
      }
    }
    assert.deepEqual(Object.values(calls).map((c) => [c.name, JSON.parse(c.args)]), [['search', { query: 'sample 0' }], ['lookup', { query: 'sample 1' }]]);
    assert.equal(chunks.find((c) => c.choices[0]?.finish_reason)!.choices[0].finish_reason, 'tool_calls');
    const sent = r.fake.received.at(-1)!.body;
    assert.equal(sent.tools[0].input_schema.type, 'object');
    assert.deepEqual(sent.tool_choice, { type: 'auto' });
  });

  test('accepts a tool round trip and converts it for an Anthropic-shaped upstream', async () => {
    const res = await post(r.url, '/v1/chat/completions', openaiBody('via-anthropic', {
      tools: TOOLS_OPENAI,
      messages: [
        { role: 'user', content: 'find two things' },
        { role: 'assistant', content: null, tool_calls: [
          { id: 'c1', type: 'function', function: { name: 'search', arguments: '{"query":"a"}' } },
          { id: 'c2', type: 'function', function: { name: 'lookup', arguments: '{"query":"b"}' } },
        ] },
        { role: 'tool', tool_call_id: 'c1', content: 'result a' },
        { role: 'tool', tool_call_id: 'c2', content: 'result b' },
      ],
    }));
    assert.equal(res.status, 200);
    const msgs = r.fake.received.at(-1)!.body.messages;
    assert.equal(msgs.length, 3);
    assert.deepEqual(msgs[1].content.map((b: any) => [b.type, b.input]), [['tool_use', { query: 'a' }], ['tool_use', { query: 'b' }]]);
    assert.deepEqual(msgs[2].content.map((b: any) => [b.type, b.tool_use_id]), [['tool_result', 'c1'], ['tool_result', 'c2']]);
  });

  const unsupported: [string, Record<string, unknown>, RegExp][] = [
    ['n > 1', { n: 2 }, /n > 1/],
    ['response_format', { response_format: { type: 'json_object' } }, /response_format/],
    ['logprobs', { logprobs: true }, /logprobs/],
    ['image input', { messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:,' } }] }] }, /image_url/],
    ['legacy function role', { messages: [{ role: 'function', name: 'x', content: '' }] }, /role/],
  ];
  for (const [name, extra, pattern] of unsupported) {
    test(`rejects ${name} with 400`, async () => {
      const res = await post(r.url, '/v1/chat/completions', openaiBody('via-openai', extra));
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.equal(body.error.type, 'invalid_request_error');
      assert.match(body.error.message, pattern);
    });
  }
});

describe('Anthropic entrypoint', () => {
  for (const model of ['via-anthropic', 'via-openai']) {
    test(`streams from ${model}`, async () => {
      const res = await post(r.url, '/v1/messages', anthropicBody(model, { stream: true }));
      assert.equal(res.status, 200);
      const msgs = await sseMessages(res);
      assert.deepEqual([...new Set(msgs.map((m) => m.event))], ['message_start', 'content_block_start', 'content_block_delta', 'content_block_stop', 'message_delta', 'message_stop']);
      const events = jsonData(msgs);
      assert.equal(events.filter((e) => e.type === 'content_block_delta').map((e) => e.delta.text).join(''), EXPECTED_TEXT);
      const delta = events.find((e) => e.type === 'message_delta');
      assert.equal(delta.delta.stop_reason, 'end_turn');
      assert.equal(delta.usage.output_tokens, 5);
      assert.ok(delta.usage.input_tokens > 0);
    });

    test(`returns one JSON body from ${model}`, async () => {
      const res = await post(r.url, '/v1/messages', anthropicBody(model));
      const body = await res.json();
      assert.equal(body.type, 'message');
      assert.deepEqual(body.content, [{ type: 'text', text: EXPECTED_TEXT }]);
      assert.equal(body.stop_reason, 'end_turn');
    });
  }

  test('accepts x-api-key auth and forwards system and stop_sequences to an OpenAI-shaped upstream', async () => {
    const res = await fetch(`${r.url}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-api-key': 'sk-sample-key-a' },
      body: JSON.stringify(anthropicBody('via-openai', { system: [{ type: 'text', text: 'be brief' }], stop_sequences: ['END'], max_tokens: 2 })),
    });
    const body = await res.json();
    const sent = r.fake.received.at(-1)!.body;
    assert.deepEqual(sent.messages[0], { role: 'system', content: 'be brief' });
    assert.deepEqual(sent.stop, ['END']);
    assert.equal(sent.max_tokens, 2);
    assert.equal(body.stop_reason, 'max_tokens');
  });

  test('streams parallel tool calls from an OpenAI-shaped upstream', async () => {
    const res = await post(r.url, '/v1/messages', anthropicBody('tools-openai', { stream: true, tools: TOOLS_ANTHROPIC, tool_choice: { type: 'any' } }));
    const events = jsonData(await sseMessages(res));
    const starts = events.filter((e) => e.type === 'content_block_start').map((e) => [e.index, e.content_block.name]);
    assert.deepEqual(starts, [[0, 'search'], [1, 'lookup']]);
    for (const i of [0, 1]) {
      const json = events.filter((e) => e.type === 'content_block_delta' && e.index === i).map((e) => e.delta.partial_json).join('');
      assert.deepEqual(JSON.parse(json), { query: `sample ${i}` });
    }
    assert.equal(events.find((e) => e.type === 'message_delta').delta.stop_reason, 'tool_use');
    assert.equal(r.fake.received.at(-1)!.body.tool_choice, 'required');
  });

  test('returns parallel tool calls in one JSON body', async () => {
    const body = await (await post(r.url, '/v1/messages', anthropicBody('tools-openai', { tools: TOOLS_ANTHROPIC }))).json();
    assert.deepEqual(body.content.map((b: any) => [b.type, b.name, b.input]), [['tool_use', 'search', { query: 'sample 0' }], ['tool_use', 'lookup', { query: 'sample 1' }]]);
  });

  const unsupported: [string, Record<string, unknown>, RegExp][] = [
    ['image block', { messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: '' } }] }] }, /image/],
    ['thinking', { thinking: { type: 'enabled', budget_tokens: 1024 } }, /thinking/],
    ['top_k', { top_k: 5 }, /top_k/],
    ['missing max_tokens', { max_tokens: undefined }, /max_tokens/],
  ];
  for (const [name, extra, pattern] of unsupported) {
    test(`rejects ${name} with 400`, async () => {
      const res = await post(r.url, '/v1/messages', anthropicBody('via-anthropic', extra));
      assert.equal(res.status, 400);
      const body = await res.json();
      assert.equal(body.type, 'error');
      assert.match(body.error.message, pattern);
    });
  }
});

test('rejects a missing API key with 401 and unknown models with 404', async () => {
  const noKey = await fetch(`${r.url}/v1/chat/completions`, { method: 'POST', body: '{}' });
  assert.equal(noKey.status, 401);
  const unknown = await post(r.url, '/v1/chat/completions', openaiBody('no-such-model'));
  assert.equal(unknown.status, 404);
  const badJson = await fetch(`${r.url}/v1/messages`, { method: 'POST', headers: { 'x-api-key': 'sk-sample-key-a' }, body: '{' });
  assert.equal(badJson.status, 400);
});

test('groups consecutive tool results into one Anthropic user turn', () => {
  const body = anthropicUpstream.body({
    model: 'x', maxTokens: 1, stream: true,
    messages: [
      { role: 'assistant', content: '', toolCalls: [{ id: 'a', name: 'f', arguments: '{}' }, { id: 'b', name: 'f', arguments: '{}' }] },
      { role: 'tool', toolCallId: 'a', content: '1' },
      { role: 'tool', toolCallId: 'b', content: '2', isError: true },
      { role: 'user', content: 'next' },
    ],
  }, 'm') as any;
  assert.equal(body.messages.length, 3);
  assert.deepEqual(body.messages[1].content.map((b: any) => b.tool_use_id), ['a', 'b']);
  assert.equal(body.messages[1].content[1].is_error, true);
});

test('SSE parser handles frames split across chunks and CRLF', () => {
  const p = new SseParser();
  assert.deepEqual(p.push('event: a\r\nda'), []);
  assert.deepEqual(p.push('ta: {"x":1}\r\n\r\ndata: 2\n'), [{ event: 'a', data: '{"x":1}' }]);
  assert.deepEqual(p.push('\n: comment\n\n'), [{ data: '2' }]);
});
