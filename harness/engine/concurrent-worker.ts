/**
 * One OS process = one client session with its own connection. Runs a random
 * v1/v2 workload against a shared WAL file and tries to promote itself to
 * epoch 2 at random points, some of them inside an open transaction.
 * Usage: bun harness/engine/concurrent-worker.ts <db> <seed> <ops> <rows>
 */
import { EngineDb, EngineError } from "./sqlite-ffi.ts";
import { BUNDLE_SQL, nameFor } from "./fixture.ts";

const [path, seedArg, opsArg, rowsArg] = process.argv.slice(2);
let s = Number(seedArg) >>> 0;
const rand = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
const ops = Number(opsArg);
const rows = Number(rowsArg);

const db = new EngineDb(path, 10000);
db.epoch(1);
let bundle: 1 | 2 = 1;
const res = { seed: Number(seedArg), ops, schemaErrors: 0, otherErrors: 0, promotions: 0, gateRefusals: 0, v1Ops: 0, v2Ops: 0, sample: null as string | null };

for (let i = 0; i < ops; i++) {
  const key = 1 + Math.floor(rand() * rows);
  if (bundle === 1 && rand() < 0.02) {
    const midTxn = rand() < 0.5;
    if (midTxn) {
      db.exec("BEGIN");
      db.all(BUNDLE_SQL[1].read, key);
    }
    try {
      db.epoch(2);
      bundle = 2;
      res.promotions++;
    } catch (e) {
      if (e instanceof EngineError && e.code === 5) res.gateRefusals++;
      else throw e;
    }
    if (midTxn) db.exec("COMMIT");
  }
  try {
    const [f, l] = nameFor(i + res.seed);
    if (rand() < 0.4) {
      if (bundle === 1) db.all(BUNDLE_SQL[1].write, `${f} ${l}`, key);
      else db.all(BUNDLE_SQL[2].write, f, l, '{"tier":"pro"}', key);
    } else {
      const r = db.get(BUNDLE_SQL[bundle].read, key);
      if (!r || (bundle === 1 ? !("full_name" in r) : !("first_name" in r))) throw new Error("wrong shape for bundle");
    }
    if (bundle === 1) res.v1Ops++;
    else res.v2Ops++;
  } catch (e) {
    const msg = e instanceof Error ? e.message : String(e);
    if (/no such column|has no column|wrong shape/i.test(msg)) res.schemaErrors++;
    else res.otherErrors++;
    res.sample ??= msg;
  }
}
db.close();
console.log(JSON.stringify(res));
