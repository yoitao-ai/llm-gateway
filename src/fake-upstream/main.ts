// CLI: node src/fake-upstream/main.ts [profiles.json] [port]
import { readFileSync } from 'node:fs';
import { DEFAULT_PROFILE, createFakeUpstream, type Profile } from './server.ts';

const [file, portArg] = process.argv.slice(2);
const profiles: Record<string, Profile> = file ? JSON.parse(readFileSync(file, 'utf8')) : { default: DEFAULT_PROFILE };
const fake = createFakeUpstream(profiles);
const port = await fake.listen(Number(portArg ?? process.env.FAKE_PORT ?? 9100), process.env.FAKE_HOST ?? '127.0.0.1');
console.log(`fake upstream listening on :${port} with profiles: ${Object.keys(profiles).join(', ')}`);
for (const sig of ['SIGINT', 'SIGTERM'] as const) process.on(sig, () => void fake.close().then(() => process.exit(0)));
