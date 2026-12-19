import { useState } from 'react';
import type { Summary } from '../api.ts';
import { ms } from '../format.ts';

const SERIES = [
  { key: 'p50', label: 'p50', color: 'var(--series-1)' },
  { key: 'p95', label: 'p95', color: 'var(--series-2)' },
  { key: 'p99', label: 'p99', color: 'var(--series-3)' },
] as const;

/** First-token latency percentiles per key x model x upstream (grouped bars). */
export function TtftChart({ rows }: { rows: Summary['breakdown'] }) {
  const [hover, setHover] = useState<string | null>(null);
  const withData = rows.filter((r) => r.ttftMs.p99 !== null);
  const max = Math.max(1, ...withData.map((r) => r.ttftMs.p99!));
  if (!withData.length) return <p className="text-sm text-zinc-500">No first-token samples in this window.</p>;
  return (
    <div className="rounded-lg border border-zinc-200 bg-white p-4">
      <div className="mb-3 flex items-center gap-4 text-xs text-zinc-600">
        {SERIES.map((s) => (
          <span key={s.key} className="flex items-center gap-1.5">
            <span className="inline-block h-2 w-3 rounded-sm" style={{ background: s.color }} />{s.label}
          </span>
        ))}
        <span className="ml-auto text-zinc-400">0 to {ms(max)}</span>
      </div>
      <div className="space-y-3">
        {withData.map((r) => {
          const id = `${r.keyId}/${r.model}/${r.upstream}`;
          return (
            <div key={id} className="relative grid grid-cols-[14rem_1fr_5rem] items-center gap-3"
              onMouseEnter={() => setHover(id)} onMouseLeave={() => setHover(null)}>
              <div className="text-xs leading-tight text-zinc-700" title={id}>
                <div className="font-medium text-zinc-900">{r.keyId}</div>
                <div className="truncate">{r.model} via <span className="font-mono">{r.upstream}</span></div>
              </div>
              <div className="flex flex-col gap-0.5 py-1">
                {SERIES.map((s) => (
                  <div key={s.key} className="h-2 rounded-r" style={{ width: `${(100 * r.ttftMs[s.key]!) / max}%`, background: s.color }} />
                ))}
              </div>
              <div className="text-right text-xs text-zinc-600">{ms(r.ttftMs.p99)}</div>
              {hover === id && (
                <div className="pointer-events-none absolute left-56 top-full z-10 mt-1 rounded-md border border-zinc-200 bg-white px-3 py-2 text-xs shadow-md">
                  <div className="mb-1 font-medium text-zinc-900">{id}</div>
                  {SERIES.map((s) => (
                    <div key={s.key} className="flex items-center gap-2 text-zinc-700">
                      <span className="inline-block h-2 w-2 rounded-sm" style={{ background: s.color }} />{s.label} {ms(r.ttftMs[s.key])}
                    </div>
                  ))}
                  <div className="mt-1 text-zinc-500">{r.ok} ok of {r.attempts} attempts</div>
                </div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
}
