// T966: a Store keeps its own connection's prepared statements by SQL text; none outlives or crosses that connection.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { STATEMENT_CACHE_MAX, Store } from "../src/store.ts";
import { buildEnvelope } from "../src/envelope.ts";

test("T966: one connection reuses a statement per SQL text; another store or a reopened one never shares it", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-stmt-")); t.after(() => rmSync(home, { recursive: true, force: true }));
  const a = new Store(home), b = new Store(home);
  const sql = "SELECT v FROM kv WHERE k=?";
  assert.equal(a.db.prepare(sql), a.db.prepare(sql), "same connection, same text: the same statement");
  assert.notEqual(a.db.prepare(sql), b.db.prepare(sql), "another Store's connection has its own");
  a.set("k1", "v1"); b.set("k2", "v2");
  assert.equal(a.get("k2"), "v2", "a reused statement reads what another connection committed");
  // Bindings never carry over: a run binds only what it is given.
  const two = a.db.prepare("SELECT ?1 AS x, ?2 AS y");
  assert.deepEqual({ ...two.get(1, 2) }, { x: 1, y: 2 });
  assert.deepEqual({ ...a.db.prepare("SELECT ?1 AS x, ?2 AS y").get(5) }, { x: 5, y: null });
  const old = a.db.prepare(sql);
  a.close();
  assert.throws(() => old.get("k1"), "a statement dies with its connection");
  const c = new Store(home);
  assert.notEqual(c.db.prepare(sql), old, "a reopened store compiles its own");
  assert.equal(c.get("k1"), "v1");
  c.close(); b.close();
});

test("T966: an iterating statement leaves the cache, so a nested run of the same text never resets its cursor", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-stmt-")); t.after(() => rmSync(home, { recursive: true, force: true }));
  const s = new Store(home);
  for (let i = 0; i < 5; i++) s.set(`it${i}`, String(i));
  const sql = "SELECT k, v FROM kv WHERE k LIKE 'it%' ORDER BY k", outer = s.db.prepare(sql), seen: string[] = [];
  for (const r of outer.iterate() as Iterable<{ k: string }>) {
    seen.push(r.k);
    const inner = s.db.prepare(sql);
    assert.notEqual(inner, outer, "the iterating statement is not handed out again");
    assert.equal(inner.all().length, 5);
  }
  assert.deepEqual(seen, ["it0", "it1", "it2", "it3", "it4"], "the outer cursor saw every row once");
  s.close();
});

test("T966: the cache is bounded, a failed prepare keeps nothing, and the transaction guard still applies to a cached statement", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-stmt-")); t.after(() => rmSync(home, { recursive: true, force: true }));
  const s = new Store(home);
  const first = s.db.prepare("SELECT 0 AS n");
  for (let i = 1; i <= STATEMENT_CACHE_MAX; i++) s.db.prepare(`SELECT ${i} AS n`);
  assert.notEqual(s.db.prepare("SELECT 0 AS n"), first, "the least recently used statement was dropped");
  assert.throws(() => s.db.prepare("SELECT FROM nowhere"));
  assert.throws(() => s.db.prepare("SELECT FROM nowhere"), "a failed prepare is never cached as a success");
  const insert = s.db.prepare("INSERT INTO kv (k, v) VALUES (?, ?)");
  assert.throws(() => s.tx(() => { s.db.exec("ROLLBACK"); insert.run("after-rollback", "x"); }), /transaction ended/);
  assert.equal(s.get("after-rollback"), undefined, "the cached statement refused to autocommit after the transaction ended");
  s.close();
});

test("T1146: outer insertion keeps transaction, failure and closed-context guards", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-stmt-")); t.after(() => rmSync(home, { recursive: true, force: true }));
  const s = new Store(home);
  t.after(() => s.close());
  const e = buildEnvelope({ from: "sender@alpha", to: ["reader"], subject: "signed", body: "signed mail" });
  assert.throws(() => s.insertMessage(e, "local", "local", null, true), /open Store transaction/);
  s.db.exec("CREATE TRIGGER abort_everything BEFORE INSERT ON kv WHEN NEW.k='abort' BEGIN SELECT RAISE(ROLLBACK,'original rollback'); END");
  let guardChecked = false;
  assert.throws(() => s.tx(() => {
    assert.throws(() => s.set("abort", "bad"), /original rollback/);
    assert.throws(() => s.insertMessage(e, "local", "local", null, true), /original rollback/);
    guardChecked = true;
  }), /original rollback/);
  assert.equal(guardChecked, true);
  assert.equal(s.db.prepare("SELECT count(*) n FROM messages").get()!.n, 0);
  let late!: Promise<void>;
  s.tx(() => {
    assert.equal(s.insertMessage(e, "local", "local", null, true), true);
    late = Promise.resolve().then(() => {
      assert.throws(() => s.insertMessage(e, "local", "local", null, true), /asynchronous continuations/);
    });
  });
  await late;
  assert.equal(s.db.prepare("SELECT m.id FROM messages_fts f JOIN messages m ON m.rowid=f.rowid WHERE messages_fts MATCH 'signed'").get()!.id, e.id);
});
