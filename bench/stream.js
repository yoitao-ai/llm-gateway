// k6 load script: streaming chat completions through the gateway.
//
// Env: GATEWAY (base URL), VUS, DURATION, KEYS (number of API keys to spread
// VUs over), MODE ("complete" reads whole streams; "disconnect" sets a client
// timeout shorter than the stream so k6 drops the connection mid-stream).
//
// First-token latency: the gateway holds response headers until the first
// content event and writes them together with it, so k6's
// http_req_waiting (time to first response byte) is the client-observed
// time to first token.
import http from 'k6/http';
import { check, sleep } from 'k6';
import { Rate, Trend } from 'k6/metrics';

const BASE = __ENV.GATEWAY || 'http://127.0.0.1:8090';
const KEYS = Number(__ENV.KEYS || 1);
const MODE = __ENV.MODE || 'complete';
// Spread first connects over this many seconds. macOS ships with
// kern.ipc.somaxconn = 128, and 1000 simultaneous connects overflow the accept
// queue (measured: connection resets during the first 2 s, none after).
const STAGGER_S = Number(__ENV.STAGGER_S ?? 5);

export const options = {
  scenarios: {
    stream: { executor: 'constant-vus', vus: Number(__ENV.VUS || 10), duration: __ENV.DURATION || '60s', gracefulStop: '10s' },
  },
  summaryTrendStats: ['avg', 'min', 'med', 'p(90)', 'p(95)', 'p(99)', 'max', 'count'],
  // Errors are measured by the stream_ok rate; do not abort the run on them.
  noConnectionReuse: false,
};

const ttft = new Trend('ttft_ms', true);
const streamOk = new Rate('stream_ok');

// Disconnect mode uses a 10 s stream cut by the client at 5 s. Every cut
// costs a new TCP connection on both hops, and macOS keeps closed ports in
// TIME_WAIT for 30 s, so shorter streams exhaust the ephemeral port range at
// 500+ VUs (measured, see docs/load-report.md).
const body = JSON.stringify({
  model: MODE === 'disconnect' ? 'bench-long' : 'bench-model',
  stream: true,
  max_tokens: MODE === 'disconnect' ? 1000 : 64,
  messages: [
    { role: 'system', content: 'You are a load test.' },
    { role: 'user', content: 'Stream a short reply.' },
  ],
});

export default function () {
  if (__ITER === 0 && STAGGER_S > 0) sleep(((__VU - 1) % 1000) / 1000 * STAGGER_S);
  const key = `sk-bench-key-${(__VU - 1) % KEYS}`;
  const res = http.post(`${BASE}/v1/chat/completions`, body, {
    headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
    timeout: MODE === 'disconnect' ? '5s' : '30s',
  });
  if (MODE === 'disconnect') return; // every request is expected to be cut by the client
  const ok = res.status === 200 && typeof res.body === 'string' && res.body.endsWith('data: [DONE]\n\n');
  streamOk.add(ok);
  if (res.status === 200) ttft.add(res.timings.waiting);
  check(res, { 'stream completed': () => ok });
}
