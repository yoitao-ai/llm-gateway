import type { Summary } from '../../src/usage/summary.ts';

export type { Bucket, Summary } from '../../src/usage/summary.ts';

export interface KeyInfo {
  keyId: string;
  requestsPerMinute: number;
  monthlyBudgetUsd: number;
  spentThisMonthUsd: number;
}

async function get<T>(path: string, token: string): Promise<T> {
  const res = await fetch(path, { headers: { authorization: `Bearer ${token}` } });
  if (res.status === 401) throw new Error('Admin token rejected');
  if (!res.ok) throw new Error(`${path}: HTTP ${res.status}`);
  return res.json() as Promise<T>;
}

export const fetchUsage = (token: string, hours: number) => get<Summary>(`/admin/usage?hours=${hours}`, token);
export const fetchKeys = (token: string) => get<KeyInfo[]>('/admin/keys', token);
