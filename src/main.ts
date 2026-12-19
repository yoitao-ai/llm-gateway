// CLI: node src/main.ts [config.json]
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadConfig } from './gateway/config.ts';
import { createGateway } from './gateway/server.ts';
import { SqliteUsageStore } from './usage/sqlite.ts';

const config = loadConfig(process.argv[2] ?? process.env.GATEWAY_CONFIG ?? 'config/sandbox.json');
if (process.env.GATEWAY_PORT) config.port = Number(process.env.GATEWAY_PORT);
if (process.env.GATEWAY_DB) config.dbPath = process.env.GATEWAY_DB;
const dashboardDir = fileURLToPath(new URL('../dashboard/dist', import.meta.url));
const flushMs = process.env.GATEWAY_USAGE_FLUSH_MS;
const store = new SqliteUsageStore(config.dbPath, flushMs === undefined ? {} : { flushMs: Number(flushMs) });
const gateway = await createGateway({ config, store, ...(existsSync(dashboardDir) ? { dashboardDir } : {}) });
const port = await gateway.listen();
console.log(`gateway listening on http://${config.host}:${port} (pid ${process.pid})`);
for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => void gateway.close().then(() => store.close()).then(() => process.exit(0)));
}
