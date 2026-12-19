#!/usr/bin/env bash
# Full matrix used for docs/load-report.md. About 30 minutes.
#   bench/run-all.sh [phase]   phase = before | after | disconnect | all (default)
set -euo pipefail
cd "$(dirname "$0")/.."
ulimit -n 65536 || true
run() { node --disable-warning=ExperimentalWarning bench/run.ts "$@" | tail -1; sleep 3; }
phase="${1:-all}"

if [[ $phase == before ]]; then
  # Baseline: usage rows written one by one on the request path.
  for v in 10 100 500 1000; do
    GATEWAY_USAGE_FLUSH_MS=0 run --vus "$v" --keys 1 --duration 60s --label "before-vus$v-1key"
  done
fi
if [[ $phase == after || $phase == all ]]; then
  for r in 1 2; do
    for k in 1 10; do
      for v in 10 100 500 1000; do
        run --vus "$v" --keys "$k" --duration 60s --label "vus$v-${k}key-run$r"
      done
    done
  done
fi
if [[ $phase == disconnect || $phase == all ]]; then
  for v in 10 100 500 1000; do
    run --vus "$v" --keys 1 --duration 60s --mode disconnect --label "disconnect-vus$v"
  done
fi
if [[ $phase == ab ]]; then
  # Interleaved before/after pairs at 1000 VUs, so background load on a shared
  # machine hits both variants alike.
  for i in 1 2 3; do
    GATEWAY_USAGE_FLUSH_MS=0 run --vus 1000 --keys 1 --duration 60s --label "ab$i-before-vus1000"
    run --vus 1000 --keys 1 --duration 60s --label "ab$i-after-vus1000"
  done
fi
