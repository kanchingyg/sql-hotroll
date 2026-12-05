# SQLite forum post (draft, not posted)

Channel: https://sqlite.org/forum (new thread). SQLite does not accept outside or
agent-written code (see AGENTS.md and README.md in the SQLite source). This post offers
the patch only as a proof of concept for discussion, which their AGENTS.md says is
welcome. The owner should rewrite the text in his own words before posting.

---

**Subject: Proposal: per-connection schema epochs for rolling schema changes**

Many SQLite deployments now sit behind services where clients of two versions run at the
same time during a deploy (edge workers, long-lived browser tabs, mobile apps). Today a
schema change is visible to every connection as soon as it commits, so old clients fail
until they reload.

Proposal: a per-connection integer epoch. With epoch N, a table name X in a top-level
statement resolves to `X__vN` if such a table exists, else to X. Triggers and the schema
parser are not affected. The epoch may only be changed when the connection has no running
statement and no open read or write transaction (a deferred BEGIN that has not read is
allowed). On change, prepared statements are expired.

Together with ordinary AFTER triggers that keep `X` and `X__v2` in sync, two connections
on one database can be served two schemas at once, and a connection moves forward only at
a point where no snapshot could see both.

A proof-of-concept diff against 3.54.1 (about 130 lines of C, behind
`SQLITE_ENABLE_HOTROLL`, plus `test/hotroll1.test`) is attached for illustration only. With
the option compiled in and the epoch left at 0, 198 test files (80,656 cases) gave the same
results as an unpatched build.

Questions:
1. Is name-level indirection in `sqlite3LocateTable` the right layer, or would you prefer
   a hook (similar to the authorizer) that lets an application map names per connection?
2. Is "no open btree transaction and nVdbeActive == 0" the right definition of a safe
   point, given WAL snapshots?
