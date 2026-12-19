// HTTP entrypoints. Everything with side effects (upstream transport, usage
// store, randomness) is injected so tests and benchmarks can swap it.
import { randomUUID } from 'node:crypto';
import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { anthropicFormat } from '../protocols/anthropic/inbound.ts';
import type { ClientFormat } from '../protocols/format.ts';
import { openaiFormat } from '../protocols/openai/inbound.ts';
import { BadRequest } from '../protocols/types.ts';
import { upperBoundUsd } from '../usage/cost.ts';
import type { UsageStore } from '../usage/store.ts';
import { handleAdmin } from './admin.ts';
import type { Config, KeyConfig } from './config.ts';
import { Budget, RateLimiter, monthOf } from './limits.ts';
import { relay } from './relay.ts';
import { jsonSink, sendJson, streamSink } from './respond.ts';
import { createRouter } from './router.ts';
import { httpUpstream, type OpenUpstream } from './upstream.ts';

const MAX_BODY_BYTES = 1 << 20;

export interface GatewayDeps {
  config: Config;
  store: UsageStore;
  open?: OpenUpstream;
  random?: () => number;
  /** Directory with the built dashboard, served at /dashboard/. */
  dashboardDir?: string;
}

export interface Gateway {
  server: http.Server;
  budget: Budget;
  listen(port?: number, host?: string): Promise<number>;
  close(): Promise<void>;
}

class HttpError extends Error {
  readonly status: number;
  readonly type: string;
  constructor(status: number, type: string, message: string) {
    super(message);
    this.status = status;
    this.type = type;
  }
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) throw new HttpError(413, 'invalid_request_error', 'request body too large');
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpError(400, 'invalid_request_error', 'body is not valid JSON');
  }
}

function apiKeyOf(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization;
  if (auth?.startsWith('Bearer ')) return auth.slice(7);
  const x = req.headers['x-api-key'];
  return typeof x === 'string' ? x : undefined;
}

export async function createGateway(deps: GatewayDeps): Promise<Gateway> {
  const { config, store } = deps;
  const open = deps.open ?? httpUpstream();
  const route = createRouter(config, deps.random);
  const keys = new Map<string, KeyConfig>(config.keys.map((k) => [k.key, k]));
  const limiter = new RateLimiter();
  const budget = new Budget(await store.monthSpend(monthOf(Date.now())));

  async function handleChat(req: IncomingMessage, res: ServerResponse, format: ClientFormat): Promise<void> {
    const requestId = `req_${randomUUID().replaceAll('-', '')}`;
    // Listen before any await so a client that leaves early is never missed.
    const client = new AbortController();
    res.once('close', () => {
      if (!res.writableFinished) client.abort();
    });
    const fail = (e: HttpError, headers: Record<string, string> = {}) =>
      sendJson(res, e.status, format.errorBody(e.status, e.type, e.message), { 'x-request-id': requestId, ...headers });
    try {
      const key = keys.get(apiKeyOf(req) ?? '');
      if (!key) throw new HttpError(401, 'authentication_error', 'missing or unknown API key');
      const body = await readJson(req);
      const chat = format.parse(body, config.defaultMaxTokens);
      if (!Number.isInteger(chat.maxTokens) || chat.maxTokens < 1) throw new BadRequest('max_tokens must be a positive integer');
      const candidates = route(chat.model);
      if (!candidates) throw new HttpError(404, 'not_found_error', `no route for model '${chat.model}'`);

      const wait = limiter.take(key.id, key.requestsPerMinute);
      if (wait > 0) return fail(new HttpError(429, 'rate_limit_error', 'request rate limit exceeded for this key'), { 'retry-after': String(wait) });
      const reservation = budget.reserve(key.id, key.monthlyBudgetUsd, upperBoundUsd(chat, candidates.map((c) => c.price)));
      if (!reservation) return fail(new HttpError(429, 'budget_exceeded', 'monthly budget exhausted for this key'));

      if (client.signal.aborted || res.destroyed) {
        budget.settle(reservation, 0); // client left before any upstream work
        return;
      }
      try {
        const result = await relay({
          requestId, keyId: key.id, entrypoint: format.name, req: chat, candidates,
          maxAttempts: config.maxAttempts, signal: client.signal, open,
          sink: (chat.stream ? streamSink : jsonSink)(res, format, chat, requestId),
          record: (r) => store.record(r),
        });
        budget.settle(reservation, result.costUsd);
      } catch (err) {
        budget.settle(reservation, 0);
        throw err;
      }
    } catch (err) {
      if (err instanceof HttpError) return fail(err);
      if (err instanceof BadRequest) return fail(new HttpError(400, 'invalid_request_error', err.message));
      console.error(requestId, err);
      if (!res.headersSent) fail(new HttpError(500, 'api_error', 'internal error'));
      else res.destroy();
    }
  }

  const server = http.createServer((req, res) => {
    const path = (req.url ?? '/').split('?')[0];
    if (req.method === 'POST' && path === '/v1/chat/completions') void handleChat(req, res, openaiFormat);
    else if (req.method === 'POST' && path === '/v1/messages') void handleChat(req, res, anthropicFormat);
    else if (req.method === 'GET' && path === '/healthz') sendJson(res, 200, { ok: true });
    else void handleAdmin(req, res, { config, store, budget, dashboardDir: deps.dashboardDir });
  });
  server.keepAliveTimeout = 65_000;

  return {
    server,
    budget,
    listen: (port = config.port, host = config.host) =>
      new Promise((resolve) => server.listen(port, host, () => resolve((server.address() as { port: number }).port))),
    close: () => new Promise((resolve) => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}
