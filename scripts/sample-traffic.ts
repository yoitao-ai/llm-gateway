// Mixed sample traffic against the sandbox config: both entrypoints, stream
// and non-stream, tool calls, and some client cancellations.
const KEYS = ['sk-sandbox-search', 'sk-sandbox-support', 'sk-sandbox-batch'];
const MODELS = ['sample-large', 'sample-claude', 'sample-small'];
const TOOLS = [{ type: 'function', function: { name: 'search_docs', parameters: { type: 'object', properties: { query: { type: 'string' } } } } }];

async function one(base: string, i: number): Promise<void> {
  const key = KEYS[i % KEYS.length]!;
  const model = MODELS[(i + Math.floor(i / 3)) % MODELS.length]!;
  const anthropic = i % 3 === 1;
  const stream = i % 4 !== 0;
  const cancel = stream && i % 11 === 5;
  const messages = [{ role: 'user', content: `sample question ${i}` }];
  const body = anthropic
    ? { model, max_tokens: 200, stream, messages }
    : { model, stream, messages, max_tokens: 200, ...(i % 5 === 2 ? { tools: TOOLS } : {}) };
  const ctl = new AbortController();
  try {
    const res = await fetch(`${base}${anthropic ? '/v1/messages' : '/v1/chat/completions'}`, {
      method: 'POST', signal: ctl.signal,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
      body: JSON.stringify(body),
    });
    if (cancel && res.body) {
      await res.body.getReader().read();
      ctl.abort();
      return;
    }
    await res.text();
  } catch {
    // aborted on purpose
  }
}

export async function sendSampleTraffic(base: string, total: number, concurrency = 6): Promise<number> {
  let next = 0;
  await Promise.all(Array.from({ length: concurrency }, async () => {
    while (next < total) await one(base, next++);
  }));
  return total;
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const n = await sendSampleTraffic(process.argv[2] ?? 'http://127.0.0.1:8080', Number(process.argv[3] ?? 120));
  console.log(`sent ${n} requests`);
}
