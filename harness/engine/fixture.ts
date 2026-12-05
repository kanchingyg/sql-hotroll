/**
 * Shared schema for the engine-level epoch experiments. The v1 table keeps its
 * plain production name ("orders"); the v2 shape lives in "orders__v2". The
 * repo's own lens triggers (generateD1BidirectionalTriggersSql) keep them in sync.
 */
import { generateD1BidirectionalTriggersSql } from "../../src/d1-adapter.ts";
import type { EngineDb } from "./sqlite-ffi.ts";

export const V1_DDL = `CREATE TABLE IF NOT EXISTS orders (
  id INTEGER PRIMARY KEY,
  full_name TEXT NOT NULL,
  stock_qty INTEGER NOT NULL,
  amount_cents INTEGER NOT NULL,
  role TEXT NOT NULL,
  _row_ver INTEGER NOT NULL DEFAULT 1,
  _lc TEXT NOT NULL DEFAULT '{}'
)`;

export const V2_DDL = `CREATE TABLE IF NOT EXISTS orders__v2 (
  id INTEGER PRIMARY KEY,
  first_name TEXT NOT NULL,
  last_name TEXT NOT NULL,
  stock_qty INTEGER NOT NULL,
  amount_cents INTEGER NOT NULL,
  role TEXT NOT NULL,
  billing_meta TEXT NOT NULL DEFAULT '{}',
  _row_ver INTEGER NOT NULL DEFAULT 1,
  _lc TEXT NOT NULL DEFAULT '{}'
)`;

const FIRST = ["Ada", "Grace", "Alan", "Edsger", "Barbara", "Donald", "Frances", "Ken"];
const LAST = ["Lovelace", "Hopper", "Turing", "Dijkstra", "Liskov", "Knuth", "Allen", "Thompson"];

export function seedV1(db: EngineDb, rows: number): void {
  db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
  db.exec(V1_DDL);
  db.exec("BEGIN");
  const ins = db.prepare("INSERT INTO orders (id, full_name, stock_qty, amount_cents, role) VALUES (?, ?, 100, 1000, 'user')");
  for (let i = 1; i <= rows; i++) ins.all(i, `${FIRST[i % 8]} ${LAST[(i * 3) % 8]}`);
  ins.finalize();
  db.exec("COMMIT");
}

/**
 * Expand step applied once at the database: create the v2 table, install the
 * bidirectional lens triggers, and backfill. No existing session is affected.
 */
export function expandToV2(db: EngineDb): void {
  db.exec("BEGIN IMMEDIATE");
  db.exec(V2_DDL);
  for (const t of generateD1BidirectionalTriggersSql({ tableV1: "orders", tableV2: "orders__v2" })) db.all(t);
  db.all(`INSERT INTO orders__v2 (id, first_name, last_name, stock_qty, amount_cents, role, billing_meta, _row_ver, _lc)
    SELECT id,
      CASE WHEN instr(full_name, ' ') > 0 THEN substr(full_name, 1, instr(full_name, ' ') - 1) ELSE full_name END,
      CASE WHEN instr(full_name, ' ') > 0 THEN substr(full_name, instr(full_name, ' ') + 1) ELSE '' END,
      stock_qty, amount_cents, role, '{}', _row_ver, json_object('raw_full_name', full_name)
    FROM orders WHERE true ON CONFLICT(id) DO NOTHING`);
  db.exec("COMMIT");
}

/** Classic global in-place migration (what a provider-level "migrations apply" does today). */
export function globalInPlaceCutover(db: EngineDb): void {
  db.exec("BEGIN IMMEDIATE");
  db.exec("ALTER TABLE orders ADD COLUMN first_name TEXT NOT NULL DEFAULT ''");
  db.exec("ALTER TABLE orders ADD COLUMN last_name TEXT NOT NULL DEFAULT ''");
  db.exec("ALTER TABLE orders ADD COLUMN billing_meta TEXT NOT NULL DEFAULT '{}'");
  db.all(`UPDATE orders SET
      first_name = CASE WHEN instr(full_name, ' ') > 0 THEN substr(full_name, 1, instr(full_name, ' ') - 1) ELSE full_name END,
      last_name = CASE WHEN instr(full_name, ' ') > 0 THEN substr(full_name, instr(full_name, ' ') + 1) ELSE '' END`);
  db.exec("ALTER TABLE orders DROP COLUMN full_name");
  db.exec("COMMIT");
}

/** Logical SQL as written by each client bundle. Both bundles say "orders". */
export const BUNDLE_SQL = {
  1: {
    read: "SELECT id, full_name, stock_qty, amount_cents FROM orders WHERE id = ?",
    write: "UPDATE orders SET full_name = ?, stock_qty = stock_qty - 1, amount_cents = amount_cents + 10, _row_ver = _row_ver + 1 WHERE id = ?",
  },
  2: {
    read: "SELECT id, first_name, last_name, stock_qty, amount_cents, billing_meta FROM orders WHERE id = ?",
    write: "UPDATE orders SET first_name = ?, last_name = ?, billing_meta = ?, stock_qty = stock_qty - 1, amount_cents = amount_cents + 10, _row_ver = _row_ver + 1 WHERE id = ?",
  },
} as const;

export function nameFor(i: number): [string, string] {
  return [FIRST[i % 8], LAST[(i * 5 + 1) % 8]];
}

/** Count rows where v1 and v2 disagree after lens propagation (expected 0). */
export function lensDivergence(db: EngineDb): number {
  const r = db.get(`SELECT count(*) AS n FROM orders v1 JOIN orders__v2 v2 USING (id)
    WHERE v1.full_name IS NOT (CASE WHEN v2.last_name = '' THEN v2.first_name ELSE v2.first_name || ' ' || v2.last_name END)
       OR v1.stock_qty IS NOT v2.stock_qty OR v1.amount_cents IS NOT v2.amount_cents OR v1._row_ver IS NOT v2._row_ver`);
  const missing = db.get("SELECT (SELECT count(*) FROM orders) - (SELECT count(*) FROM orders__v2) AS d");
  return Number(r?.n ?? 0) + Math.abs(Number(missing?.d ?? 0));
}
