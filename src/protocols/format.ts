// The two seams of the gateway: how a client protocol is spoken (ClientFormat)
// and how an upstream protocol is spoken (UpstreamAdapter).
import type { SseMessage } from './sse.ts';
import type { ChatRequest, Completion, Protocol, StreamEvent } from './types.ts';

/** Turns canonical events into the client's SSE dialect. Returns text to write. */
export interface StreamEncoder {
  event(ev: StreamEvent): string;
  /** Clean end of stream. */
  end(): string;
  /** Upstream failed after content was already sent. */
  error(message: string): string;
}

export interface ClientFormat {
  name: Protocol;
  parse(body: unknown, defaultMaxTokens: number): ChatRequest;
  streamEncoder(req: ChatRequest, id: string): StreamEncoder;
  completionBody(req: ChatRequest, c: Completion, id: string): unknown;
  errorBody(status: number, type: string, message: string): unknown;
}

/** Decodes one upstream SSE stream into canonical events. */
export interface StreamDecoder {
  decode(msg: SseMessage): StreamEvent[];
  /** True once the upstream signalled a clean end of message. */
  readonly complete: boolean;
}

export interface UpstreamAdapter {
  path: string;
  headers(apiKey: string | undefined): Record<string, string>;
  body(req: ChatRequest, upstreamModel: string): unknown;
  decoder(): StreamDecoder;
}

/** Error reported inside an upstream stream (an SSE error event). */
export class UpstreamStreamError extends Error {}
