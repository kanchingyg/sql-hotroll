# Turso pull request (draft, not opened)

Note: the owner will rewrite this in his own words before opening. Turso's CONTRIBUTING.md
asks AI-assisted contributors to understand and own the change, keep it small, and show the
test fails without it. Read the 18 lines of code and run the test first.

Target: tursodatabase/turso `main`. Patch: `engine/turso/0001-set-search-path-at-quiescence.patch`,
applies cleanly to commit 3d9114e69c1494889ce2a9be3edc5445e547f2d7 (2026-12-05, 0.9.0-pre.8).

---

**Title:** core: add Connection::set_search_path_at_quiescence

**Problem.** `Connection::set_search_path` takes effect on the next statement, even inside a
transaction that has already read. A session moving from the tables of schema version 1 to
version 2 can then see one name resolve two ways inside one transaction. Applications doing
rolling schema changes need to move only at a safe point.

**Result.** With one connection, `BEGIN; SELECT x FROM t` reads `main.t`; a plain
`set_search_path` then makes the same query in the same transaction read `v2.t` (test
`test_plain_search_path_change_takes_effect_inside_a_transaction` documents this). With the
new method the change is refused. In the larger experiment in
github.com/kanchingyg/sql-hotroll (SQLite-based, same rule), 25 connections and 1200
requests gave 0 failures with the gate against 482 for a global migration; the client
schedule there is simulated.

**API.** `set_search_path_at_quiescence(path)` changes the path only if no root statement
is running (`StatementsInProgress`) and no btree transaction is open (`Busy`). A deferred
BEGIN that has not read is allowed. `set_search_path` is unchanged.

**Overhead.** One flag check and one transaction-state check on a call that already
invalidates prepare context. Nothing on any query path. Not benchmarked separately.

**Model.** The rule is model-checked in Spin (`proofs/engine_epoch_gate.pml` in the repo
above): 1.79M states, 0 errors; without the gate Spin finds a transaction seeing two
epochs. The model is of the rule, not of Turso's code.

**Tests.** `cargo test -p core_tester --test integration_tests connection::`: 18 passed.
`cargo fmt --check` clean; `cargo clippy -p turso_core -p core_tester --all-features
--all-targets -- --deny=warnings` clean. The full integration suite was not completed in my
environment (time limit). The gated test does not compile without the change.

**What this does not do.** No SQL surface (so SQL-only remote clients cannot promote
themselves). It does not choose the path for the client, and does not stop a namespace being
dropped while another connection still uses it. A possible follow-up is a pragma.
