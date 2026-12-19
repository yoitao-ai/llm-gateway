// Aggregates usage records for the dashboard: per key, and per key x model x upstream.
import type { UsageRecord } from './store.ts';

export interface Bucket {
  attempts: number;
  requests: number; // distinct request ids
  ok: number;
  errors: number;
  cancelled: number;
  fallbacks: number; // attempts that ran because an earlier attempt failed
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  ttftMs: { p50: number | null; p95: number | null; p99: number | null };
}

export interface Summary {
  sinceMs: number;
  keys: (Bucket & { keyId: string })[];
  breakdown: (Bucket & { keyId: string; model: string; upstream: string })[];
}

/** Nearest-rank percentile on a sorted array. */
export function percentile(sorted: number[], p: number): number | null {
  if (!sorted.length) return null;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;
}

function bucket(rows: UsageRecord[]): Bucket {
  const ttft = rows.flatMap((r) => (r.ttftMs === null ? [] : [r.ttftMs])).sort((a, b) => a - b);
  return {
    attempts: rows.length,
    requests: new Set(rows.map((r) => r.requestId)).size,
    ok: rows.filter((r) => r.outcome === 'ok').length,
    errors: rows.filter((r) => r.outcome === 'error').length,
    cancelled: rows.filter((r) => r.outcome === 'cancelled').length,
    fallbacks: rows.filter((r) => r.fallback).length,
    inputTokens: rows.reduce((s, r) => s + r.inputTokens, 0),
    outputTokens: rows.reduce((s, r) => s + r.outputTokens, 0),
    costUsd: rows.reduce((s, r) => s + r.costUsd, 0),
    ttftMs: { p50: percentile(ttft, 50), p95: percentile(ttft, 95), p99: percentile(ttft, 99) },
  };
}

function groupBy(rows: UsageRecord[], key: (r: UsageRecord) => string): Map<string, UsageRecord[]> {
  const m = new Map<string, UsageRecord[]>();
  for (const r of rows) {
    const k = key(r);
    const list = m.get(k);
    if (list) list.push(r);
    else m.set(k, [r]);
  }
  return m;
}

// ponytail: aggregates in process from raw rows; move to SQL GROUP BY plus
// percentile_cont (PostgreSQL) once the window holds millions of rows.
export function summarize(rows: UsageRecord[], sinceMs: number): Summary {
  const keys = [...groupBy(rows, (r) => r.keyId)].map(([keyId, rs]) => ({ keyId, ...bucket(rs) }));
  const breakdown = [...groupBy(rows, (r) => `${r.keyId}\u0000${r.model}\u0000${r.upstream}`)].map(([k, rs]) => {
    const [keyId, model, upstream] = k.split('\u0000') as [string, string, string];
    return { keyId, model, upstream, ...bucket(rs) };
  });
  return { sinceMs, keys, breakdown };
}
