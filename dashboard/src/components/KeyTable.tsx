import type { Bucket, KeyInfo } from '../api.ts';
import { int, ms, pct, usd } from '../format.ts';

type Row = Bucket & { keyId: string };

export function KeyTable({ rows, keys, selected, onSelect }: { rows: Row[]; keys: KeyInfo[]; selected: string; onSelect: (k: string) => void }) {
  const byId = new Map(rows.map((r) => [r.keyId, r]));
  return (
    <div className="overflow-x-auto rounded-lg border border-zinc-200 bg-white">
      <table className="w-full text-sm">
        <thead className="bg-zinc-50 text-left text-xs uppercase tracking-wide text-zinc-500">
          <tr>
            {['Key', 'Requests', 'Tokens in / out', 'Cost (window)', 'Month budget', 'Fallbacks', 'Cancelled', 'Errors', 'TTFT p50', 'p95', 'p99'].map((h) => (
              <th key={h} className="px-3 py-2 font-medium">{h}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {keys.map((k) => {
            const r = byId.get(k.keyId);
            const used = k.monthlyBudgetUsd ? Math.min(1, k.spentThisMonthUsd / k.monthlyBudgetUsd) : 0;
            return (
              <tr key={k.keyId} onClick={() => onSelect(selected === k.keyId ? '' : k.keyId)}
                className={`cursor-pointer border-t border-zinc-100 hover:bg-zinc-50 ${selected === k.keyId ? 'bg-blue-50' : ''}`}>
                <td className="px-3 py-2 font-medium text-zinc-900">{k.keyId}</td>
                <td className="px-3 py-2">{int(r?.requests ?? 0)}</td>
                <td className="px-3 py-2">{int(r?.inputTokens ?? 0)} / {int(r?.outputTokens ?? 0)}</td>
                <td className="px-3 py-2">{usd(r?.costUsd ?? 0)}</td>
                <td className="px-3 py-2">
                  <div className="flex items-center gap-2" title={`${usd(k.spentThisMonthUsd)} of ${usd(k.monthlyBudgetUsd)}`}>
                    <div className="h-1.5 w-20 rounded-full bg-zinc-100">
                      <div className="h-1.5 rounded-full bg-zinc-700" style={{ width: `${used * 100}%` }} />
                    </div>
                    <span className="text-xs text-zinc-600">{usd(k.spentThisMonthUsd)} / {usd(k.monthlyBudgetUsd)}</span>
                  </div>
                </td>
                <td className="px-3 py-2">{int(r?.fallbacks ?? 0)} <span className="text-xs text-zinc-500">{pct(r?.fallbacks ?? 0, r?.attempts ?? 0)}</span></td>
                <td className="px-3 py-2">{int(r?.cancelled ?? 0)}</td>
                <td className="px-3 py-2">{int(r?.errors ?? 0)}</td>
                <td className="px-3 py-2">{ms(r?.ttftMs.p50 ?? null)}</td>
                <td className="px-3 py-2">{ms(r?.ttftMs.p95 ?? null)}</td>
                <td className="px-3 py-2">{ms(r?.ttftMs.p99 ?? null)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
