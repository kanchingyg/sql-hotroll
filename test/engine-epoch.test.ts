/**
 * Engine-level SQ-HotRoll: per-connection schema epochs inside SQLite itself.
 * Requires the patched library: ./engine/sqlite/build.sh (skipped otherwise).
 */
import { describe, expect, test, beforeEach, afterEach } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EngineDb, EngineError, engineAvailable, ENGINE_LIB, engineVersion } from "../harness/engine/sqlite-ffi.ts";
import { BUNDLE_SQL, expandToV2, lensDivergence, seedV1 } from "../harness/engine/fixture.ts";
import { runSkewExperiment } from "../harness/engine/skew-experiment.ts";

const SQLITE_BUSY = 5;
const available = engineAvailable();
if (!available) console.log(`[skip] patched engine not built at ${ENGINE_LIB}; run ./engine/sqlite/build.sh`);

describe.skipIf(!available)("engine: PRAGMA hotroll_epoch (patched SQLite)", () => {
  let dir = "";
  let path = "";
  let admin: EngineDb;
  const open: EngineDb[] = [];
  const conn = (epoch?: number) => {
    const c = new EngineDb(path);
    if (epoch !== undefined) c.epoch(epoch);
    open.push(c);
    return c;
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "hotroll-engine-test-"));
    path = join(dir, "t.sqlite");
    admin = new EngineDb(path);
    seedV1(admin, 20);
    expandToV2(admin);
  });
  afterEach(() => {
    for (const c of open.splice(0)) c.close();
    admin.close();
    rmSync(dir, { recursive: true, force: true });
  });

  test("library is the patched build", () => {
    expect(engineVersion()).toBe("3.54.1");
    expect(admin.epoch()).toBe(0);
  });

  test("two connections on one database are served different schemas for the same SQL", () => {
    const a = conn(1);
    const b = conn(2);
    const ra = a.get("SELECT * FROM orders WHERE id = 1")!;
    const rb = b.get("SELECT * FROM orders WHERE id = 1")!;
    expect(Object.keys(ra)).toContain("full_name");
    expect(Object.keys(ra)).not.toContain("first_name");
    expect(Object.keys(rb)).toContain("first_name");
    expect(Object.keys(rb)).not.toContain("full_name");
    expect(`${rb.first_name} ${rb.last_name}`).toBe(String(ra.full_name));
    expect(() => a.get("SELECT first_name FROM orders")).toThrow(/no such column/);
    expect(() => b.get("SELECT full_name FROM orders")).toThrow(/no such column/);
  });

  test("writes from either cohort converge through the lens triggers", () => {
    const a = conn(1);
    const b = conn(2);
    a.all(BUNDLE_SQL[1].write, "Barbara Liskov", 3);
    const fromB = b.get(BUNDLE_SQL[2].read, 3)!;
    expect([fromB.first_name, fromB.last_name]).toEqual(["Barbara", "Liskov"]);
    b.all(BUNDLE_SQL[2].write, "Ken", "Thompson", '{"tier":"pro"}', 4);
    expect(a.get(BUNDLE_SQL[1].read, 4)!.full_name).toBe("Ken Thompson");
    const v = admin.get("SELECT a._row_ver AS r1, b._row_ver AS r2 FROM orders a JOIN orders__v2 b USING(id) WHERE id = 4")!;
    expect(v.r1).toBe(v.r2);
    expect(lensDivergence(admin)).toBe(0);
  });

  test("promotion is refused inside a transaction that already holds a snapshot", () => {
    const a = conn(1);
    a.exec("BEGIN");
    a.all(BUNDLE_SQL[1].read, 1);
    let err: unknown;
    try {
      a.epoch(2);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(EngineError);
    expect((err as EngineError).code).toBe(SQLITE_BUSY);
    expect((err as EngineError).message).toMatch(/not quiescent \(open transaction/);
    expect(a.epoch()).toBe(1);
    a.exec("COMMIT");
    expect(a.epoch(2)).toBe(2);
  });

  test("promotion is refused while another statement of the session is still running", () => {
    const a = conn(1);
    const scan = a.prepare("SELECT id FROM orders ORDER BY id");
    expect(scan.stepOpen()).toBeDefined();
    expect(() => a.epoch(2)).toThrow(/not quiescent/);
    scan.reset();
    expect(a.epoch(2)).toBe(2);
  });

  test("a deferred BEGIN with no reads yet is a quiescence boundary (D1 batch shape)", () => {
    const a = conn(1);
    a.exec("BEGIN");
    expect(a.epoch(2)).toBe(2);
    expect(Object.keys(a.get("SELECT * FROM orders WHERE id = 2")!)).toContain("first_name");
    a.exec("COMMIT");
  });

  test("unknown epochs are rejected; 0 turns mapping off; 1 is the baseline", () => {
    const a = conn();
    expect(() => a.epoch(7)).toThrow(/no tables exist for epoch 7/);
    expect(a.epoch()).toBe(0);
    expect(a.epoch(1)).toBe(1);
    expect(a.epoch(0)).toBe(0);
  });

  test("a connection sees a v2 table created by another connection (stale schema is rechecked)", () => {
    const d2 = join(dir, "fresh.sqlite");
    const adm = new EngineDb(d2);
    seedV1(adm, 5);
    const a = new EngineDb(d2);
    expect(a.epoch(1)).toBe(1);
    expect(a.get("SELECT count(*) AS n FROM orders")!.n).toBe(5);
    expandToV2(adm);
    expect(a.epoch(2)).toBe(2);
    expect(Object.keys(a.get("SELECT * FROM orders WHERE id = 1")!)).toContain("last_name");
    a.close();
    adm.close();
  });

  test("prepared statements are re-prepared against the new epoch after promotion", () => {
    const a = conn(1);
    const st = a.prepare("SELECT * FROM orders WHERE id = ?");
    expect(Object.keys(st.get(1)!)).toContain("full_name");
    a.epoch(2);
    expect(Object.keys(st.get(1)!)).toContain("first_name");
  });

  test("logical name works as a column qualifier and the v2 read touches one table", () => {
    const b = conn(2);
    expect(b.get("SELECT orders.first_name AS f FROM orders WHERE orders.id = 1")!.f).toBeString();
    const plan = b.all("EXPLAIN QUERY PLAN SELECT first_name FROM orders WHERE id = 1").map((r) => String(r.detail));
    expect(plan).toHaveLength(1);
    expect(plan[0]).toMatch(/^SEARCH orders USING INTEGER PRIMARY KEY/);
    const root = Number(admin.get("SELECT rootpage FROM sqlite_schema WHERE name = 'orders__v2'")!.rootpage);
    const opens = b.all("EXPLAIN SELECT first_name FROM orders WHERE id = 1").filter((r) => r.opcode === "OpenRead");
    expect(opens.map((r) => Number(r.p2))).toEqual([root]);
  });

  test("INSERT, UPSERT, DELETE and RETURNING resolve through the epoch", () => {
    const b = conn(2);
    b.all("INSERT INTO orders (id, first_name, last_name, stock_qty, amount_cents, role) VALUES (500, 'Frances', 'Allen', 1, 1, 'user') ON CONFLICT(id) DO UPDATE SET last_name = excluded.last_name");
    expect(admin.get("SELECT full_name FROM orders WHERE id = 500")!.full_name).toBe("Frances Allen");
    expect(b.get("UPDATE orders SET stock_qty = 9, _row_ver = _row_ver + 1 WHERE id = 500 RETURNING first_name")!.first_name).toBe("Frances");
    b.all("DELETE FROM orders WHERE id = 500");
    expect(admin.get("SELECT count(*) AS n FROM orders WHERE id = 500")!.n).toBe(0);
  });

  test("paper Table 2 skew experiment at the engine: 0 errors vs global in-place cutover", () => {
    const global = runSkewExperiment({ arm: "global-cutover", seed: 1005 });
    const engine = runSkewExperiment({ arm: "engine-epochs", seed: 1005 });
    expect(global.requests).toBe(1200);
    expect(global.schemaErrors).toBeGreaterThan(400);
    expect(engine.schemaErrors).toBe(0);
    expect(engine.otherErrors).toBe(0);
    expect(engine.gateRefusals).toBeGreaterThan(0);
    expect(engine.lensDivergentRows).toBe(0);
  });

  test("4 OS processes, one session each, concurrent mixed-epoch traffic: 0 skew, 0 divergence", async () => {
    const procs = [1, 2, 3, 4].map((k) =>
      Bun.spawn(["bun", new URL("../harness/engine/concurrent-worker.ts", import.meta.url).pathname, path, String(77 + k), "600", "20"], {
        stdout: "pipe",
        stderr: "pipe",
        env: { ...process.env, HOTROLL_ENGINE_LIB: ENGINE_LIB },
      }),
    );
    const outs = await Promise.all(procs.map(async (p) => {
      const txt = await new Response(p.stdout).text();
      const code = await p.exited;
      if (code !== 0) throw new Error(await new Response(p.stderr).text());
      return JSON.parse(txt.trim().split("\n").pop()!);
    }));
    const sum = (k: string) => outs.reduce((a, o) => a + o[k], 0);
    expect(sum("schemaErrors")).toBe(0);
    expect(sum("otherErrors")).toBe(0);
    expect(sum("v1Ops")).toBeGreaterThan(0);
    expect(sum("v2Ops")).toBeGreaterThan(0);
    expect(lensDivergence(admin)).toBe(0);
  }, 60000);
});
