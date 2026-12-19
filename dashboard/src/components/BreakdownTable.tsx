import type { Summary } from '../api.ts';
import { int, ms, usd } from '../format.ts';

export function BreakdownTable({ rows }: { rows: Summary['breakdown'] }) {
  const sorted = [...rows].sort((a, b) => a.keyId.localeCompare(b.keyId) || a.model.localeCompare(b.model) || a.upstream.localeCompare(b.upstream));
  return (
    <div className="overflow-x-auto rounded-lg border border-zinc-200 bg-white">
      <table className="w-full text-sm">
        <thead className="bg-zinc-50 text-left text-xs uppercase tracking-wide text-zinc-500">
          <tr>
            {['Key', 'Model', 'Upstream', 'Attempts', 'OK', 'Errors', 'Fallbacks', 'Cancelled', 'Tokens in / out', 'Cost', 'TTFT p50', 'p95', 'p99'].map((h) => (
              <th key={h} className="px-3 py-2 font-medium">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {sorted.map((r) => (
            <tr key={`${r.keyId}/${r.model}/${r.upstream}`} className="border-t border-zinc-100">
              <td className="px-3 py-2 text-zinc-900">{r.keyId}</td>
              <td className="px-3 py-2 font-mono text-xs">{r.model}</td>
              <td className="px-3 py-2 font-mono text-xs">{r.upstream}</td>
              <td className="px-3 py-2">{int(r.attempts)}</td>
              <td className="px-3 py-2">{int(r.ok)}</td>
              <td className="px-3 py-2">{int(r.errors)}</td>
              <td className="px-3 py-2">{int(r.fallbacks)}</td>
              <td className="px-3 py-2">{int(r.cancelled)}</td>
              <td className="px-3 py-2">{int(r.inputTokens)} / {int(r.outputTokens)}</td>
              <td className="px-3 py-2">{usd(r.costUsd)}</td>
              <td className="px-3 py-2">{ms(r.ttftMs.p50)}</td>
              <td className="px-3 py-2">{ms(r.ttftMs.p95)}</td>
              <td className="px-3 py-2">{ms(r.ttftMs.p99)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
