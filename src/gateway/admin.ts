// Admin API for the dashboard, plus static hosting of the built dashboard.
import { timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { extname, join, normalize } from 'node:path';
import type { UsageStore } from '../usage/store.ts';
import { summarize } from '../usage/summary.ts';
import type { Config } from './config.ts';
import type { Budget } from './limits.ts';
import { sendJson } from './respond.ts';

interface AdminDeps {
  config: Config;
  store: UsageStore;
  budget: Budget;
  dashboardDir?: string | undefined;
}

const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.json': 'application/json' };

function authorized(req: IncomingMessage, token: string): boolean {
  const given = Buffer.from(req.headers.authorization?.replace(/^Bearer /, '') ?? '');
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

async function serveStatic(res: ServerResponse, dir: string, urlPath: string): Promise<void> {
  const rel = normalize(urlPath.replace(/^\/dashboard\/?/, '') || 'index.html');
  if (rel.startsWith('..')) return sendJson(res, 404, { error: 'not found' });
  try {
    const body = await readFile(join(dir, rel));
    res.writeHead(200, { 'content-type': TYPES[extname(rel)] ?? 'application/octet-stream' });
    res.end(body);
  } catch {
    sendJson(res, 404, { error: 'not found' });
  }
}

export async function handleAdmin(req: IncomingMessage, res: ServerResponse, deps: AdminDeps): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://local');
  if (req.method === 'GET' && deps.dashboardDir && (url.pathname === '/dashboard' || url.pathname.startsWith('/dashboard/'))) {
    return serveStatic(res, deps.dashboardDir, url.pathname);
  }
  if (!url.pathname.startsWith('/admin/')) return sendJson(res, 404, { error: 'not found' });
  if (!authorized(req, deps.config.adminToken)) return sendJson(res, 401, { error: 'admin token required' });

  if (req.method === 'GET' && url.pathname === '/admin/usage') {
    const hours = Number(url.searchParams.get('hours') ?? 24);
    const since = Date.now() - (Number.isFinite(hours) && hours > 0 ? hours : 24) * 3_600_000;
    return sendJson(res, 200, summarize(await deps.store.list(since), since));
  }
  if (req.method === 'GET' && url.pathname === '/admin/keys') {
    return sendJson(res, 200, deps.config.keys.map((k) => ({
      keyId: k.id, requestsPerMinute: k.requestsPerMinute, monthlyBudgetUsd: k.monthlyBudgetUsd, spentThisMonthUsd: deps.budget.spentUsd(k.id),
    })));
  }
  sendJson(res, 404, { error: 'not found' });
}
