// Runs upstream attempts in candidate order and streams the winner to the client.
//
// Fallback rule: an attempt may be abandoned for the next candidate only while
// nothing has been sent to the client. Triggers are upstream 5xx, 429,
// connection failure, first-token timeout, an in-stream error event, or the
// stream ending early. Other 4xx are returned to the client as they are. Once
// the first content event is forwarded, the request is committed to that
// upstream: later failures end the client stream with an error event.
import { isContent, type ChatRequest, type StreamEvent, type Usage } from '../protocols/types.ts';
import { costUsd, estimateTokens, promptBytes } from '../usage/cost.ts';
import type { Outcome, UsageRecord } from '../usage/store.ts';
import type { Candidate } from './router.ts';
import { UpstreamHttpError, type AttemptStats, type OpenUpstream } from './upstream.ts';

export interface CommitInfo {
  upstream: string;
  upstreamModel: string;
  attempt: number;
  fallback: boolean;
}

/** Client side of a request: SSE stream or a single JSON body. */
export interface Sink {
  /** First content (or an empty completion) is about to be sent: write headers. */
  commit(info: CommitInfo): void;
  /** Resolves when the client can take more (backpressure). */
  write(ev: StreamEvent): void | Promise<void>;
  finish(): void;
  /** Upstream failed after commit. */
  fail(message: string): void;
  /** Request failed before commit. */
  reject(status: number, type: string, message: string): void;
}

export interface RelayInput {
  requestId: string;
  keyId: string;
  entrypoint: UsageRecord['entrypoint'];
  req: ChatRequest;
  candidates: Candidate[];
  maxAttempts: number;
  /** Aborts when the client goes away. */
  signal: AbortSignal;
  sink: Sink;
  open: OpenUpstream;
  record: (r: UsageRecord) => void;
  now?: () => number;
}

export interface RelayResult {
  outcome: Outcome;
  costUsd: number;
  attempts: number;
}

interface Failure {
  retryable: boolean;
  status: number;
  message: string;
}

function classify(err: unknown, timedOut: boolean): Failure {
  if (timedOut) return { retryable: true, status: 504, message: 'first token timeout' };
  if (err instanceof UpstreamHttpError) {
    const retryable = err.status >= 500 || err.status === 429;
    return { retryable, status: retryable ? 502 : err.status, message: err.message };
  }
  // Connection errors, early end of stream, in-stream error events.
  return { retryable: true, status: 502, message: err instanceof Error ? err.message : String(err) };
}

export async function relay(input: RelayInput): Promise<RelayResult> {
  const now = input.now ?? (() => performance.now());
  const wall = Date.now;
  const { req, sink, signal } = input;
  const candidates = input.candidates.slice(0, input.maxAttempts);
  let totalCost = 0;
  const failures: string[] = [];

  for (let attempt = 0; attempt < candidates.length; attempt++) {
    const c = candidates[attempt]!;
    const ctl = new AbortController();
    const onClientGone = () => ctl.abort();
    signal.addEventListener('abort', onClientGone, { once: true });
    if (signal.aborted) ctl.abort();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, c.upstream.firstTokenTimeoutMs);

    const startedWall = wall();
    const started = now();
    const stats: AttemptStats = { accepted: false, status: null };
    const usage: Partial<Usage> = {};
    const pending: StreamEvent[] = [];
    let committed = false;
    let ttftMs: number | null = null;
    let outChars = 0;
    const info: CommitInfo = { upstream: c.upstream.name, upstreamModel: c.model, attempt, fallback: attempt > 0 };

    const commit = async () => {
      committed = true;
      clearTimeout(timer);
      ttftMs = Math.round(now() - started);
      sink.commit(info);
      for (const p of pending) await sink.write(p);
    };

    const finishRecord = (outcome: Outcome, error: string | null): void => {
      // Attempts the upstream never accepted cost nothing. For accepted ones,
      // upstream counts are final only when the stream completed: an
      // Anthropic-shaped message_start carries a placeholder output count, so
      // an interrupted stream takes the larger of that and the streamed text.
      let tokens: Usage = { inputTokens: 0, outputTokens: 0 };
      let estimated = false;
      if (stats.accepted) {
        const finalOutput = outcome === 'ok' && usage.outputTokens !== undefined;
        tokens = {
          inputTokens: usage.inputTokens ?? estimateTokens(promptBytes(req)),
          outputTokens: finalOutput ? usage.outputTokens! : Math.max(usage.outputTokens ?? 0, estimateTokens(outChars)),
        };
        estimated = usage.inputTokens === undefined || !finalOutput;
      }
      const cost = costUsd(c.price, tokens);
      totalCost += cost;
      input.record({
        ts: startedWall, requestId: input.requestId, keyId: input.keyId, entrypoint: input.entrypoint,
        model: req.model, upstream: c.upstream.name, upstreamModel: c.model, attempt, fallback: attempt > 0,
        outcome, status: stats.status, error, ...tokens, usageEstimated: estimated, costUsd: cost,
        ttftMs, durationMs: Math.round(now() - started),
      });
    };

    try {
      for await (const ev of input.open(c, req, ctl.signal, stats)) {
        if (ev.type === 'usage') Object.assign(usage, ev.usage);
        if (!committed) {
          if (!isContent(ev)) {
            pending.push(ev);
            continue;
          }
          await commit();
        }
        if (ev.type === 'text') outChars += ev.text.length;
        else if (ev.type === 'tool_call_delta') outChars += ev.arguments.length;
        await sink.write(ev);
        if (signal.aborted) throw new Error('client disconnected');
      }
      if (signal.aborted) throw new Error('client disconnected');
      if (!committed) await commit(); // completion with no content
      sink.finish();
      finishRecord('ok', null);
      return { outcome: 'ok', costUsd: totalCost, attempts: attempt + 1 };
    } catch (err) {
      if (signal.aborted) {
        finishRecord('cancelled', 'client disconnected');
        return { outcome: 'cancelled', costUsd: totalCost, attempts: attempt + 1 };
      }
      const f = classify(err, timedOut);
      finishRecord('error', f.message);
      if (committed) {
        sink.fail(f.message);
        return { outcome: 'error', costUsd: totalCost, attempts: attempt + 1 };
      }
      if (!f.retryable) {
        sink.reject(f.status, 'upstream_error', f.message);
        return { outcome: 'error', costUsd: totalCost, attempts: attempt + 1 };
      }
      failures.push(`${c.upstream.name}: ${f.message}`);
    } finally {
      clearTimeout(timer);
      signal.removeEventListener('abort', onClientGone);
    }
  }
  sink.reject(502, 'upstream_unavailable', `all upstream attempts failed (${failures.join('; ')})`);
  return { outcome: 'error', costUsd: totalCost, attempts: candidates.length };
}
