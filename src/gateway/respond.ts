// Sinks: how relay output reaches the client, as SSE or as one JSON body.
import type { ServerResponse } from 'node:http';
import type { ClientFormat } from '../protocols/format.ts';
import { foldEvent, newCompletion, type ChatRequest, type StreamEvent } from '../protocols/types.ts';
import type { CommitInfo, Sink } from './relay.ts';

export function sendJson(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent || res.destroyed) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...headers });
  res.end(text);
}

function gatewayHeaders(requestId: string, info: CommitInfo): Record<string, string> {
  return {
    'x-request-id': requestId,
    'x-gateway-upstream': info.upstream,
    'x-gateway-upstream-model': info.upstreamModel,
    'x-gateway-attempt': String(info.attempt + 1),
    'x-gateway-fallback': String(info.fallback),
  };
}

export function streamSink(res: ServerResponse, format: ClientFormat, req: ChatRequest, requestId: string): Sink {
  const enc = format.streamEncoder(req, requestId);
  const closed = new Promise<void>((resolve) => res.once('close', resolve));
  return {
    commit(info) {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', ...gatewayHeaders(requestId, info) });
    },
    async write(ev: StreamEvent) {
      const text = enc.event(ev);
      if (text === '' || res.destroyed) return;
      if (!res.write(text)) await Promise.race([new Promise((r) => res.once('drain', r)), closed]);
    },
    finish() {
      res.end(enc.end());
    },
    fail(message) {
      res.end(enc.error(message));
    },
    reject(status, type, message) {
      sendJson(res, status, format.errorBody(status, type, message), { 'x-request-id': requestId });
    },
  };
}

export function jsonSink(res: ServerResponse, format: ClientFormat, req: ChatRequest, requestId: string): Sink {
  const completion = newCompletion();
  let headers: Record<string, string> = {};
  return {
    commit(info) {
      headers = gatewayHeaders(requestId, info);
    },
    write(ev) {
      foldEvent(completion, ev);
    },
    finish() {
      sendJson(res, 200, format.completionBody(req, completion, requestId), headers);
    },
    fail(message) {
      sendJson(res, 502, format.errorBody(502, 'upstream_error', message), headers);
    },
    reject(status, type, message) {
      sendJson(res, status, format.errorBody(status, type, message), { 'x-request-id': requestId });
    },
  };
}
