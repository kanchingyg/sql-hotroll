# Engine-level SQ-HotRoll (experimental)

The rest of this repo serves v1 and v2 cohorts by choosing table names in the
application or Worker. This directory moves the cohort decision into the
database engine: each connection carries its own schema epoch, and the engine
itself refuses to change it unless the connection is quiescent.

## What is here

| Path | What it is |
|---|---|
| `sqlite/0001-hotroll-epoch.patch` | Patch against SQLite 3.54.1 (222 lines incl. a TCL test). Adds `PRAGMA hotroll_epoch` behind `-DSQLITE_ENABLE_HOTROLL`. |
| `sqlite/build.sh` | Downloads SQLite 3.54.1 (sha256-checked), applies the patch, builds `libsqlite3.so` into `sqlite/build/`. |
| `turso/0001-set-search-path-at-quiescence.patch` | The same gate for Turso Database (Rust): `Connection::set_search_path_at_quiescence`. Applies to turso main at 3d9114e69c14 (2026-12-05); tests 18/18, fmt and clippy clean. |
| `proposals/` | Ready-to-send texts for Cloudflare D1, Turso and the SQLite forum. Nothing has been sent. |
| `../harness/engine/` | bun:ffi binding, shared fixture, the skew experiment, a 4-process concurrency worker, overhead benches. |
| `../test/engine-epoch.test.ts` | 13 tests, run by `bun test` (skipped if the library is not built). |
| `../proofs/engine_epoch_gate.pml` | Spin model of the gate, plus a mutant without the gate that Spin must reject. |

## Semantics of `PRAGMA hotroll_epoch`

- `PRAGMA hotroll_epoch = N` sets this connection's epoch. While N > 0, a table
  name `X` in a top-level statement resolves to `X__vN` if that table exists,
  else to `X`. So an existing database needs no renames: v1 stays `orders`,
  v2 is added as `orders__v2`.
- Two connections at different epochs are served different schemas by the
  same database file at the same time.
- The change is allowed only at a quiescence boundary of that connection: no
  other statement running and no attached database holding a read or write
  transaction. A deferred `BEGIN` with no reads yet still counts as quiescent,
  which is the shape of a D1 batch. Otherwise `SQLITE_BUSY` and the epoch is
  unchanged.
- N must be 0 (off), 1 (baseline) or an epoch with at least one `*__vN` table.
- A successful change expires prepared statements, so they re-prepare against
  the new epoch on next step.
- Trigger programs and the schema parser are never remapped. Lens triggers
  name physical tables, so they keep v1 and v2 in sync for every cohort.

## Run it

```bash
./engine/sqlite/build.sh                 # ~1 min
bun test test/engine-epoch.test.ts       # 13 tests
bun run engine:skew                      # 30 seeds x 2 arms -> results/engine_epoch_skew.json
./proofs/check_engine_gate.sh            # Spin: gated model 0 errors, mutant 1 error
```

## Results (2026-12-05, this sandbox)

- SQLite 3.54.1 is still the latest release (checked 2026-12-05); a fresh build from the sha256-checked tarball applies the patch and passes `test/hotroll1.test` 14/14.
- Skew experiment, 25 tabs as 25 real connections, 1200 requests, 30 seeds:
  global in-place cutover 482/1200 schema errors in every run; engine epochs
  0/1200 in every run, 21 promotions correctly refused mid-transaction, 0
  divergent rows between v1 and v2.
- 4 OS processes with mixed-epoch concurrent traffic: 0 schema errors, 0
  divergence.
- SQLite's own TCL suite, 198 files / 80,656 cases on the patched build: 9
  failures, the same 9 as the unpatched build in this root sandbox (read-only
  file tests that cannot pass as root).
- Cost (C bench, prepare+step+finalize of a PK select, best of 5 x 200k):
  epoch 0 equal to unpatched (1309 ns vs 1309 ns); epoch 2 about +4%; epoch 1
  about +10% (miss then fallback). Prepared statements pay nothing at step time.
