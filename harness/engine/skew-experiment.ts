/**
 * Engine-level reproduction of the paper's SPA schema-skew experiment (Table 2),
 * run against the patched SQLite (PRAGMA hotroll_epoch) instead of app-side routing.
 *
 * Same client schedule as harness/bench_sqlite_d1.ts (B1 arm): 25 SPA tabs,
 * round-robin requests, migration at the midpoint, a tab reloads its bundle (v1 -> v2)
 * on a top-level navigation (i % 10 === 0). Differences from the paper harness:
 *   - every tab is its own SQLite connection to one shared WAL file;
 *   - both bundles issue the same logical table name ("orders");
 *   - the only thing that differs between arms is where the cutover happens.
 *
 * Arms:
 *   global-cutover : migration rewrites "orders" in place; every connection sees v2 at once.
 *   engine-epochs  : migration expands (orders__v2 + lens triggers); each connection is
 *                    promoted by PRAGMA hotroll_epoch = 2 only at its own quiescence boundary.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EngineDb, EngineError, type EngineStatement } from "./sqlite-ffi.ts";
import { BUNDLE_SQL, expandToV2, globalInPlaceCutover, lensDivergence, nameFor, seedV1 } from "./fixture.ts";

export type Arm = "global-cutover" | "engine-epochs";

export interface SkewResult {
  arm: Arm;
  seed: number;
  requests: number;
  tabs: number;
  schemaErrors: number;
  otherErrors: number;
  promotions: number;
  gateRefusals: number;
  lensDivergentRows: number | null;
  sampleError: string | null;
  elapsedMs: number;
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

export function runSkewExperiment(opts: { arm: Arm; seed?: number; requests?: number; tabs?: number; rows?: number }): SkewResult {
  const { arm, seed = 1005, requests = 1200, tabs = 25, rows = 200 } = opts;
  const dir = mkdtempSync(join(tmpdir(), "hotroll-engine-"));
  const path = join(dir, "skew.sqlite");
  const rand = rng(seed);
  const t0 = performance.now();

  const admin = new EngineDb(path);
  seedV1(admin, rows);

  const conns: EngineDb[] = [];
  const bundle: Array<1 | 2> = [];
  const stmts: Array<Partial<Record<"read" | "write", EngineStatement>>> = [];
  for (let t = 0; t < tabs; t++) {
    const c = new EngineDb(path);
    if (arm === "engine-epochs") c.epoch(1);
    conns.push(c);
    bundle.push(1);
    stmts.push({});
  }

  const cutoverStep = Math.floor(requests / 2);
  let schemaErrors = 0;
  let otherErrors = 0;
  let promotions = 0;
  let gateRefusals = 0;
  let sampleError: string | null = null;

  for (let i = 0; i < requests; i++) {
    if (i === cutoverStep) {
      if (arm === "global-cutover") globalInPlaceCutover(admin);
      else expandToV2(admin);
    }
    const tab = i % tabs;
    const c = conns[tab];
    const isNavigate = i % 10 === 0;
    const isWrite = i % 4 === 0;
    const key = 1 + Math.floor(rand() * rows);

    // Bundle reload happens only on a top-level navigation after the migration shipped.
    if (i >= cutoverStep && isNavigate && bundle[tab] === 1) {
      if (arm === "engine-epochs") {
        // A navigation is a quiescence boundary only if nothing is in flight. One in
        // eight navigations arrives while a read transaction is still open (e.g. a
        // streaming list): the engine must refuse, and the tab stays on v1.
        const inFlight = rand() < 0.125;
        if (inFlight) {
          c.exec("BEGIN");
          c.all(BUNDLE_SQL[1].read, key);
        }
        try {
          c.epoch(2);
          bundle[tab] = 2;
          promotions++;
        } catch (e) {
          if (e instanceof EngineError && e.code === 5) gateRefusals++;
          else throw e;
        }
        if (inFlight) c.exec("COMMIT");
      } else {
        bundle[tab] = 2;
        promotions++;
      }
      stmts[tab] = {};
    }

    const e = bundle[tab];
    const kind = isWrite ? "write" : "read";
    try {
      const st = (stmts[tab][kind] ??= c.prepare(BUNDLE_SQL[e][kind]));
      if (kind === "read") st.all(key);
      else if (e === 1) {
        const [f, l] = nameFor(i);
        st.all(`${f} ${l}`, key);
      } else {
        const [f, l] = nameFor(i);
        st.all(f, l, '{"tier":"pro"}', key);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/no such column|has no column/i.test(msg)) schemaErrors++;
      else otherErrors++;
      sampleError ??= msg;
      // A failed cached statement is dropped, like a driver would re-prepare it.
      stmts[tab][kind]?.finalize();
      stmts[tab][kind] = undefined;
    }
  }

  const lensDivergentRows = arm === "engine-epochs" ? lensDivergence(admin) : null;
  for (const c of conns) c.close();
  admin.close();
  rmSync(dir, { recursive: true, force: true });
  return {
    arm,
    seed,
    requests,
    tabs,
    schemaErrors,
    otherErrors,
    promotions,
    gateRefusals,
    lensDivergentRows,
    sampleError,
    elapsedMs: Number((performance.now() - t0).toFixed(2)),
  };
}

if (import.meta.main) {
  const runs = Number(process.env.RUNS ?? 30);
  const out: SkewResult[] = [];
  for (const arm of ["global-cutover", "engine-epochs"] as const) {
    for (let r = 0; r < runs; r++) out.push(runSkewExperiment({ arm, seed: 1005 + r }));
  }
  const summarize = (arm: Arm) => {
    const xs = out.filter((x) => x.arm === arm);
    const errs = xs.map((x) => x.schemaErrors).sort((a, b) => a - b);
    return {
      arm,
      runs: xs.length,
      requestsPerRun: xs[0].requests,
      schemaErrorsMedian: errs[Math.floor(errs.length / 2)],
      schemaErrorsMin: errs[0],
      schemaErrorsMax: errs[errs.length - 1],
      otherErrorsTotal: xs.reduce((a, x) => a + x.otherErrors, 0),
      gateRefusalsTotal: xs.reduce((a, x) => a + x.gateRefusals, 0),
      lensDivergentRowsTotal: xs.reduce((a, x) => a + (x.lensDivergentRows ?? 0), 0),
      sampleError: xs.find((x) => x.sampleError)?.sampleError ?? null,
    };
  };
  const summary = { engine: "sqlite 3.54.1 + 0001-hotroll-epoch.patch", summaries: [summarize("global-cutover"), summarize("engine-epochs")] };
  console.log(JSON.stringify(summary, null, 2));
  if (process.env.WRITE_RESULTS) {
    await Bun.write(new URL("../../results/engine_epoch_skew.json", import.meta.url), JSON.stringify({ ...summary, runs: out }, null, 2) + "\n");
  }
}
