// One command for the local sandbox: fake upstream + gateway + dashboard, then
// a short burst of sample traffic so the dashboard has data.
//   npm run dev                 everything
//   npm run dev -- --no-traffic skip the sample traffic
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { sendSampleTraffic } from './sample-traffic.ts';

const GATEWAY = 'http://127.0.0.1:8080';
const children: ChildProcess[] = [];

function start(script: string, args: string[]): void {
  children.push(spawn(process.execPath, ['--disable-warning=ExperimentalWarning', script, ...args], { stdio: 'inherit' }));
}

async function waitUp(url: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    try {
      await fetch(url);
      return;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  throw new Error(`${url} did not come up`);
}

if (!existsSync('dashboard/dist/index.html')) {
  console.log('building dashboard ...');
  const b = spawnSync('npx', ['vite', 'build', 'dashboard', '--logLevel', 'warn'], { stdio: 'inherit' });
  if (b.status !== 0) process.exit(b.status ?? 1);
}

const stop = () => {
  for (const c of children) c.kill('SIGTERM');
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);

start('src/fake-upstream/main.ts', ['config/fake-upstream.json', '9100']);
start('src/main.ts', ['config/sandbox.json']);
await waitUp('http://127.0.0.1:9100/_stats');
await waitUp(`${GATEWAY}/healthz`);
console.log(`\ndashboard: ${GATEWAY}/dashboard/#token=admin-sandbox-token\n`);
if (!process.argv.includes('--no-traffic')) {
  const n = await sendSampleTraffic(GATEWAY, 240);
  console.log(`sample traffic: ${n} requests sent. Ctrl+C to stop.`);
}
