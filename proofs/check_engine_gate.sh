#!/usr/bin/env bash
# Model-check the engine quiescence gate, then check that removing the gate is caught.
set -euo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
cp "$HERE/engine_epoch_gate.pml" "$T/"; cd "$T"
spin -a engine_epoch_gate.pml && gcc -O2 -w -o pan pan.c
./pan -m200000 > gate.txt
spin -DNOGATE -a engine_epoch_gate.pml && gcc -O2 -w -o pan_nogate pan.c
./pan_nogate -m200000 > nogate.txt || true
{
  echo "== gated engine (expected: errors: 0) =="; grep -E "errors|states, stored|transitions" gate.txt
  echo "== mutant without gate (expected: errors: 1, assertion (A)) =="; grep -E "assertion violated|errors" nogate.txt
} | tee "$HERE/engine_epoch_gate_spin_report.txt"
grep -q "errors: 0" gate.txt && grep -q "errors: 1" nogate.txt
