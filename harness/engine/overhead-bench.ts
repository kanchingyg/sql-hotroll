/**
 * Cost of epoch resolution inside the engine: prepare+step of a primary-key
 * SELECT on the patched build at epoch 0 / 1 / 2, versus an unpatched build.
 * Usage: HOTROLL_ENGINE_LIB=<lib> bun harness/engine/overhead-bench.ts <label> <epoch>
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EngineDb } from "./sqlite-ffi.ts";
import { expandToV2, seedV1 } from "./fixture.ts";

const [label = "patched", epochArg = "0"] = process.argv.slice(2);
const epoch = Number(epochArg);
const dir = mkdtempSync(join(tmpdir(), "hotroll-bench-"));
const path = join(dir, "b.sqlite");
const admin = new EngineDb(path);
seedV1(admin, 1000);
expandToV2(admin);
const db = new EngineDb(path);
if (epoch > 0) db.epoch(epoch);
const sql = epoch === 2 ? "SELECT first_name FROM orders WHERE id = ?" : "SELECT full_name FROM orders WHERE id = ?";
const N = 20000;
const samples: number[] = [];
for (let r = 0; r < 7; r++) {
  const t0 = Bun.nanoseconds();
  for (let i = 0; i < N; i++) db.all(sql, 1 + (i % 1000)); // prepare + step + finalize each time
  samples.push((Bun.nanoseconds() - t0) / N / 1000);
}
samples.sort((a, b) => a - b);
const cached = db.prepare(sql);
const c0 = Bun.nanoseconds();
for (let i = 0; i < N * 5; i++) cached.all(1 + (i % 1000));
const cachedUs = (Bun.nanoseconds() - c0) / (N * 5) / 1000;
console.log(JSON.stringify({ label, epoch, prepareStepFinalizeUsMedian: Number(samples[3].toFixed(3)), cachedStepUs: Number(cachedUs.toFixed(3)) }));
db.close();
admin.close();
rmSync(dir, { recursive: true, force: true });
