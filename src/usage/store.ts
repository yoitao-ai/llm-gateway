// Usage records and the storage seam. The gateway only depends on UsageStore;
// SqliteUsageStore is the bundled implementation (see README for PostgreSQL).
import type { Protocol } from '../protocols/types.ts';

export type Outcome = 'ok' | 'error' | 'cancelled';

/** One row per upstream attempt. */
export interface UsageRecord {
  ts: number; // epoch ms when the attempt started
  requestId: string;
  keyId: string;
  entrypoint: Protocol;
  model: string; // model the client asked for
  upstream: string;
  upstreamModel: string;
  attempt: number; // 0 = first try
  fallback: boolean; // attempt > 0
  outcome: Outcome;
  status: number | null; // upstream HTTP status, null if no response
  error: string | null;
  inputTokens: number;
  outputTokens: number;
  usageEstimated: boolean;
  costUsd: number;
  ttftMs: number | null; // attempt start to first content event
  durationMs: number;
}

export interface UsageStore {
  /** Must not throw into the request path; implementations may buffer. */
  record(r: UsageRecord): void;
  /** Total cost per key for a month (YYYY-MM, UTC). Used to seed budgets at startup. */
  monthSpend(month: string): Promise<Map<string, number>>;
  /** Records with ts >= sinceMs, oldest first. */
  list(sinceMs: number): Promise<UsageRecord[]>;
  close(): Promise<void>;
}
