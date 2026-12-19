# llm-gateway

An HTTP gateway in front of LLM providers. Clients speak either the OpenAI
Chat Completions shape or the Anthropic Messages shape; upstreams can speak
either one too. The gateway routes by model name, falls back between
upstreams before the first token, streams SSE through without buffering,
enforces per-key rate limits and monthly budgets, and writes one usage record
per upstream attempt. A small React dashboard reads those records.

Everything runs against a scripted fake upstream bundled in this repo. No
real model API is called by the tests, the sandbox, or the load tests.

## Quick start

Node 22.18 or newer (TypeScript runs directly through Node's type stripping).

```sh
npm install && npm run dev
```

This starts the fake upstream on :9100, the gateway on :8080 with
`config/sandbox.json`, builds and serves the dashboard, and sends about 120
sample requests. Open the URL it prints:
`http://127.0.0.1:8080/dashboard/#token=admin-sandbox-token`.

Try a request:

```sh
curl -N http://127.0.0.1:8080/v1/chat/completions \
  -H 'authorization: Bearer sk-sandbox-search' -H 'content-type: application/json' \
  -d '{"model":"sample-large","stream":true,"messages":[{"role":"user","content":"hi"}]}'

curl -N http://127.0.0.1:8080/v1/messages \
  -H 'x-api-key: sk-sandbox-support' -H 'content-type: application/json' \
  -d '{"model":"sample-claude","max_tokens":100,"stream":true,"messages":[{"role":"user","content":"hi"}]}'
```

Other commands:

| Command | What it does |
|---|---|
| `npm test` | All tests (`node:test`) |
| `npm run typecheck` | `tsc` for the gateway and the dashboard |
| `npm run build` | Compile the gateway to `dist/` and build the dashboard |
| `npm start [config.json]` | Gateway only |
| `npm run fake-upstream [profiles.json] [port]` | Fake upstream only |
| `npm run bench` | Full k6 matrix (about 30 minutes), see [docs/load-report.md](docs/load-report.md) |

## Architecture

```mermaid
flowchart LR
  subgraph Clients
    OA[OpenAI-shaped client<br>/v1/chat/completions]
    AN[Anthropic-shaped client<br>/v1/messages]
  end
  subgraph Gateway[Gateway process]
    IN[Inbound format<br>parse + 400 on unsupported fields]
    AUTH[Key auth<br>rate limit + budget reservation]
    RT[Router<br>model rules, priority, weight]
    RL[Relay<br>attempt loop, fallback before first token,<br>first-token timeout, cancellation]
    OUT[Upstream adapter<br>OpenAI or Anthropic request + SSE decode]
    ENC[Stream encoder<br>canonical events to client SSE or JSON]
    US[(UsageStore<br>SQLite via node:sqlite)]
    ADM[Admin API + dashboard]
  end
  subgraph Upstreams
    U1[OpenAI-shaped upstream]
    U2[Anthropic-shaped upstream]
  end
  OA --> IN
  AN --> IN
  IN --> AUTH --> RT --> RL
  RL --> OUT --> U1
  OUT --> U2
  RL --> ENC --> Clients
  RL -- one row per attempt --> US
  US --> ADM
```

The core idea is one canonical model in `src/protocols/types.ts`: a
`ChatRequest` and a stream of `StreamEvent`s (`text`, `tool_call_start`,
`tool_call_delta`, `usage`, `finish`). Each client format parses into it and
encodes out of it; each upstream adapter builds a request from it and decodes
its SSE into it. Any entrypoint works with any upstream protocol, and adding a
third protocol means one inbound and one outbound file.

The gateway always asks upstreams for a stream. Non-streaming clients get the
same events folded into one JSON body, so fallback, timeouts, cancellation and
accounting have one code path.

```
src/
  protocols/        canonical types, SSE parser, OpenAI and Anthropic adapters
  gateway/          config, router, limits, relay, HTTP transport, server, admin
  usage/            UsageStore interface, SQLite store, cost math, summaries
  fake-upstream/    scripted upstream used by tests, sandbox and load tests
dashboard/          React + Vite + Tailwind usage dashboard
bench/              k6 script and run harness
docs/               load report, raw results, screenshots
```

### Dependencies

The gateway has no runtime dependencies. HTTP is `node:http`, SQLite is
`node:sqlite` (built into Node 22, no native addon to compile), tests are
`node:test`. A streaming proxy needs fine control over socket writes,
backpressure and aborts, and the built-in module exposes those directly.
React, Vite and Tailwind are dev dependencies used to build the dashboard into
static files that the gateway serves.

## Configuration

`config/sandbox.json` is a complete example.

```jsonc
{
  "upstreams": [
    { "name": "openai-east", "protocol": "openai", "baseUrl": "http://127.0.0.1:9100/openai-east/v1",
      "firstTokenTimeoutMs": 1500, "apiKeyEnv": "OPTIONAL_ENV_VAR_NAME" }
  ],
  "routes": [
    { "match": "sample-large", "targets": [
      { "upstream": "openai-east", "model": "sample-large", "priority": 0, "weight": 3 },
      { "upstream": "openai-west", "model": "sample-large", "priority": 0, "weight": 1 },
      { "upstream": "anthropic-main", "model": "sample-claude", "priority": 1 }
    ] }
  ],
  "prices": { "sample-large": { "input": 2.5, "output": 10 } },
  "keys": [{ "id": "team-search", "key": "sk-sandbox-search", "requestsPerMinute": 600, "monthlyBudgetUsd": 50 }]
}
```

- **Routes.** The first route whose `match` (exact or `*` glob) fits the
  requested model wins. Its targets are ordered by `priority` (lower first);
  targets with the same priority are ordered by a weighted random draw, so
  `weight: 3` vs `weight: 1` sends about 75% of first attempts to the first.
  The remaining order is the fallback order. `maxAttempts` caps the total.
- **Prices** are USD per million tokens, keyed by the model name sent
  upstream. Config loading fails if a target names a model without a price.
- **Keys** are client API keys, accepted as `Authorization: Bearer` or
  `x-api-key` on both entrypoints. Values in the sandbox config are sample data.

## Behavior

### Streaming and cancellation

Upstream SSE is parsed incrementally and each event is re-encoded and written
as soon as it is decoded. Writes respect backpressure: if the client socket is
full, the relay waits for `drain` before reading more from upstream. When the
client disconnects, the relay aborts the upstream request (its socket is
destroyed) and records the attempt as `cancelled`.

Response headers are held until the first content event, then written with
it. That is what makes fallback possible, and it also means time to first
response byte equals time to first token for the client.

### Fallback

Before the first content event is sent, the relay moves to the next candidate
on: upstream 5xx, upstream 429, connection failure, no content within
`firstTokenTimeoutMs`, an in-stream error event, or the stream ending without
its end marker. Other 4xx statuses are returned to the client unchanged and do
not fall back. After content has been sent, the request is committed to that
upstream: a later failure ends the client stream with an error event (OpenAI
shape: a `data: {"error": ...}` chunk with no `[DONE]`; Anthropic shape: an
`error` event with no `message_stop`), and nothing is retried.

Response headers say what happened:

| Header | Meaning |
|---|---|
| `x-gateway-upstream` | upstream that served the response |
| `x-gateway-upstream-model` | model name sent to it |
| `x-gateway-attempt` | 1 for the first candidate, 2 for the first fallback, and so on |
| `x-gateway-fallback` | `true` when an earlier attempt failed |
| `x-request-id` | id shared by all usage rows of this request |

If every candidate fails, the client gets 502 with each failure listed.

### Rate limits and budgets

Each key has a token bucket (`requestsPerMinute`) and a monthly budget in USD
(calendar month, UTC). Before a request starts, the gateway reserves a
conservative upper bound of its cost: prompt size in UTF-8 bytes as input
tokens (byte-level BPE tokenizers produce at most one token per byte), plus
`max_tokens` as output tokens, priced at the most expensive candidate on the
route. If spent plus reserved plus this reservation exceeds the budget, the
request gets 429 `budget_exceeded`. When the request ends, the reservation is
released and the measured cost of all its attempts is added to the month's
spend. Spend is reloaded from the usage store at startup.

Limits are held in process memory. Running several gateway processes behind a
load balancer would need a shared store (for example Redis) for buckets and
reservations; that is not built.

### Usage records

One row per upstream attempt, including failed, fallen-back and cancelled
attempts:

| Column | Notes |
|---|---|
| `ts`, `request_id`, `key_id`, `entrypoint` | `entrypoint` is `openai` or `anthropic` |
| `model`, `upstream`, `upstream_model` | requested model, upstream name, model sent upstream |
| `attempt`, `fallback` | 0-based attempt index; `fallback = attempt > 0` |
| `outcome`, `status`, `error` | `ok`, `error` or `cancelled`; upstream HTTP status; error text |
| `input_tokens`, `output_tokens`, `usage_estimated` | upstream-reported usage when available |
| `cost_usd` | from the price table |
| `ttft_ms`, `duration_ms` | attempt start to first content event, and to the end |

When an upstream accepted a request but never reported usage (the client
cancelled, or the stream broke), tokens are estimated at 4 characters per
token from the prompt and the text already streamed, and `usage_estimated` is
1, so reports can include or exclude them.

### Swapping SQLite for PostgreSQL

The gateway depends only on the `UsageStore` interface in
`src/usage/store.ts`:

```ts
interface UsageStore {
  record(r: UsageRecord): void;                           // must not throw into the request path
  monthSpend(month: string): Promise<Map<string, number>>; // seeds budgets at startup
  list(sinceMs: number): Promise<UsageRecord[]>;           // dashboard
  close(): Promise<void>;
}
```

A PostgreSQL store would create the same table (`ts BIGINT`, `cost_usd
NUMERIC(18,8)`, the rest as in `src/usage/sqlite.ts`), buffer `record()` calls
and flush them with a multi-row `INSERT` or `COPY` from a timer, answer
`monthSpend` with `SUM(cost_usd) GROUP BY key_id`, and pass the instance to
`createGateway({ store })` in `src/main.ts`. With PostgreSQL the dashboard
percentiles can move into SQL with `percentile_cont`. No other file changes.

## Cost

Every attempt row carries tokens and cost, so the records can answer:

- What did each key spend this month, and how close is it to its budget?
- Which model and upstream does each key's spend go to?
- How much spend comes from fallback attempts, and from cancelled requests?
- How much of the recorded cost is estimated rather than upstream-reported?
- What is the input to output token ratio per key or model?

The gateway does not cache responses or route to cheaper models, so it does
not claim any saving.

## Not supported

Requests using these get HTTP 400 with a message naming the field:

- Images, audio and file inputs (`image_url` parts, Anthropic `image` and `document` blocks)
- `n` other than 1
- `response_format` / structured outputs, `logprobs`, `top_logprobs`, `seed`,
  `presence_penalty`, `frequency_penalty`, `logit_bias`, `audio`, `modalities`,
  `prediction`, `reasoning_effort`, `service_tier`, `store`
- Legacy `functions` / `function_call` and the `function` message role
- Anthropic `thinking`, `top_k`, server tools (`web_search` and similar), and
  `tool_choice` types other than `auto`, `any`, `tool`, `none`
- Any other top-level field not in the allow lists in
  `src/protocols/openai/inbound.ts` and `src/protocols/anthropic/inbound.ts`

Also out of scope: embeddings and other endpoints, response caching, routing
to cheaper models, multiple gateway processes sharing limits, and upstream
credential rotation.

Behavior worth knowing:

- OpenAI `system` and `developer` messages are collected into one system
  prompt, wherever they appear in the list.
- `temperature` and `top_p` are passed through without range checks.
- When an OpenAI-shaped upstream streams parallel tool calls with interleaved
  argument deltas, an Anthropic-shaped client receives each delta under its
  own block index, but blocks are opened in start order.

## Tests

TEST_SECTION_PLACEHOLDER

## Load test

LOAD_SECTION_PLACEHOLDER
