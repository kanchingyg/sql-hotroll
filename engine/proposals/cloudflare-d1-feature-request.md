# D1 feature request: per-session schema epochs

Status: draft, not sent. Note: the owner will rewrite this in his own words before sending.
Channel: Cloudflare Community, D1 feature requests. Attach `engine/sqlite/0001-hotroll-epoch.patch`
and `results/engine_epoch_skew.json`. Repo: https://github.com/kanchingyg/sql-hotroll

## Problem

`wrangler d1 migrations apply` changes the schema for every request at once. Browser tabs,
mobile apps and Worker versions that are still running the old code keep sending SQL for
the old schema, and those requests fail until the client updates. Today the only safe
route is expand/contract over several deploys, with the application choosing table names
itself. The database has one schema for everyone and cannot help.

## Result

Workload: 25 client tabs as 25 real connections, 1200 requests, 30 seeds, one migration
during the run. The client schedule (who moves to v2 and when) is simulated; the errors
are real SQLite errors. A global in-place migration failed 482 of 1200 requests in every
run. With per-connection epochs enforced by the engine, 0 of 1200 failed, and no row
differed between v1 and v2. SQLite's own test suite (198 files, 80,656 cases) gives the
same 9 failures with and without the patch (root-only permission tests in our sandbox).

## Minimal API

A session carries an integer epoch N. A table name `X` resolves to `X__vN` if that table
exists, else to `X`. Either shape works:

    env.DB.withSession(bookmark, { schemaEpoch: 2 })     // or: PRAGMA hotroll_epoch = 2

The epoch can change only when the connection has no running statement and no open
read/write transaction (a deferred BEGIN that has not read yet is allowed, which is where
a D1 batch starts). Otherwise the change is refused. Triggers are not remapped, so plain
AFTER triggers keep `X` and `X__v2` in sync.

## Overhead

Per prepare+step+finalize of a primary-key select (C bench, best of 5 x 200k): epoch 0
1309 ns, same as unpatched; epoch 2 about +4%; epoch 1 about +10% (a failed lookup, then
fallback). Nothing extra at step time. Code size: about 130 lines of C behind a compile
flag.

## Proof of the rule

Spin model `proofs/engine_epoch_gate.pml` in the repo: 1.79M states, 0 errors. A mutant
without the gate is rejected (a transaction sees two epochs).

## What this does not do

- The client still asks for its epoch; the engine cannot know a browser has unsaved forms.
- No protection for the contract phase (dropping `X__vN` while sessions still use it).
- No registry of which epochs are live across processes or regions.
- Measured on stock SQLite 3.54.1, not on D1. I do not know how D1 resolves names inside.
- The client schedule in the experiment is simulated.

## Questions for the D1 team

- Would you take this as a name-resolution hook of your own instead of a patch?
- Session option, header, or allow-listed PRAGMA?
