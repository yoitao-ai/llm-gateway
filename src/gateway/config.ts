// Gateway configuration: upstreams, routes, prices, API keys. Loaded from JSON.
import { readFileSync } from 'node:fs';
import type { Protocol } from '../protocols/types.ts';

export interface UpstreamConfig {
  name: string;
  protocol: Protocol;
  /** Includes the version prefix, for example http://host/v1 */
  baseUrl: string;
  /** Name of an environment variable holding the upstream credential. Optional. */
  apiKeyEnv?: string;
  /** Abort and fall back if no content arrives within this window. */
  firstTokenTimeoutMs: number;
}

export interface TargetConfig {
  upstream: string;
  /** Model name sent upstream. Defaults to the requested model. */
  model?: string;
  /** Lower runs first. Targets with equal priority are ordered by weighted random. */
  priority: number;
  weight: number;
}

export interface RouteConfig {
  /** Exact model name or a glob with '*'. First matching route wins. */
  match: string;
  targets: TargetConfig[];
}

/** USD per million tokens. */
export interface Price {
  input: number;
  output: number;
}

export interface KeyConfig {
  id: string;
  key: string;
  requestsPerMinute: number;
  monthlyBudgetUsd: number;
}

export interface Config {
  host: string;
  port: number;
  dbPath: string;
  adminToken: string;
  defaultMaxTokens: number;
  /** Upper bound on upstream attempts per request (first try plus fallbacks). */
  maxAttempts: number;
  upstreams: UpstreamConfig[];
  routes: RouteConfig[];
  /** Keyed by upstream model name. */
  prices: Record<string, Price>;
  keys: KeyConfig[];
}

type Raw = Record<string, any>;

function fail(msg: string): never {
  throw new Error(`config: ${msg}`);
}

/** Applies defaults and checks cross references so mistakes fail at startup. */
export function parseConfig(raw: Raw): Config {
  const upstreams: UpstreamConfig[] = (raw.upstreams ?? []).map((u: Raw) => {
    if (u.protocol !== 'openai' && u.protocol !== 'anthropic') fail(`upstream ${u.name}: protocol must be openai or anthropic`);
    if (typeof u.baseUrl !== 'string') fail(`upstream ${u.name}: baseUrl is required`);
    return { name: String(u.name), protocol: u.protocol, baseUrl: u.baseUrl.replace(/\/$/, ''), firstTokenTimeoutMs: u.firstTokenTimeoutMs ?? 10_000, ...(u.apiKeyEnv ? { apiKeyEnv: u.apiKeyEnv } : {}) };
  });
  const names = new Set(upstreams.map((u) => u.name));
  const prices: Record<string, Price> = raw.prices ?? {};
  const routes: RouteConfig[] = (raw.routes ?? []).map((r: Raw) => ({
    match: String(r.match),
    targets: (r.targets ?? []).map((t: Raw) => {
      if (!names.has(t.upstream)) fail(`route ${r.match}: unknown upstream ${t.upstream}`);
      if (t.model !== undefined && !prices[t.model]) fail(`route ${r.match}: no price for model ${t.model}`);
      return { upstream: t.upstream, priority: t.priority ?? 0, weight: t.weight ?? 1, ...(t.model ? { model: t.model } : {}) };
    }),
  }));
  const keys: KeyConfig[] = (raw.keys ?? []).map((k: Raw) => {
    if (typeof k.key !== 'string' || k.key.length < 8) fail(`key ${k.id}: key must be a string of 8+ chars`);
    return { id: String(k.id), key: k.key, requestsPerMinute: k.requestsPerMinute ?? 60, monthlyBudgetUsd: k.monthlyBudgetUsd ?? 10 };
  });
  return {
    host: raw.host ?? '127.0.0.1',
    port: raw.port ?? 8080,
    dbPath: raw.dbPath ?? 'data/usage.db',
    adminToken: raw.adminToken ?? fail('adminToken is required'),
    defaultMaxTokens: raw.defaultMaxTokens ?? 1024,
    maxAttempts: raw.maxAttempts ?? 3,
    upstreams, routes, prices, keys,
  };
}

export function loadConfig(path: string): Config {
  return parseConfig(JSON.parse(readFileSync(path, 'utf8')));
}
