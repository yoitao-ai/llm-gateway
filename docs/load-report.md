# Load report

Streaming load tests of the gateway with k6, run on one laptop against the
scripted fake upstream in this repo. Each number below comes from a raw
result file under [docs/results/](results/); `node bench/report.ts` prints
these tables from those files.

## Summary

- 10, 100, 500 and 1000 concurrent streaming clients, 60 s per tier, with one
  API key and with 10 keys, each run twice: 0 failed streams in all 16 runs.
- Throughput follows concurrency: 11.7 to 12.0 req/s at 10 VUs, 1160.2 to
  1162.3 req/s at 1000 VUs. Each request is an 800 ms stream, so this is the
  rate the clients ask for, not a gateway ceiling.
- Time to first token at the client stayed within 4.0 ms of the upstream's
  scripted 200 ms at p50 in all 16 runs. p99 ranged from 209.4 ms to 282.3 ms.
- At 1000 VUs the single gateway process used 84.3 to 87.6% of one CPU core
  on average (peaks 95.8 to 97.9%), with 266.8 to 299.0 MB peak RSS. One core
  is the next limit for this workload.
- Client disconnects: at each tier, each stream the client cut was aborted
  upstream by the gateway, and 0 upstream streams were left open (11,999 of
  11,999 at 1000 VUs, counted by the fake upstream).
- One optimization: usage rows are written in batches instead of one SQLite
  transaction per row. Over three interleaved before/after pairs at 1000 VUs,
  mean gateway CPU went from 90.2% to 86.2% and mean p99 time to first token
  from 218.7 ms to 207.9 ms. In the CPU profile, the SQLite insert went from
  6.6% to 0.6% of busy time.

## Setup

| Item | Value |
|---|---|
| Load tool | k6 v2.4.0 (darwin/arm64) |
| Gateway runtime | Node.js v22.19.0, one process, no cluster |
| Machine | Apple M4 Max, 16 cores (12 performance, 4 efficiency), 48 GB RAM, macOS 27.2.1 |
| Placement | k6, the gateway and the fake upstream ran on the same machine as three separate processes, over loopback |
| Other load on the machine | Not idle. A container VM, an IDE and other desktop apps were running. The 1-minute load average at the start of each run is in its JSON file (`hostLoadAverage1m`, recorded from the second matrix pass on); recorded values range from 5.84 to 19.6 |
| Upstream | The scripted fake upstream from `src/fake-upstream`, not a real model. Profile `bench`: first chunk after 200 ms, then 30 chunks 20 ms apart, then usage and `[DONE]` (about 800 ms per stream). OpenAI-shaped |
| Gateway config | `config/bench.json`: one route, `maxAttempts` 2, rate limits and budgets set high enough not to trigger, usage in SQLite on local disk |
| Request | OpenAI entrypoint, `stream: true`, `max_tokens: 64`, a system and a user message (`bench/stream.js`) |

### Method

`bench/run.ts` runs one tier: it starts the fake upstream and the gateway as
child processes, sends 20 warm-up requests, resets the fake upstream's
counters, runs k6, and writes one JSON file with the k6 summary, process
samples, and both sides' counters. `bench/run-all.sh` runs the matrix.

- **Load shape.** k6 `constant-vus`; each VU sends a streaming request,
  reads the whole stream, and repeats with no think time. 60 s per tier.
  VUs start spread over the first 5 s (see "Connection storm at start" for
  why); those 5 s are inside the 60 s.
- **Keys.** Single key: all VUs use one key. 10 keys: VU n uses key n mod 10.
- **req/s** is k6's `http_reqs` rate over the run.
- **Time to first token (TTFT)** is k6's `http_req_waiting` for each
  successful request. The gateway holds response headers until the first
  content event and writes them in the same write as that event, so time to
  first response byte equals time to first token as the client sees it.
- **Errors** are requests that did not return 200 or whose body did not end
  with `data: [DONE]`.
- **CPU and memory** are read with `ps -o time=,rss=` once per second for the
  gateway and the fake upstream. CPU % is CPU seconds used per wall second,
  so 100% is one core.
- **Upstream streams open after** is the fake upstream's count of streams
  still open, read 2 s after k6 exits.
- **Repeat.** The full matrix ran twice (run 1, run 2), one after the other.

## Results

### Single key

| Run | req/s | TTFT p50 ms | p95 | p99 | errors | gateway CPU % avg / max | gateway RSS MB avg / max | fake upstream CPU % avg | upstream streams open after |
|---|---|---|---|---|---|---|---|---|---|
| 10 VUs, run 1 | 11.7 | 204.0 | 207.5 | 212.7 | 0.00% | 5.6 / 12.0 | 92.1 / 105.3 | 2.7 | 0 |
| 10 VUs, run 2 | 11.7 | 202.8 | 207.1 | 213.8 | 0.00% | 4.4 / 9.0 | 61.2 / 113.1 | 2.1 | 0 |
| 100 VUs, run 1 | 118.1 | 203.8 | 209.9 | 213.7 | 0.00% | 34.8 / 44.9 | 129.1 / 142.1 | 14.5 | 0 |
| 100 VUs, run 2 | 117.8 | 202.8 | 212.6 | 219.1 | 0.00% | 23.4 / 36.0 | 119.0 / 141.7 | 9.9 | 0 |
| 500 VUs, run 1 | 586.3 | 203.5 | 209.8 | 238.6 | 0.00% | 48.8 / 58.9 | 159.4 / 180.2 | 20.6 | 0 |
| 500 VUs, run 2 | 594.3 | 201.9 | 206.3 | 215.8 | 0.00% | 48.7 / 59.0 | 178.8 / 196.9 | 20.6 | 0 |
| 1000 VUs, run 1 | 1160.2 | 203.1 | 207.4 | 217.8 | 0.00% | 84.3 / 95.8 | 250.8 / 266.8 | 34.3 | 0 |
| 1000 VUs, run 2 | 1162.3 | 202.6 | 206.3 | 211.6 | 0.00% | 86.9 / 95.9 | 267.6 / 295.7 | 34.9 | 0 |

### 10 keys

| Run | req/s | TTFT p50 ms | p95 | p99 | errors | gateway CPU % avg / max | gateway RSS MB avg / max | fake upstream CPU % avg | upstream streams open after |
|---|---|---|---|---|---|---|---|---|---|
| 10 VUs, run 1 | 11.8 | 202.7 | 205.8 | 209.4 | 0.00% | 2.0 / 7.0 | 119.5 / 131.8 | 1.0 | 0 |
| 10 VUs, run 2 | 12.0 | 202.4 | 207.4 | 210.0 | 0.00% | 4.1 / 7.0 | 121.6 / 134.1 | 2.0 | 0 |
| 100 VUs, run 1 | 118.5 | 202.6 | 206.8 | 210.1 | 0.00% | 20.7 / 36.9 | 141.5 / 145.2 | 8.6 | 0 |
| 100 VUs, run 2 | 118.6 | 202.3 | 208.2 | 213.6 | 0.00% | 24.5 / 40.0 | 142.2 / 145.6 | 10.4 | 0 |
| 500 VUs, run 1 | 588.9 | 203.1 | 208.7 | 282.3 | 0.00% | 50.6 / 56.9 | 177.4 / 197.6 | 21.4 | 0 |
| 500 VUs, run 2 | 584.8 | 203.2 | 207.1 | 213.2 | 0.00% | 45.5 / 55.9 | 174.0 / 190.0 | 18.6 | 0 |
| 1000 VUs, run 1 | 1161.9 | 203.1 | 210.0 | 231.9 | 0.00% | 84.8 / 97.9 | 270.9 / 299.0 | 34.0 | 0 |
| 1000 VUs, run 2 | 1161.2 | 203.0 | 206.7 | 210.5 | 0.00% | 87.6 / 96.0 | 256.1 / 269.5 | 35.2 | 0 |

### Run-to-run difference (run 2 minus run 1)

| Tier | req/s | TTFT p50 ms | p95 | p99 | gateway CPU % avg |
|---|---|---|---|---|---|
| 10 VUs, 1 key | +0.0 | -1.3 | -0.4 | +1.0 | -1.2 |
| 100 VUs, 1 key | -0.3 | -0.9 | +2.7 | +5.4 | -11.4 |
| 500 VUs, 1 key | +8.0 | -1.5 | -3.4 | -22.7 | -0.1 |
| 1000 VUs, 1 key | +2.1 | -0.5 | -1.1 | -6.2 | +2.6 |
| 10 VUs, 10 keys | +0.2 | -0.3 | +1.6 | +0.6 | +2.1 |
| 100 VUs, 10 keys | +0.1 | -0.3 | +1.4 | +3.5 | +3.8 |
| 500 VUs, 10 keys | -4.1 | +0.1 | -1.5 | -69.1 | -5.1 |
| 1000 VUs, 10 keys | -0.7 | -0.1 | -3.3 | -21.4 | +2.8 |

Throughput and p50 repeat within 8 req/s and 1.5 ms. The tail moves more:
p99 differed by up to 69.1 ms between the two runs of a tier (500 VUs, 10
keys: 282.3 ms then 213.2 ms). Gateway CPU at 100 VUs with one key was 16.7%
before the optimization and 34.8% and 23.4% in the two runs after it, while
the 500 VU runs stayed between 45.5% and 50.6%. We did not pin the process to a core type or fix clock speed, and
the machine had other load (the 100 VU run 2 started at load average 19.6),
so treat CPU % at low tiers as a range rather than a point.

Single key and 10 keys perform the same within run-to-run noise. Per-key work
in the gateway is a map lookup, a token bucket update and a budget update.

## Bottleneck

The gateway is one Node.js process with one event loop. At 1000 VUs it moves
about 1160 streams per second, each with 33 SSE events in and out (role
chunk, 30 text chunks, finish, done), which used 84 to 92% of one core on
average across the 1000-VU runs.

A CPU profile of a 25 s run at 1000 VUs before the optimization
([profiles/before-vus1000.txt](results/profiles/before-vus1000.txt))
splits busy time like this (inclusive shares overlap):

| Share of busy CPU | What |
|---|---|
| 24.7% | writing SSE chunks to client sockets (`writev`, one syscall per event) |
| 16.8% | the upstream async generator, including SSE parsing and decoding (6.0% in decoding OpenAI chunks) |
| 13.4% | reading upstream sockets into streams |
| 5.4% | re-encoding events for the client (`JSON.stringify` and SSE framing) |
| 6.6% | `INSERT` of one usage row per request, in its own SQLite transaction |

Most of this is the cost of handling each SSE event twice, once per socket.
The SQLite insert was the largest single item that gateway code owned and
that did not need to be on the request path, so it was the one to change.
The 1000-VU tier does not show a throughput ceiling, because each VU waits
for its 800 ms stream; past about one core of work, first-token latency
would grow as events queue behind each other. Tiers above 1000 VUs were not
run.

## Optimization: batched usage writes

Before: `record()` ran one `INSERT` per upstream attempt, each in its own
implicit transaction, synchronously on the event loop.
After: rows are buffered and written in one transaction once per 100 ms, or
sooner when 1000 rows are waiting; reads flush first. The trade-off is that a
crash can lose up to 100 ms of usage rows; budgets are held in memory and are
not affected. `GATEWAY_USAGE_FLUSH_MS=0` restores the old behavior, which is
how the "before" runs were made (same build, one setting changed).

Because the machine had other load, the comparison that counts is three
before/after pairs at 1000 VUs run back to back, alternating.

| Run | req/s | TTFT p50 ms | p95 | p99 | errors | gateway CPU % avg / max | gateway RSS MB avg / max | fake upstream CPU % avg | upstream streams open after |
|---|---|---|---|---|---|---|---|---|---|
| pair 1, before | 1159.3 | 203.6 | 208.3 | 219.9 | 0.00% | 89.7 / 103.7 | 258.0 / 274.5 | 34.9 | 0 |
| pair 1, after | 1161.7 | 202.9 | 206.1 | 208.4 | 0.00% | 85.9 / 94.0 | 281.3 / 298.8 | 34.6 | 0 |
| pair 2, before | 1161.4 | 203.5 | 213.0 | 225.3 | 0.00% | 91.6 / 102.9 | 254.4 / 270.7 | 36.4 | 0 |
| pair 2, after | 1164.6 | 202.6 | 205.6 | 207.7 | 0.00% | 86.3 / 97.9 | 279.9 / 299.3 | 35.1 | 0 |
| pair 3, before | 1164.9 | 203.0 | 206.8 | 210.9 | 0.00% | 89.2 / 98.0 | 294.5 / 308.2 | 34.6 | 0 |
| pair 3, after | 1164.9 | 202.5 | 205.4 | 207.6 | 0.00% | 86.4 / 92.9 | 274.2 / 298.4 | 35.1 | 0 |

| Mean of 3 | req/s | TTFT p50 ms | p95 | p99 | gateway CPU % avg | gateway RSS MB max |
|---|---|---|---|---|---|---|
| before | 1161.9 | 203.4 | 209.4 | 218.7 | 90.2 | 284.5 |
| after | 1163.7 | 202.7 | 205.7 | 207.9 | 86.2 | 298.8 |

All three pairs move in the same direction for CPU (3.8, 5.3 and 2.8 points
lower) and p99 (11.5, 17.6 and 3.3 ms lower). Throughput does not change
because the clients set it. Peak RSS was higher after in the mean (298.8 MB
vs 284.5 MB) but lower in pair 3; we did not isolate it. The buffered rows
themselves are at most 1000 small objects.

CPU profiles of 25 s runs at 1000 VUs, before and after
([before](results/profiles/before-vus1000.txt),
[after](results/profiles/after-vus1000.txt)): busy CPU time 19.70 s vs
17.95 s (1071.4 vs 1082.7 req/s), and the SQLite share of busy time 6.6% vs
0.6%. Profiling slows the process, so these runs are only for the shares.

The first full pass also has one "before" run per tier, made shortly before
the first "after" pass:

| Run | req/s | TTFT p50 ms | p95 | p99 | errors | gateway CPU % avg / max | gateway RSS MB avg / max | fake upstream CPU % avg | upstream streams open after |
|---|---|---|---|---|---|---|---|---|---|
| 10 VUs, before | 11.7 | 202.5 | 208.8 | 212.3 | 0.00% | 2.9 / 8.0 | 85.1 / 99.8 | 1.4 | 0 |
| 10 VUs, after run 1 | 11.7 | 204.0 | 207.5 | 212.7 | 0.00% | 5.6 / 12.0 | 92.1 / 105.3 | 2.7 | 0 |
| 10 VUs, after run 2 | 11.7 | 202.8 | 207.1 | 213.8 | 0.00% | 4.4 / 9.0 | 61.2 / 113.1 | 2.1 | 0 |
| 100 VUs, before | 116.9 | 202.5 | 208.8 | 213.3 | 0.00% | 16.7 / 27.9 | 112.1 / 116.3 | 6.8 | 0 |
| 100 VUs, after run 1 | 118.1 | 203.8 | 209.9 | 213.7 | 0.00% | 34.8 / 44.9 | 129.1 / 142.1 | 14.5 | 0 |
| 100 VUs, after run 2 | 117.8 | 202.8 | 212.6 | 219.1 | 0.00% | 23.4 / 36.0 | 119.0 / 141.7 | 9.9 | 0 |
| 500 VUs, before | 586.5 | 203.2 | 207.8 | 210.7 | 0.00% | 48.4 / 59.9 | 158.4 / 180.0 | 19.3 | 0 |
| 500 VUs, after run 1 | 586.3 | 203.5 | 209.8 | 238.6 | 0.00% | 48.8 / 58.9 | 159.4 / 180.2 | 20.6 | 0 |
| 500 VUs, after run 2 | 594.3 | 201.9 | 206.3 | 215.8 | 0.00% | 48.7 / 59.0 | 178.8 / 196.9 | 20.6 | 0 |
| 1000 VUs, before | 1161.1 | 203.4 | 209.5 | 220.1 | 0.00% | 89.9 / 101.8 | 256.5 / 275.5 | 35.1 | 0 |
| 1000 VUs, after run 1 | 1160.2 | 203.1 | 207.4 | 217.8 | 0.00% | 84.3 / 95.8 | 250.8 / 266.8 | 34.3 | 0 |
| 1000 VUs, after run 2 | 1162.3 | 202.6 | 206.3 | 211.6 | 0.00% | 86.9 / 95.9 | 267.6 / 295.7 | 34.9 | 0 |

These single runs differ by less than the run-to-run noise at 10 to 500 VUs,
which is why the interleaved pairs above are the evidence for 1000 VUs.

## Client disconnects

In `MODE=disconnect`, k6 sends the same streaming request to a longer
upstream profile (10 s stream, `bench-long`) with a 5 s client timeout, so
each request is cut mid-stream after it has received content. The fake
upstream counts streams it started, streams whose peer (the gateway) closed
before the end, and streams it completed.

| Tier | k6 requests (cut or failed) | upstream streams started | aborted by gateway | ran to completion | gateway rows: cancelled / error | upstream streams open after |
|---|---|---|---|---|---|---|
| 10 VUs | 120 | 120 | 120 | 0 | 120 / 0 | 0 |
| 100 VUs | 1200 | 1200 | 1200 | 0 | 1200 / 0 | 0 |
| 500 VUs | 6000 | 6000 | 6000 | 0 | 6000 / 0 | 0 |
| 1000 VUs | 11999 | 11999 | 11999 | 0 | 11999 / 0 | 0 |

At each tier, each cut client stream was aborted upstream, and no upstream
stream was left open. The gateway wrote one `cancelled` usage row per cut
stream, with estimated usage (the upstream had not reported usage yet).

After these runs, the token accounting for interrupted Anthropic-shaped
streams was corrected (their output count is now estimated from streamed
text instead of taken from `message_start`). That code runs once per
interrupted attempt, after the stream ends, and the load test uses an
OpenAI-shaped upstream, so it does not change the runs above.

### First attempt with short streams

The first disconnect runs cut 800 ms streams at 400 ms. Each cut closes two
TCP connections (client to gateway, gateway to upstream), and macOS holds
closed ports in TIME_WAIT for 30 s, so at 500 and 1000 VUs the machine ran
out of ephemeral ports (k6 logged `connect: can't assign requested
address`).

| Tier | k6 requests (cut or failed) | upstream streams started | aborted by gateway | ran to completion | gateway rows: cancelled / error | upstream streams open after |
|---|---|---|---|---|---|---|
| 10 VUs | 1500 | 1500 | 1500 | 0 | 1500 / 0 | 0 |
| 100 VUs | 14958 | 14958 | 14958 | 0 | 14958 / 0 | 0 |
| 500 VUs | 94354 | 17428 | 16037 | 1391 | 17220 / 952 | 0 |
| 1000 VUs | 199202 | 21266 | 19779 | 1487 | 24592 / 1324 | 0 |

At 10 and 100 VUs the result matches the later runs. At 500 and 1000 VUs,
1391 and 1487 upstream streams ran to completion, and the gateway recorded
952 and 1324 failed attempts. A 20 s repeat at 1000 VUs kept the gateway's
usage rows ([breakdown](results/probes/disconnect-short-vus1000-20s-usage-breakdown.txt)):
it shows 404 attempts that failed after sending content with an average
duration of 11.8 s, and 488 first-token timeouts at 5 s, which means the gateway did not see those clients go away while
the host was out of ports. We did not find the mechanism.

While looking into it we moved the gateway's client-close listener so it is
attached before the request body is read, and the gateway now skips the
upstream call if the client is already gone. To check whether that change
explains the result, the 10 s / 5 s disconnect test was run at 1000 VUs for
30 s with the old and the new code: both cut 6000 streams, and both had 6000
aborted upstream, 0 completed, 0 errors
([old](results/probes/disconnect-long-vus1000-before-listener-change.json),
[new](results/probes/disconnect-long-vus1000-after-listener-change.json)).
So the data does not show that the change fixed anything; it is kept as a
defensive ordering. The short-stream anomaly remains unexplained and was
only seen while the host was out of ephemeral ports.

## Connection storm at start

Without the 5 s stagger, 1000 VUs open 1000 connections at once. macOS ships
with `kern.ipc.somaxconn = 128`, and the gateway's accept queue overflowed:
a 20 s run at 1000 VUs without stagger had 16,936 failed requests out of
41,626 ([probe](results/probes/probe-nostagger-vus1000-20s.json)). Logging
each result per second showed that all 9858 failures (connection resets and
broken pipes) happened in the first second, followed by 0 failures
([per second](results/probes/probe-nostagger-per-second.txt)). Failed
requests return in a few milliseconds and the VU retries at once, which is
why the failure count is large. Raising `somaxconn` needs root, so the runs
above spread VU start over 5 s instead. A gateway behind a load balancer or
with a larger accept queue would not see this; a gateway that restarts under
full load on a stock macOS host would.

## Known limitations

- No real upstream. Latency, chunk sizes and token counts are scripted.
  Real providers vary first-token time by model and load, and send
  different chunk sizes.
- All three processes shared one machine and its CPU, with other load
  running. There is no separate load-generator host.
- No long-duration test. The longest run is 60 s of load; memory growth,
  SQLite file growth and connection churn over hours were not measured.
- Only the OpenAI entrypoint with an OpenAI-shaped upstream was load tested.
  Anthropic-shaped paths and cross-protocol conversion are covered by tests,
  not by load.
- One request shape: about 100 bytes of prompt and 30 short chunks. Large
  prompts, long outputs and tool calls were not load tested.
- Fallback, rate limiting and budget rejections were not exercised under
  load (limits were set high, the upstream did not fail).
- Plain HTTP on loopback; no TLS.
- Time to first token is measured as time to first response byte (see
  Method), not by parsing the stream in k6.
- CPU and RSS are sampled once per second with `ps`.
- Tiers above 1000 VUs were not run.

## Reproducing

```sh
brew install k6          # or see k6 docs for other platforms
npm install
bench/run-all.sh before  # baseline, usage rows written one by one
bench/run-all.sh all     # matrix (two passes) and disconnect runs
bench/run-all.sh ab      # interleaved before/after pairs at 1000 VUs
node bench/report.ts     # tables
```

Single run: `node bench/run.ts --vus 500 --keys 10 --duration 60s --label my-run --out /tmp/results`.
CPU profile: add `"--gateway-args=--cpu-prof --cpu-prof-dir=/tmp/prof"` and
summarize with `node bench/profile-summary.mjs /tmp/prof/<file>.cpuprofile`.
