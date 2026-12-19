import type { Bucket } from '../api.ts';
import { int, usd } from '../format.ts';

export function StatTiles({ keys }: { keys: Bucket[] }) {
  const sum = (f: (b: Bucket) => number) => keys.reduce((s, b) => s + f(b), 0);
  const tiles: [string, string, string][] = [
    ['Requests', int(sum((b) => b.requests)), `${int(sum((b) => b.attempts))} upstream attempts`],
    ['Cost', usd(sum((b) => b.costUsd)), `${int(sum((b) => b.inputTokens))} in / ${int(sum((b) => b.outputTokens))} out tokens`],
    ['Fallback attempts', int(sum((b) => b.fallbacks)), 'attempts after an earlier upstream failed'],
    ['Cancelled', int(sum((b) => b.cancelled)), 'client disconnected mid-request'],
    ['Errors', int(sum((b) => b.errors)), 'failed attempts, including ones that fell back'],
  ];
  return (
    <div className="grid grid-cols-2 gap-3 md:grid-cols-5">
      {tiles.map(([label, value, hint]) => (
        <div key={label} className="rounded-lg border border-zinc-200 bg-white p-4">
          <div className="text-xs font-medium uppercase tracking-wide text-zinc-500">{label}</div>
          <div className="mt-1 text-2xl font-semibold text-zinc-900">{value}</div>
          <div className="mt-1 text-xs text-zinc-500">{hint}</div>
        </div>
      ))}
    </div>
  );
}
