// node:sqlite implementation of UsageStore (no native addon to install).
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { UsageRecord, UsageStore } from './store.ts';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY,
  ts INTEGER NOT NULL,
  request_id TEXT NOT NULL,
  key_id TEXT NOT NULL,
  entrypoint TEXT NOT NULL,
  model TEXT NOT NULL,
  upstream TEXT NOT NULL,
  upstream_model TEXT NOT NULL,
  attempt INTEGER NOT NULL,
  fallback INTEGER NOT NULL,
  outcome TEXT NOT NULL,
  status INTEGER,
  error TEXT,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  usage_estimated INTEGER NOT NULL,
  cost_usd REAL NOT NULL,
  ttft_ms INTEGER,
  duration_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_ts ON usage (ts);
CREATE INDEX IF NOT EXISTS usage_key_ts ON usage (key_id, ts);
`;

const COLUMNS = ['ts', 'request_id', 'key_id', 'entrypoint', 'model', 'upstream', 'upstream_model', 'attempt', 'fallback', 'outcome', 'status', 'error', 'input_tokens', 'output_tokens', 'usage_estimated', 'cost_usd', 'ttft_ms', 'duration_ms'];

function toRow(r: UsageRecord): (string | number | null)[] {
  return [r.ts, r.requestId, r.keyId, r.entrypoint, r.model, r.upstream, r.upstreamModel, r.attempt, r.fallback ? 1 : 0, r.outcome, r.status, r.error, r.inputTokens, r.outputTokens, r.usageEstimated ? 1 : 0, r.costUsd, r.ttftMs, r.durationMs];
}

function fromRow(row: Record<string, any>): UsageRecord {
  return {
    ts: row.ts, requestId: row.request_id, keyId: row.key_id, entrypoint: row.entrypoint, model: row.model,
    upstream: row.upstream, upstreamModel: row.upstream_model, attempt: row.attempt, fallback: row.fallback === 1,
    outcome: row.outcome, status: row.status, error: row.error, inputTokens: row.input_tokens, outputTokens: row.output_tokens,
    usageEstimated: row.usage_estimated === 1, costUsd: row.cost_usd, ttftMs: row.ttft_ms, durationMs: row.duration_ms,
  };
}

export class SqliteUsageStore implements UsageStore {
  private readonly db: DatabaseSync;
  private readonly insert: StatementSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL;');
    this.db.exec(SCHEMA);
    this.insert = this.db.prepare(`INSERT INTO usage (${COLUMNS.join(', ')}) VALUES (${COLUMNS.map(() => '?').join(', ')})`);
  }

  record(r: UsageRecord): void {
    try {
      this.insert.run(...toRow(r));
    } catch (err) {
      console.error('usage record failed', err);
    }
  }

  async monthSpend(month: string): Promise<Map<string, number>> {
    const start = Date.parse(`${month}-01T00:00:00Z`);
    const end = new Date(start);
    end.setUTCMonth(end.getUTCMonth() + 1);
    const rows = this.db.prepare('SELECT key_id, SUM(cost_usd) AS usd FROM usage WHERE ts >= ? AND ts < ? GROUP BY key_id').all(start, end.getTime());
    return new Map(rows.map((r) => [String(r.key_id), Number(r.usd)]));
  }

  async list(sinceMs: number): Promise<UsageRecord[]> {
    return this.db.prepare('SELECT * FROM usage WHERE ts >= ? ORDER BY ts').all(sinceMs).map(fromRow);
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
