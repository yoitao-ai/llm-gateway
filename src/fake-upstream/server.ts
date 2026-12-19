// Scripted upstream for tests, local runs and load tests. Speaks both upstream
// protocols, with configurable timing and fault injection. It is not a model:
// output is generated filler text, and token counts follow simple rules.
//
// Routes:
//   POST /<profile>/v1/chat/completions   OpenAI-shaped stream
//   POST /<profile>/v1/messages           Anthropic-shaped stream
//   PUT  /_profiles/<profile>             replace a profile (JSON body)
//   GET  /_stats                          stream counters; ?reset=1 clears them
import http, { type IncomingMessage, type ServerResponse } from 'node:http';

export type Fault =
  | { kind: 'status'; status: number } // reply with this HTTP status and an error body
  | { kind: 'reset' } // destroy the socket before any response
  | { kind: 'hang' } // send 200 headers, then nothing
  | { kind: 'truncate'; afterChunks: number } // close the stream without the end marker
  | { kind: 'stream-error'; afterChunks: number }; // send an in-stream error event

export interface Profile {
  ttftMs: number;
  chunks: number;
  intervalMs: number;
  /** Parallel tool calls to emit when the request offers tools. */
  toolCalls?: number;
  fault?: Fault;
  /** Probability the fault applies to a given request. Default 1. */
  faultRate?: number;
}

export const DEFAULT_PROFILE: Profile = { ttftMs: 50, chunks: 10, intervalMs: 20 };

export interface FakeStats {
  started: number;
  completed: number;
  /** Streams whose client (the gateway) closed the connection before the end. */
  aborted: number;
  active: number;
  faults: number;
}

export interface FakeUpstream {
  server: http.Server;
  stats: FakeStats;
  profiles: Map<string, Profile>;
  /** Request bodies received, newest last (capped at 50). */
  received: { profile: string; protocol: 'openai' | 'anthropic'; body: any }[];
  listen(port?: number, host?: string): Promise<number>;
  close(): Promise<void>;
}

const WORDS = ['alpha', 'bravo', 'charlie', 'delta', 'echo', 'foxtrot', 'golf', 'hotel'];

function sse(res: ServerResponse, data: unknown, event?: string): void {
  res.write(`${event ? `event: ${event}\n` : ''}data: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`);
}

interface Plan {
  inputTokens: number;
  pieces: ({ text: string } | { tool: number; id: string; name: string; args: string[] })[];
  finish: 'stop' | 'length' | 'tool_calls';
}

function plan(body: any, p: Profile, protocol: 'openai' | 'anthropic'): Plan {
  const tools: any[] = body.tools ?? [];
  const inputTokens = Math.ceil(JSON.stringify([body.system ?? '', body.messages ?? [], tools]).length / 4);
  if (tools.length && p.toolCalls) {
    const pieces = Array.from({ length: p.toolCalls }, (_, i) => {
      const t = tools[i % tools.length];
      const name = protocol === 'openai' ? t.function.name : t.name;
      return { tool: i, id: `call_${i}`, name, args: ['{"query":', `"sample ${i}"}`] };
    });
    return { inputTokens, pieces, finish: 'tool_calls' };
  }
  const n = Math.min(p.chunks, body.max_tokens ?? p.chunks);
  const pieces = Array.from({ length: n }, (_, i) => ({ text: `${WORDS[i % WORDS.length]} ` }));
  return { inputTokens, pieces, finish: n < p.chunks ? 'length' : 'stop' };
}

/** Emits one protocol's framing for the plan. Returns step functions. */
function openaiFrames(res: ServerResponse, pl: Plan) {
  const base = { id: 'chatcmpl-fake', object: 'chat.completion.chunk', created: 0, model: 'fake' };
  const chunk = (delta: unknown, finish: string | null = null) => sse(res, { ...base, choices: [{ index: 0, delta, finish_reason: finish }] });
  return {
    start: () => chunk({ role: 'assistant', content: '' }),
    piece(i: number) {
      const pc = pl.pieces[i]!;
      if ('text' in pc) return chunk({ content: pc.text });
      chunk({ tool_calls: [{ index: pc.tool, id: pc.id, type: 'function', function: { name: pc.name, arguments: '' } }] });
      for (const a of pc.args) chunk({ tool_calls: [{ index: pc.tool, function: { arguments: a } }] });
    },
    end() {
      chunk({}, pl.finish);
      sse(res, { ...base, choices: [], usage: { prompt_tokens: pl.inputTokens, completion_tokens: pl.pieces.length, total_tokens: pl.inputTokens + pl.pieces.length } });
      sse(res, '[DONE]');
    },
    error: () => sse(res, { error: { message: 'injected stream error', type: 'server_error' } }),
  };
}

function anthropicFrames(res: ServerResponse, pl: Plan) {
  const STOP = { stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use' } as const;
  let open = -1;
  const close = () => {
    if (open >= 0) sse(res, { type: 'content_block_stop', index: open }, 'content_block_stop');
  };
  return {
    start: () => sse(res, { type: 'message_start', message: { id: 'msg_fake', type: 'message', role: 'assistant', model: 'fake', content: [], usage: { input_tokens: pl.inputTokens, output_tokens: 1 } } }, 'message_start'),
    piece(i: number) {
      const pc = pl.pieces[i]!;
      if ('text' in pc) {
        if (open !== 0) {
          open = 0;
          sse(res, { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }, 'content_block_start');
        }
        return sse(res, { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: pc.text } }, 'content_block_delta');
      }
      close();
      open = i;
      sse(res, { type: 'content_block_start', index: i, content_block: { type: 'tool_use', id: pc.id, name: pc.name, input: {} } }, 'content_block_start');
      for (const a of pc.args) sse(res, { type: 'content_block_delta', index: i, delta: { type: 'input_json_delta', partial_json: a } }, 'content_block_delta');
    },
    end() {
      close();
      sse(res, { type: 'message_delta', delta: { stop_reason: STOP[pl.finish], stop_sequence: null }, usage: { output_tokens: pl.pieces.length } }, 'message_delta');
      sse(res, { type: 'message_stop' }, 'message_stop');
    },
    error: () => sse(res, { type: 'error', error: { type: 'overloaded_error', message: 'injected stream error' } }, 'error'),
  };
}

function errorBody(protocol: 'openai' | 'anthropic', status: number) {
  return protocol === 'openai'
    ? { error: { message: `injected status ${status}`, type: 'fake_error' } }
    : { type: 'error', error: { type: 'fake_error', message: `injected status ${status}` } };
}

export function createFakeUpstream(initial: Record<string, Profile> = { default: DEFAULT_PROFILE }): FakeUpstream {
  const profiles = new Map(Object.entries(initial));
  const stats: FakeStats = { started: 0, completed: 0, aborted: 0, active: 0, faults: 0 };
  const received: FakeUpstream['received'] = [];

  async function readBody(req: IncomingMessage): Promise<any> {
    let s = '';
    for await (const c of req) s += c;
    return s ? JSON.parse(s) : {};
  }

  function stream(res: ServerResponse, protocol: 'openai' | 'anthropic', body: any, p: Profile): void {
    const fault = p.fault && Math.random() < (p.faultRate ?? 1) ? p.fault : undefined;
    if (fault) stats.faults++;
    if (fault?.kind === 'reset') return void res.socket?.destroy();
    if (fault?.kind === 'status') {
      const text = JSON.stringify(errorBody(protocol, fault.status));
      res.writeHead(fault.status, { 'content-type': 'application/json' });
      return void res.end(text);
    }
    const pl = plan(body, p, protocol);
    const f = protocol === 'openai' ? openaiFrames(res, pl) : anthropicFrames(res, pl);
    stats.started++;
    stats.active++;
    let timer: NodeJS.Timeout | undefined;
    let done = false;
    const settle = (kind: 'completed' | 'aborted') => {
      if (done) return;
      done = true;
      stats.active--;
      stats[kind]++;
      clearTimeout(timer);
    };
    res.on('close', () => settle(res.writableFinished ? 'completed' : 'aborted'));
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    if (fault?.kind === 'hang') return void res.flushHeaders();

    const cut = fault?.kind === 'truncate' || fault?.kind === 'stream-error' ? fault.afterChunks : Infinity;
    let i = 0;
    const step = () => {
      if (i === 0) f.start();
      if (i >= cut) {
        if (fault?.kind === 'stream-error') f.error();
        // Drop the connection so the client sees no end marker. Counted as
        // completed: the fake ended it, not the peer.
        settle('completed');
        return void res.socket?.end(); // flush what was written, then close without the chunked terminator
      }
      if (i >= pl.pieces.length) {
        f.end();
        return void res.end();
      }
      f.piece(i++);
      timer = setTimeout(step, p.intervalMs);
    };
    timer = setTimeout(step, p.ttftMs);
  }

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://local');
    try {
      if (req.method === 'GET' && url.pathname === '/_stats') {
        const snapshot = { ...stats };
        if (url.searchParams.get('reset') === '1') Object.assign(stats, { started: 0, completed: 0, aborted: 0, faults: 0 });
        res.writeHead(200, { 'content-type': 'application/json' });
        return void res.end(JSON.stringify(snapshot));
      }
      const put = /^\/_profiles\/([\w.-]+)$/.exec(url.pathname);
      if (req.method === 'PUT' && put) {
        profiles.set(put[1]!, { ...DEFAULT_PROFILE, ...(await readBody(req)) });
        res.writeHead(204);
        return void res.end();
      }
      const m = /^\/([\w.-]+)\/v1\/(chat\/completions|messages)$/.exec(url.pathname);
      const profile = m && profiles.get(m[1]!);
      if (req.method !== 'POST' || !m || !profile) {
        res.writeHead(404, { 'content-type': 'application/json' });
        return void res.end('{"error":"unknown profile or route"}');
      }
      const protocol = m[2] === 'messages' ? 'anthropic' : 'openai';
      const body = await readBody(req);
      received.push({ profile: m[1]!, protocol, body });
      if (received.length > 50) received.shift();
      stream(res, protocol, body, profile);
    } catch (err) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(err) }));
    }
  });
  server.keepAliveTimeout = 65_000;

  return {
    server, stats, profiles, received,
    listen: (port = 0, host = '127.0.0.1') =>
      new Promise((resolve) => server.listen(port, host, () => resolve((server.address() as { port: number }).port))),
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
