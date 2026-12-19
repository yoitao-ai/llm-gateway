// Shared test rig: a scripted fake upstream plus a gateway wired to it.
import { createFakeUpstream, type Profile } from '../src/fake-upstream/server.ts';
import { parseConfig } from '../src/gateway/config.ts';
import { createGateway } from '../src/gateway/server.ts';
import { SseParser, type SseMessage } from '../src/protocols/sse.ts';
import { SqliteUsageStore } from '../src/usage/sqlite.ts';

export const KEY = 'sk-sample-key-a';
export const KEY_B = 'sk-sample-key-b';
export const ADMIN = 'admin-sample-token';

export interface UpstreamSpec {
  protocol: 'openai' | 'anthropic';
  profile?: Partial<Profile>;
  /** Point at a closed port to simulate connection failure. */
  dead?: boolean;
  firstTokenTimeoutMs?: number;
}

export interface RigOptions {
  upstreams: Record<string, UpstreamSpec>;
  routes: { match: string; targets: { upstream: string; model: string; priority?: number; weight?: number }[] }[];
  keys?: { id: string; key: string; requestsPerMinute?: number; monthlyBudgetUsd?: number }[];
  maxAttempts?: number;
  random?: () => number;
}

export async function rig(opts: RigOptions) {
  const fake = createFakeUpstream({});
  const fakePort = await fake.listen();
  for (const [name, spec] of Object.entries(opts.upstreams)) {
    fake.profiles.set(name, { ttftMs: 5, chunks: 5, intervalMs: 2, ...spec.profile });
  }
  const models = new Set(opts.routes.flatMap((r) => r.targets.map((t) => t.model)));
  const config = parseConfig({
    adminToken: ADMIN,
    maxAttempts: opts.maxAttempts ?? 3,
    upstreams: Object.entries(opts.upstreams).map(([name, s]) => ({
      name, protocol: s.protocol, firstTokenTimeoutMs: s.firstTokenTimeoutMs ?? 2000,
      baseUrl: s.dead ? 'http://127.0.0.1:1/v1' : `http://127.0.0.1:${fakePort}/${name}/v1`,
    })),
    routes: opts.routes,
    prices: Object.fromEntries([...models].map((m) => [m, { input: 1, output: 2 }])),
    keys: opts.keys ?? [
      { id: 'team-a', key: KEY, requestsPerMinute: 1000, monthlyBudgetUsd: 100 },
      { id: 'team-b', key: KEY_B, requestsPerMinute: 1000, monthlyBudgetUsd: 100 },
    ],
  });
  const store = new SqliteUsageStore(':memory:');
  const gateway = await createGateway({ config, store, random: opts.random ?? (() => 0) });
  const port = await gateway.listen(0, '127.0.0.1');
  const url = `http://127.0.0.1:${port}`;
  return {
    fake, gateway, store, url, config,
    async close() {
      await gateway.close();
      await fake.close();
      await store.close();
    },
  };
}

export type Rig = Awaited<ReturnType<typeof rig>>;

export function post(url: string, path: string, body: unknown, init: { key?: string; signal?: AbortSignal } = {}) {
  return fetch(url + path, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${init.key ?? KEY}` },
    body: JSON.stringify(body),
    ...(init.signal ? { signal: init.signal } : {}),
  });
}

/** Reads a whole SSE response into parsed messages. */
export async function sseMessages(res: Response): Promise<SseMessage[]> {
  return new SseParser().push(await res.text());
}

export function jsonData(msgs: SseMessage[]): any[] {
  return msgs.filter((m) => m.data !== '[DONE]').map((m) => JSON.parse(m.data));
}

export async function until(cond: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error('condition not met in time');
    await new Promise((r) => setTimeout(r, 10));
  }
}

export const openaiBody = (model: string, extra: Record<string, unknown> = {}) => ({
  model, messages: [{ role: 'user', content: 'hello' }], ...extra,
});

export const anthropicBody = (model: string, extra: Record<string, unknown> = {}) => ({
  model, max_tokens: 64, messages: [{ role: 'user', content: 'hello' }], ...extra,
});
