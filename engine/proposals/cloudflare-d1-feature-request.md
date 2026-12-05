# D1 feature request: per-session schema epochs (cohort migrations at the database)

Status: draft, not sent. Intended channel: Cloudflare Community "Feature Requests" for D1,
and the `cloudflare/workerd` or `cloudflare/workers-sdk` discussion boards if the D1 team
prefers. Attach `engine/sqlite/0001-hotroll-epoch.patch` and `results/engine_epoch_skew.json`.

## The problem in one paragraph

`wrangler d1 migrations apply` changes the schema for every request at once. A Worker
deploy, a browser tab that loaded the previous bundle an hour ago, and a mobile app that
has not updated all keep sending SQL written for the old schema. Today the only safe
pattern is expand/contract over several deploys, and the application has to pick table
names itself. The database cannot help, because it has one schema for everyone.

## The ask

Allow a D1 session to carry a schema epoch, resolved inside SQLite:

```js
const db = env.DB.withSession(bookmark, { schemaEpoch: 2 });   // or a PRAGMA in the batch
await db.prepare("SELECT first_name FROM orders WHERE id = ?").bind(id).first();
```

With epoch N, `orders` resolves to `orders__vN` when that table exists and to `orders`
otherwise. Two sessions at different epochs are served different schemas by the same
database, at the same time. Lens triggers (plain `AFTER` triggers that D1 already runs)
keep the physical tables in sync, so both cohorts read and write the same rows.

## Why it is small for D1

1. D1 already scopes PRAGMAs to the current transaction ("D1 PRAGMA statements only apply
   to the current transaction", D1 SQL statements docs). A per-request epoch is the same
   lifecycle: set at the start of the batch, gone at the end.
2. The engine change is about 130 lines of C in three places (`sqlite3LocateTable`, one
   pragma, one connection field) behind a compile flag. Epoch 0 is the current behavior
   and costs nothing measurable (1309 ns vs 1309 ns per prepare in our C bench).
3. The engine enforces the safety rule, not the app: the epoch can change only when the
   connection holds no snapshot and runs no statement. A deferred `BEGIN` with no reads
   still qualifies, which is exactly where a D1 batch starts.
4. D1's Sessions API already returns a per-session token (`x-d1-bookmark`). The epoch can
   ride next to it, so a client keeps its epoch across Workers and regions.

## Evidence

- Patch against SQLite 3.54.1 plus a TCL test in SQLite's own format.
- SQLite TCL suite: 198 files, 80,656 cases; same 9 failures as an unpatched build in the
  same environment (root-only file-permission tests).
- Paper Table 2 workload rerun at the engine level (25 SPA tabs as 25 connections, 1200
  requests, 30 seeds): global in-place migration 482/1200 failed requests per run; epoch
  sessions 0/1200, with 0 rows diverging between v1 and v2.
- Spin model: the gate holds over 1.79M states; removing the gate lets a transaction see
  two schemas, and Spin finds it.

## What D1 users get (price, compute, reliability)

- Reliability: no 5xx window after a migration for clients that have not reloaded.
- Price: one row read per query for either cohort (no join across versions), and v2
  writes double only during the migration window, then drop back after contract.
- Compute: no shadow-copy rebuild for additive changes; no app-side SQL rewriting.

## Open questions for the D1 team

- Is a compile-flagged SQLite patch acceptable, or would you prefer the same behavior via
  your own name-resolution hook?
- Should the epoch be a `withSession` option, a header, or an allow-listed PRAGMA?
- Contract phase: should D1 refuse to drop `X__vN` while any session in the last bookmark
  window used epoch N? (We have not built this; it needs D1's session telemetry.)
