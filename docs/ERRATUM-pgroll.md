# Erratum: what pgroll does (applies to paper v1, Zenodo 10.5281/zenodo.23675281)

Date: 2026-12-05. The published Zenodo record is not changed; this file is the correction,
to be folded into the next version of the paper.

## The incorrect statement

The paper says (introduction and related work) that gh-ost, pgroll and reshape execute a
"global atomic cutover" by renaming tables or flipping the `search_path` "across all
incoming connections", and that this is why they fail clients that have not reloaded.
Baseline arm B1 is described as the "gh-ost / pgroll / reshape cutover model".

For pgroll this is wrong.

## What pgroll actually does

pgroll keeps each schema version in its own Postgres schema (for example
`public_02_add_column`). A client chooses its version by setting `search_path` on its own
connection. pgroll therefore already serves the old and the new schema side by side, at
the database, to different clients at the same time (pgroll docs, `clientapps`; read on
2026-12-05). The old version is removed later, in a separate "complete" step.

## What pgroll does not have

pgroll does not define a rule for when a live session may move from one version to the
next. Setting `search_path` is an ordinary session command and works in the middle of a
transaction, so a client can read under one version and then under another inside one
transaction. Deciding who moves and when is left to deploy configuration and application
code. The quiescence rule in this work (move only when the session holds no snapshot and
runs no statement) is the part that is missing, not side-by-side serving.

## Effect on the paper's claims

- Table 2 arm B1 models a global in-place cutover. It is a fair model of gh-ost style
  rename cutovers and of a plain `ALTER TABLE`, but it must not be labelled as pgroll's
  behavior. The 482/1200 figure is for that arm only.
- The novelty claim should read: per-session versions exist (pgroll, search_path
  schemas); a database-enforced rule for when a session may move does not.
- This check covered pgroll only. The statements about gh-ost and reshape were not
  re-verified and should be checked against their current documentation before the next
  version.
