/**
 * Minimal bun:ffi binding to a patched libsqlite3 built with
 * -DSQLITE_ENABLE_HOTROLL (see engine/sqlite/). bun:sqlite cannot load a
 * custom SQLite on Linux, so the engine tests talk to the C API directly.
 * Each EngineDb is one real SQLite connection with its own schema epoch.
 */
import { dlopen, FFIType, ptr, CString, type Pointer } from "bun:ffi";
import { existsSync } from "node:fs";

export const DEFAULT_ENGINE_LIB = new URL("../../engine/sqlite/build/libsqlite3.so", import.meta.url).pathname;
export const ENGINE_LIB = process.env.HOTROLL_ENGINE_LIB ?? DEFAULT_ENGINE_LIB;

export function engineAvailable(): boolean {
  return existsSync(ENGINE_LIB);
}

const SQLITE_ROW = 100;
const SQLITE_DONE = 101;
const SQLITE_INTEGER = 1;
const SQLITE_FLOAT = 2;
const SQLITE_NULL = 5;
const OPEN_FLAGS = 0x2 | 0x4 | 0x8000; // READWRITE | CREATE | FULLMUTEX

type Lib = ReturnType<typeof load>;
let lib: Lib | null = null;

function load(path: string) {
  return dlopen(path, {
    sqlite3_libversion: { args: [], returns: FFIType.cstring },
    sqlite3_open_v2: { args: [FFIType.ptr, FFIType.ptr, FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
    sqlite3_close_v2: { args: [FFIType.ptr], returns: FFIType.i32 },
    sqlite3_errmsg: { args: [FFIType.ptr], returns: FFIType.cstring },
    sqlite3_extended_errcode: { args: [FFIType.ptr], returns: FFIType.i32 },
    sqlite3_busy_timeout: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    sqlite3_prepare_v2: { args: [FFIType.ptr, FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.ptr], returns: FFIType.i32 },
    sqlite3_step: { args: [FFIType.ptr], returns: FFIType.i32 },
    sqlite3_reset: { args: [FFIType.ptr], returns: FFIType.i32 },
    sqlite3_finalize: { args: [FFIType.ptr], returns: FFIType.i32 },
    sqlite3_clear_bindings: { args: [FFIType.ptr], returns: FFIType.i32 },
    sqlite3_bind_parameter_count: { args: [FFIType.ptr], returns: FFIType.i32 },
    sqlite3_bind_int64: { args: [FFIType.ptr, FFIType.i32, FFIType.i64], returns: FFIType.i32 },
    sqlite3_bind_double: { args: [FFIType.ptr, FFIType.i32, FFIType.f64], returns: FFIType.i32 },
    sqlite3_bind_null: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    sqlite3_bind_text: { args: [FFIType.ptr, FFIType.i32, FFIType.ptr, FFIType.i32, FFIType.i64], returns: FFIType.i32 },
    sqlite3_column_count: { args: [FFIType.ptr], returns: FFIType.i32 },
    sqlite3_column_name: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.cstring },
    sqlite3_column_type: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    sqlite3_column_int64: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i64 },
    sqlite3_column_double: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.f64 },
    sqlite3_column_text: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.ptr },
    sqlite3_column_bytes: { args: [FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
  });
}

function sym() {
  if (!lib) lib = load(ENGINE_LIB);
  return lib.symbols;
}

export function engineVersion(): string {
  return String(sym().sqlite3_libversion());
}

const enc = new TextEncoder();
function cstr(s: string): Uint8Array {
  return enc.encode(s + "\0");
}

export type SqlValue = number | bigint | string | null;
export type Row = Record<string, SqlValue>;

export class EngineError extends Error {
  constructor(message: string, public readonly code: number) {
    super(message);
  }
}

// SQLITE_TRANSIENT, so SQLite copies bound text before we drop the buffer.
const SQLITE_TRANSIENT = -1;

export class EngineStatement {
  private finalized = false;
  constructor(private readonly db: EngineDb, private readonly h: Pointer, readonly sql: string) {}

  private bind(params: SqlValue[]): void {
    const s = sym();
    s.sqlite3_reset(this.h);
    s.sqlite3_clear_bindings(this.h);
    params.forEach((v, i) => {
      const idx = i + 1;
      if (v === null || v === undefined) s.sqlite3_bind_null(this.h, idx);
      else if (typeof v === "bigint") s.sqlite3_bind_int64(this.h, idx, v);
      else if (typeof v === "number") {
        if (Number.isInteger(v)) s.sqlite3_bind_int64(this.h, idx, BigInt(v));
        else s.sqlite3_bind_double(this.h, idx, v);
      } else {
        const b = enc.encode(v);
        s.sqlite3_bind_text(this.h, idx, b.length ? ptr(b) : ptr(cstr("")), b.length, SQLITE_TRANSIENT);
      }
    });
  }

  private readRow(): Row {
    const s = sym();
    const n = s.sqlite3_column_count(this.h);
    const row: Row = {};
    for (let i = 0; i < n; i++) {
      const name = String(s.sqlite3_column_name(this.h, i));
      const t = s.sqlite3_column_type(this.h, i);
      if (t === SQLITE_NULL) row[name] = null;
      else if (t === SQLITE_INTEGER) row[name] = Number(s.sqlite3_column_int64(this.h, i));
      else if (t === SQLITE_FLOAT) row[name] = s.sqlite3_column_double(this.h, i);
      else {
        const p = s.sqlite3_column_text(this.h, i);
        const len = s.sqlite3_column_bytes(this.h, i);
        row[name] = p ? new CString(p, 0, len).toString() : "";
      }
    }
    return row;
  }

  /** Bind and run to completion, returning all rows. Throws EngineError. */
  all(...params: SqlValue[]): Row[] {
    const s = sym();
    this.bind(params);
    const rows: Row[] = [];
    for (;;) {
      const rc = s.sqlite3_step(this.h);
      if (rc === SQLITE_ROW) rows.push(this.readRow());
      else if (rc === SQLITE_DONE) break;
      else {
        const err = this.db.lastError();
        s.sqlite3_reset(this.h);
        throw err;
      }
    }
    s.sqlite3_reset(this.h);
    return rows;
  }

  get(...params: SqlValue[]): Row | undefined {
    return this.all(...params)[0];
  }

  /** Step once and leave the statement running (for quiescence-gate tests). */
  stepOpen(...params: SqlValue[]): Row | undefined {
    const s = sym();
    this.bind(params);
    const rc = s.sqlite3_step(this.h);
    if (rc === SQLITE_ROW) return this.readRow();
    if (rc === SQLITE_DONE) return undefined;
    throw this.db.lastError();
  }

  reset(): void {
    sym().sqlite3_reset(this.h);
  }

  finalize(): void {
    if (!this.finalized) {
      sym().sqlite3_finalize(this.h);
      this.finalized = true;
    }
  }
}

export class EngineDb {
  private h: Pointer;
  private stmts: EngineStatement[] = [];

  constructor(readonly path: string, busyTimeoutMs = 5000) {
    const s = sym();
    const out = new BigInt64Array(1);
    const rc = s.sqlite3_open_v2(ptr(cstr(path)), ptr(out), OPEN_FLAGS, null);
    this.h = Number(out[0]) as unknown as Pointer;
    if (rc !== 0) throw new EngineError(`open failed: ${rc}`, rc);
    s.sqlite3_busy_timeout(this.h, busyTimeoutMs);
  }

  lastError(): EngineError {
    const s = sym();
    return new EngineError(String(s.sqlite3_errmsg(this.h)), s.sqlite3_extended_errcode(this.h));
  }

  /** Prepare one statement. Throws EngineError on prepare failure (e.g. no such column). */
  prepare(sql: string): EngineStatement {
    const s = sym();
    const out = new BigInt64Array(1);
    const src = cstr(sql);
    const rc = s.sqlite3_prepare_v2(this.h, ptr(src), src.length, ptr(out), null);
    if (rc !== 0) throw this.lastError();
    const st = new EngineStatement(this, Number(out[0]) as unknown as Pointer, sql);
    this.stmts.push(st);
    return st;
  }

  /** Prepare, run and finalize a single statement. */
  all(sql: string, ...params: SqlValue[]): Row[] {
    const st = this.prepare(sql);
    try {
      return st.all(...params);
    } finally {
      st.finalize();
    }
  }

  get(sql: string, ...params: SqlValue[]): Row | undefined {
    return this.all(sql, ...params)[0];
  }

  /** Run several ';'-separated statements without parameters. */
  exec(sql: string): void {
    for (const part of splitSql(sql)) this.all(part);
  }

  /** Read or set this connection's schema epoch through PRAGMA hotroll_epoch. */
  epoch(next?: number): number {
    const row = next === undefined ? this.get("PRAGMA hotroll_epoch") : this.get(`PRAGMA hotroll_epoch = ${next | 0}`);
    return Number(row?.hotroll_epoch ?? 0);
  }

  close(): void {
    for (const st of this.stmts) st.finalize();
    this.stmts = [];
    sym().sqlite3_close_v2(this.h);
  }
}

/** Split on top-level ';' while keeping CREATE TRIGGER ... BEGIN ... END bodies intact. */
export function splitSql(sql: string): string[] {
  const out: string[] = [];
  let cur = "";
  let depth = 0;
  let quote: string | null = null;
  for (let i = 0; i < sql.length; i++) {
    const c = sql[i];
    cur += c;
    if (quote) {
      if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"') {
      quote = c;
      continue;
    }
    const word = /[A-Za-z]/.test(c) && !/[A-Za-z_]/.test(sql[i - 1] ?? " ");
    if (word) {
      const m = /^(BEGIN|END|CASE)\b/i.exec(sql.slice(i));
      if (m) {
        const w = m[1].toUpperCase();
        if (w === "BEGIN" && /TRIGGER/i.test(cur)) depth++;
        else if (w === "CASE") depth++;
        else if (w === "END" && depth > 0) depth--;
      }
    }
    if (c === ";" && depth === 0) {
      if (cur.trim() !== ";") out.push(cur.trim());
      cur = "";
    }
  }
  if (cur.trim()) out.push(cur.trim());
  return out.filter((s) => s.replace(/;/g, "").trim().length > 0);
}
