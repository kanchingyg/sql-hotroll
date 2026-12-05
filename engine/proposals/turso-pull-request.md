# Turso pull request (draft, not opened)

Target: https://github.com/tursodatabase/turso, base `main` (checked at commit
1abbaf4c46b1, version 0.9.0-pre.8). Patch: `engine/turso/0001-set-search-path-at-quiescence.patch`.

Turso's CONTRIBUTING.md asks AI-assisted contributors to understand and own the change,
keep it small, describe it in their own words, and prove the test fails without the
change. The owner should read the 18 lines of code, run the test, and rewrite this text
before opening the PR.

---

**Title:** core: add Connection::set_search_path_at_quiescence

**Why.** `Connection::set_search_path` takes effect on the next statement, even inside a
transaction that already read. A session that switches namespaces mid-transaction (for
example from the tables of schema version 1 to those of version 2) can then see names
resolve two ways inside one snapshot. Applications doing rolling schema changes need a
way to switch only at a safe point, and the connection is the only place that knows
whether it is at one.

**What.** `set_search_path_at_quiescence(path)` changes the search path only if no root
statement is running (`StatementsInProgress` otherwise) and no btree transaction is open
(`Busy` otherwise). A deferred `BEGIN` that has not read yet is still allowed, same as
`TransactionState::no_btree_tx_open`. `set_search_path` is unchanged.

**Test.** `tests/integration/connection.rs`:
`test_search_path_change_is_refused_while_a_transaction_holds_a_snapshot` covers the
refusal inside a read transaction, the refusal while a statement is mid-step, success
after reset, and success after a deferred BEGIN. It does not compile without the change. A second test,
`test_plain_search_path_change_takes_effect_inside_a_transaction`, documents the current
hazard: after `BEGIN; SELECT x FROM t` under `main`, a plain `set_search_path` makes the
same query in the same transaction read `v2.t`.

Local run (2026-12-05, rustc 1.88): `cargo test -p core_tester --test integration_tests
connection::` gives 18 passed, 0 failed; `rustfmt --check` clean on both files.

**Follow-up, if wanted.** A SQL surface for the SQLite dialect (for example a pragma), so
that clients that only speak SQL, such as remote sessions over the Turso protocol, can
promote themselves.
