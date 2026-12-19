// Model name -> ordered list of upstream candidates (first try, then fallbacks).
import type { Config, Price, TargetConfig, UpstreamConfig } from './config.ts';

export interface Candidate {
  upstream: UpstreamConfig;
  model: string;
  price: Price;
}

function globToRegExp(glob: string): RegExp {
  const escaped = glob.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
  return new RegExp(`^${escaped}$`);
}

/** Weighted shuffle without replacement: higher weight tends to go first. */
function weightedOrder<T extends { weight: number }>(items: T[], random: () => number): T[] {
  const pool = [...items];
  const out: T[] = [];
  while (pool.length) {
    const total = pool.reduce((s, t) => s + t.weight, 0);
    let r = random() * total;
    let i = 0;
    while (i < pool.length - 1 && (r -= pool[i]!.weight) >= 0) i++;
    out.push(...pool.splice(i, 1));
  }
  return out;
}

export type Router = (model: string) => Candidate[] | undefined;

export function createRouter(cfg: Config, random: () => number = Math.random): Router {
  const upstreams = new Map(cfg.upstreams.map((u) => [u.name, u]));
  const routes = cfg.routes.map((r) => ({ re: globToRegExp(r.match), targets: r.targets }));
  return (model) => {
    const route = routes.find((r) => r.re.test(model));
    if (!route) return undefined;
    const byPriority = new Map<number, TargetConfig[]>();
    for (const t of route.targets) byPriority.set(t.priority, [...(byPriority.get(t.priority) ?? []), t]);
    const ordered = [...byPriority.keys()].sort((a, b) => a - b).flatMap((p) => weightedOrder(byPriority.get(p)!, random));
    const out: Candidate[] = [];
    for (const t of ordered) {
      const upstreamModel = t.model ?? model;
      const price = cfg.prices[upstreamModel];
      if (!price) continue; // config check covers explicit models; unpriced wildcard targets are not routable
      out.push({ upstream: upstreams.get(t.upstream)!, model: upstreamModel, price });
    }
    return out.length ? out : undefined;
  };
}
