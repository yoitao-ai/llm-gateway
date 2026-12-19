// HTTP transport to upstreams. Always requests a stream; non-streaming clients
// get the events folded into one body, so there is a single upstream code path.
import http, { type IncomingMessage } from 'node:http';
import https from 'node:https';
import { anthropicUpstream } from '../protocols/anthropic/outbound.ts';
import type { UpstreamAdapter } from '../protocols/format.ts';
import { openaiUpstream } from '../protocols/openai/outbound.ts';
import { SseParser } from '../protocols/sse.ts';
import type { ChatRequest, Protocol, StreamEvent } from '../protocols/types.ts';
import type { Candidate } from './router.ts';

export const ADAPTERS: Record<Protocol, UpstreamAdapter> = { openai: openaiUpstream, anthropic: anthropicUpstream };

/** Upstream answered with a non-200 status. */
export class UpstreamHttpError extends Error {
  readonly status: number;
  constructor(status: number, body: string) {
    super(`upstream status ${status}: ${body.slice(0, 300)}`);
    this.status = status;
  }
}

/** Upstream closed the stream without its end-of-message marker. */
export class PrematureEnd extends Error {
  constructor() {
    super('upstream stream ended early');
  }
}

export interface AttemptStats {
  /** Upstream returned 200 and started streaming. */
  accepted: boolean;
  status: number | null;
}

/** The seam tests and benchmarks can replace. Must stop work when signal aborts. */
export type OpenUpstream = (c: Candidate, req: ChatRequest, signal: AbortSignal, stats: AttemptStats) => AsyncIterable<StreamEvent>;

async function readCapped(res: IncomingMessage, cap: number): Promise<string> {
  let out = '';
  for await (const chunk of res) {
    out += chunk;
    if (out.length > cap) break;
  }
  return out;
}

export function httpUpstream(): OpenUpstream {
  const agents = {
    'http:': new http.Agent({ keepAlive: true }),
    'https:': new https.Agent({ keepAlive: true }),
  };
  return async function* open(c, req, signal, stats) {
    const adapter = ADAPTERS[c.upstream.protocol];
    const url = new URL(c.upstream.baseUrl + adapter.path);
    const body = JSON.stringify(adapter.body(req, c.model));
    const apiKey = c.upstream.apiKeyEnv ? process.env[c.upstream.apiKeyEnv] : undefined;
    const mod = url.protocol === 'https:' ? https : http;
    const res = await new Promise<IncomingMessage>((resolve, reject) => {
      const r = mod.request(url, {
        method: 'POST',
        agent: agents[url.protocol as 'http:' | 'https:'],
        signal,
        headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), accept: 'text/event-stream', ...adapter.headers(apiKey) },
      }, resolve);
      r.on('error', reject);
      r.end(body);
    });
    stats.status = res.statusCode ?? null;
    try {
      res.setEncoding('utf8');
      if (res.statusCode !== 200) throw new UpstreamHttpError(res.statusCode ?? 0, await readCapped(res, 4096));
      stats.accepted = true;
      const parser = new SseParser();
      const decoder = adapter.decoder();
      for await (const chunk of res) {
        for (const msg of parser.push(chunk)) yield* decoder.decode(msg);
      }
      if (!decoder.complete) throw new PrematureEnd();
    } finally {
      if (!res.complete) res.destroy();
    }
  };
}
