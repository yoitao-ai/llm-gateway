import { useCallback, useEffect, useState } from 'react';
import { fetchKeys, fetchUsage, type KeyInfo, type Summary } from './api.ts';
import { BreakdownTable } from './components/BreakdownTable.tsx';
import { KeyTable } from './components/KeyTable.tsx';
import { StatTiles } from './components/StatTiles.tsx';
import { TtftChart } from './components/TtftChart.tsx';

const WINDOWS = [[1, 'Last hour'], [24, 'Last 24 hours'], [24 * 7, 'Last 7 days'], [24 * 30, 'Last 30 days']] as const;

function initialToken(): string {
  const fromHash = new URLSearchParams(location.hash.slice(1)).get('token');
  if (fromHash) {
    localStorage.setItem('adminToken', fromHash);
    history.replaceState(null, '', location.pathname);
  }
  return fromHash ?? localStorage.getItem('adminToken') ?? '';
}

export function App() {
  const [token, setToken] = useState(initialToken);
  const [hours, setHours] = useState<number>(24);
  const [selected, setSelected] = useState('');
  const [data, setData] = useState<{ usage: Summary; keys: KeyInfo[] } | null>(null);
  const [error, setError] = useState('');
  const [updated, setUpdated] = useState<Date | null>(null);

  const load = useCallback(async () => {
    if (!token) return;
    try {
      const [usage, keys] = await Promise.all([fetchUsage(token, hours), fetchKeys(token)]);
      setData({ usage, keys });
      setError('');
      setUpdated(new Date());
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }, [token, hours]);

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 5000);
    return () => clearInterval(t);
  }, [load]);

  if (!token) {
    return (
      <form className="mx-auto mt-24 max-w-sm space-y-3 rounded-lg border border-zinc-200 bg-white p-6"
        onSubmit={(e) => {
          e.preventDefault();
          const v = new FormData(e.currentTarget).get('token') as string;
          localStorage.setItem('adminToken', v);
          setToken(v);
        }}>
        <label className="block text-sm font-medium text-zinc-800" htmlFor="token">Admin token</label>
        <input id="token" name="token" type="password" className="w-full rounded border border-zinc-300 px-3 py-2 text-sm" />
        <button className="rounded bg-zinc-900 px-3 py-2 text-sm text-white">Open dashboard</button>
      </form>
    );
  }

  const breakdown = (data?.usage.breakdown ?? []).filter((r) => !selected || r.keyId === selected);
  return (
    <main className="mx-auto max-w-7xl space-y-6 px-6 py-8 text-zinc-800">
      <header className="flex flex-wrap items-center gap-3">
        <h1 className="mr-auto text-xl font-semibold text-zinc-900">Gateway usage</h1>
        <select aria-label="Time window" value={hours} onChange={(e) => setHours(Number(e.target.value))}
          className="rounded border border-zinc-300 bg-white px-2 py-1.5 text-sm">
          {WINDOWS.map(([h, label]) => <option key={h} value={h}>{label}</option>)}
        </select>
        <select aria-label="API key" value={selected} onChange={(e) => setSelected(e.target.value)}
          className="rounded border border-zinc-300 bg-white px-2 py-1.5 text-sm">
          <option value="">All keys</option>
          {data?.keys.map((k) => <option key={k.keyId} value={k.keyId}>{k.keyId}</option>)}
        </select>
        <span className="text-xs text-zinc-500">{updated ? `Updated ${updated.toLocaleTimeString()}` : 'Loading'}</span>
      </header>
      {error && <p className="rounded border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">{error}</p>}
      {data && (
        <>
          <StatTiles keys={data.usage.keys.filter((k) => !selected || k.keyId === selected)} />
          <section className="space-y-2">
            <h2 className="text-sm font-semibold text-zinc-900">By API key</h2>
            <KeyTable rows={data.usage.keys} keys={data.keys} selected={selected} onSelect={setSelected} />
          </section>
          <section className="space-y-2">
            <h2 className="text-sm font-semibold text-zinc-900">Time to first token by model and upstream</h2>
            <TtftChart rows={breakdown} />
          </section>
          <section className="space-y-2">
            <h2 className="text-sm font-semibold text-zinc-900">By model and upstream</h2>
            <BreakdownTable rows={breakdown} />
          </section>
        </>
      )}
    </main>
  );
}
