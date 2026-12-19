// Cost math. Prices are USD per million tokens.
import type { Price } from '../gateway/config.ts';
import type { ChatRequest, Usage } from '../protocols/types.ts';

export function costUsd(price: Price, u: Usage): number {
  return (u.inputTokens * price.input + u.outputTokens * price.output) / 1_000_000;
}

/** UTF-8 size of everything the model reads. */
export function promptBytes(req: ChatRequest): number {
  return Buffer.byteLength(JSON.stringify([req.system ?? '', req.messages, req.tools ?? []]));
}

/**
 * Conservative cost ceiling for budget reservation. Byte-level BPE tokenizers
 * emit at most one token per input byte, so promptBytes bounds input tokens;
 * output is bounded by maxTokens. Uses the most expensive candidate because a
 * fallback may land there.
 */
export function upperBoundUsd(req: ChatRequest, prices: Price[]): number {
  const usage = { inputTokens: promptBytes(req), outputTokens: req.maxTokens };
  return Math.max(0, ...prices.map((p) => costUsd(p, usage)));
}

/**
 * Used only when an upstream accepted a request but never reported usage
 * (client cancelled or stream broke). Roughly 4 characters per token for
 * English text; records carry usage_estimated = 1 so reports can separate them.
 */
export function estimateTokens(chars: number): number {
  return Math.ceil(chars / 4);
}
