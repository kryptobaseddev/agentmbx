// T1021: a phase tracer for one spawned CLI, loaded with NODE_OPTIONS=--import. It writes timestamped phases to stderr:
// start, each child process it starts and ends, SQLite statements and write transactions of 50 ms or more, and exit.
// A spawnSync that times out keeps the partial stderr, so the test can show where the time went. Grandchildren are not traced.
import { DatabaseSync, StatementSync } from "node:sqlite";
import { writeSync } from "node:fs";
import cp from "node:child_process";
import { syncBuiltinESMExports } from "node:module";

delete process.env.NODE_OPTIONS;
const t0 = performance.now(), SLOW = 50;
const log = (s) => { try { writeSync(2, `[trace +${Math.round(performance.now() - t0)}ms] ${s}\n`); } catch { /* stderr closed */ } };
const args = (a) => `${a[0]} ${(Array.isArray(a[1]) ? a[1] : []).join(" ")}`.slice(0, 160);
log(`start pid ${process.pid} ${process.argv.slice(2).join(" ").slice(0, 120)}`);
process.on("exit", (code) => log(`exit ${code}`));

const timed = (proto, name, what) => {
  const f = proto[name];
  proto[name] = function (...a) {
    const s = performance.now();
    try { return f.apply(this, a); } finally {
      const d = performance.now() - s;
      if (d >= SLOW) log(`${what} ${Math.round(d)}ms ${String(what === "exec" ? a[0] : this.sourceSQL).replace(/\s+/g, " ").slice(0, 120)}`);
    }
  };
};
for (const m of ["run", "get", "all"]) timed(StatementSync.prototype, m, `sql.${m}`);
timed(DatabaseSync.prototype, "exec", "exec");
const exec = DatabaseSync.prototype.exec, opened = new WeakMap();
DatabaseSync.prototype.exec = function (sql) {
  const r = exec.call(this, sql);
  if (/^\s*BEGIN/i.test(sql)) opened.set(this, performance.now());
  else if (/^\s*(COMMIT|ROLLBACK)\s*$/i.test(sql) && opened.has(this)) {
    const d = performance.now() - opened.get(this);
    opened.delete(this);
    if (d >= SLOW) log(`transaction held ${Math.round(d)}ms`);
  }
  return r;
};
for (const m of ["spawnSync", "execFileSync"]) {
  const f = cp[m];
  cp[m] = function (...a) {
    const s = performance.now();
    log(`${m} begin ${args(a)}`);
    try { return f.apply(this, a); } finally { log(`${m} end ${Math.round(performance.now() - s)}ms ${args(a)}`); }
  };
}
for (const m of ["spawn", "execFile"]) {
  const f = cp[m];
  cp[m] = function (...a) {
    const s = performance.now();
    log(`${m} begin ${args(a)}`);
    const c = f.apply(this, a);
    c.once?.("exit", (code) => log(`${m} end ${Math.round(performance.now() - s)}ms exit ${code} ${args(a)}`));
    return c;
  };
}
syncBuiltinESMExports();
