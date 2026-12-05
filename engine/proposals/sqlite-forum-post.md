# SQLite forum post (draft, not posted)

Note: the owner will rewrite this in his own words before posting. Channel: sqlite.org/forum.
SQLite does not accept outside or agent-written code (their AGENTS.md); the diff is offered
only as a proof of concept for discussion, which that file says is welcome. Do not present
it as a pull request.

---

**Subject: Per-connection table-name epochs for rolling schema changes (proof of concept)**

Problem. During a deploy, clients of two application versions use one database at the same
time, and a schema change is visible to every connection once it commits. Old clients then
fail until they reload. Triggers can keep two copies of a table in sync, but a connection
has no way to say which copy it means.

Idea. A per-connection integer epoch. With epoch N, a table name X in a top-level
statement resolves to `X__vN` if that table exists, else to X. The epoch can change only
when the connection has no running statement and no open read or write transaction; on a
change, prepared statements expire. Triggers and the schema parser are not remapped.

Result. 25 connections, 1200 requests, 30 seeds: a global ALTER failed 482/1200 requests;
with epochs, 0/1200. Overhead per prepare+step+finalize: epoch 0 equal to unpatched (1309
ns), epoch 2 about +4%, nothing at step time. A Spin model of the gate (1.79M states, 0
errors) and a TCL test (`test/hotroll1.test`, 14 cases) are in the repo. With the option
compiled in and epoch 0, the full TCL suite gave the same results as an unpatched build.

Diff: about 130 lines of C against 3.54.1, behind `SQLITE_ENABLE_HOTROLL`, attached for
illustration. Repo: https://github.com/kanchingyg/sql-hotroll (`engine/sqlite/`, model in
`proofs/engine_epoch_gate.pml`).

What this does not do. It does not choose the epoch for the client. It does not protect
dropping a table that another epoch still uses. It is not a new SQL feature, only name
resolution. The client schedule in my test is simulated.

Questions. Is `sqlite3LocateTable` the right layer, or would a per-connection hook like
the authorizer be better? Is "no open btree transaction and no active statement" the right
safe point given WAL snapshots?
