// Summarizes a V8 .cpuprofile: share of busy (non-idle) time per function,
// inclusive and self.  node bench/profile-summary.mjs <file.cpuprofile> [top]
import { readFileSync } from 'node:fs';

const [file, topArg] = process.argv.slice(2);
const top = Number(topArg ?? 30);
const p = JSON.parse(readFileSync(file, 'utf8'));
const byId = new Map(p.nodes.map((n) => [n.id, n]));
const parent = new Map();
for (const n of p.nodes) for (const c of n.children ?? []) parent.set(c, n.id);
const selfById = new Map();
p.samples.forEach((id, i) => selfById.set(id, (selfById.get(id) ?? 0) + p.timeDeltas[i]));
const name = (n) => `${n.callFrame.functionName || '(anonymous)'} ${n.callFrame.url.split('/').slice(-2).join('/')}:${n.callFrame.lineNumber + 1}`;

const inclusive = new Map();
const self = new Map();
let busy = 0;
for (const [id, t] of selfById) {
  const node = byId.get(id);
  if (node.callFrame.functionName === '(idle)') continue;
  busy += t;
  self.set(name(node), (self.get(name(node)) ?? 0) + t);
  const seen = new Set();
  for (let cur = id; cur !== undefined; cur = parent.get(cur)) {
    const k = name(byId.get(cur));
    if (!seen.has(k)) inclusive.set(k, (inclusive.get(k) ?? 0) + t);
    seen.add(k);
  }
}
const rows = (m) => [...m].filter(([k]) => !k.startsWith('(root)')).sort((a, b) => b[1] - a[1]).slice(0, top)
  .map(([k, v]) => `${(100 * v / busy).toFixed(1).padStart(5)}%  ${k}`).join('\n');
console.log(`busy CPU time: ${(busy / 1e6).toFixed(2)} s\n\n# inclusive share of busy time\n${rows(inclusive)}\n\n# self share of busy time\n${rows(self)}`);
