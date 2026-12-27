// T966: a wake pass over a backlog of delivered mail marks it notified in batches of MARK_BATCH rows per transaction.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Kind } from "../src/envelope.ts";
import { MbxNode } from "../src/node.ts";
import { dispatchWakes, MARK_BATCH, MAY_WAKE_SQL, READ_PAGE } from "../src/wake.ts";

test("T966: a backlog larger than one batch is all marked notified, one transaction per batch", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-wake-backlog-")); t.after(() => rmSync(home, { recursive: true, force: true }));
  const node = new MbxNode(home, { host: "bench" }); t.after(() => node.close());
  for (const a of ["bl-sender", "bl-sink"]) node.registerAgent(a);
  const n = MARK_BATCH * 2 + 7;
  for (let i = 0; i < n; i++) node.send({ from: "bl-sender", to: ["bl-sink"], subject: `m${i}`, body: "b", kind: "message", needs_reply: false, refs: [] });
  const state = () => node.store.db.prepare("SELECT state, count(*) n FROM deliveries WHERE agent='bl-sink' GROUP BY state").all().map((r) => ({ ...r }));
  assert.deepEqual(state(), [{ state: "delivered", n }]);
  const tx = node.store.tx.bind(node.store); let txs = 0;
  node.store.tx = ((fn: () => unknown) => { txs++; return tx(fn); }) as typeof node.store.tx;
  await dispatchWakes(node);
  assert.deepEqual(state(), [{ state: "notified", n }], "every row, across batches");
  assert.ok(txs >= 3 && txs < 20, `the marks took ${txs} transactions, not one per row`);
});

test("T1060: a send gets its turn between two batches, and a message acked meanwhile stays acked", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-wake-yield-")); t.after(() => rmSync(home, { recursive: true, force: true }));
  const node = new MbxNode(home, { host: "bench" }); t.after(() => node.close());
  for (const a of ["bl-sender", "bl-sink"]) node.registerAgent(a);
  const ids: string[] = [];
  for (let i = 0; i < MARK_BATCH * 3; i++) ids.push(node.send({ from: "bl-sender", to: ["bl-sink"], subject: `m${i}`, body: "b", kind: "message", needs_reply: false, refs: [] }).envelope.id);
  const count = (state: string) => (node.store.db.prepare("SELECT count(*) n FROM deliveries WHERE agent='bl-sink' AND state=?").get(state) as { n: number }).n;
  const last = ids.at(-1)!, seen: number[] = [];
  let done = false;
  const watch = () => { // an arriving request: runs whenever the event loop turns
    if (done) return;
    const n = count("notified");
    if (n > 0 && n < ids.length - 1) { if (!seen.length) node.setDelivery(last, "bl-sink", "acked"); seen.push(n); }
    setImmediate(watch);
  };
  setImmediate(watch);
  await dispatchWakes(node); done = true;
  assert.ok(seen.length >= 1, "the event loop turned while the backlog was part marked");
  assert.equal(count("notified"), ids.length - 1);
  assert.equal((node.store.db.prepare("SELECT state FROM deliveries WHERE msg_id=? AND agent='bl-sink'").get(last) as { state: string }).state, "acked");
});

test("T1060: marking a batch in one statement does what setDelivery does to each row, receipts included", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-wake-set-")); t.after(() => rmSync(home, { recursive: true, force: true }));
  const node = new MbxNode(home, { host: "bench" }); t.after(() => node.close());
  for (const a of ["st-sender", "st-one", "st-set"]) node.registerAgent(a);
  const db = node.store.db, states = [["queued", null], ["delivered", null], ["delivered", "kept"], ["notified", "desktop"], ["read", null], ["read", "metadata"], ["acked", null], ["delivered", null]] as const;
  const ids = states.map(([state, note], i) => {
    const id = node.send({ from: "st-sender", to: ["st-one", "st-set"], subject: `m${i}`, body: "b", kind: "message", needs_reply: false, refs: [] }).envelope.id;
    db.prepare("UPDATE messages SET origin='peer', from_addr='st-sender@peer' WHERE id=?").run(id);
    db.prepare("UPDATE deliveries SET state=?, note=?, updated_at='2026-01-01' WHERE msg_id=?").run(state, note, id);
    return id;
  });
  db.exec("DELETE FROM receipt_outbox");
  const marked = ids.slice(0, -1); // the last one is not in the batch
  for (const id of marked) node.setDelivery(id, "st-one", "notified");
  node.store.markNotified("st-set", marked);
  const rows = (agent: string) => db.prepare("SELECT msg_id, state, note, updated_at='2026-01-01' AS untouched FROM deliveries WHERE agent=? ORDER BY msg_id").all(agent).map((r) => ({ ...r }));
  const receipts = (agent: string) => db.prepare("SELECT msg_id, host, state, note FROM receipt_outbox WHERE agent=? ORDER BY msg_id").all(agent).map((r) => ({ ...r }));
  assert.deepEqual(rows("st-set"), rows("st-one"));
  assert.deepEqual(rows("st-set").map((r) => r.state), ["notified", "notified", "notified", "notified", "read", "read", "acked", "delivered"]);
  assert.equal(receipts("st-one").length, 3, "one receipt per advanced row");
  assert.deepEqual(receipts("st-set"), receipts("st-one"));
});

test("T1123: the event loop gets a turn after every page of waiting mail, and mail read meanwhile is left alone", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-wake-pages-")); t.after(() => rmSync(home, { recursive: true, force: true }));
  const node = new MbxNode(home, { host: "bench" }); t.after(() => node.close());
  for (const a of ["pg-sender", "pg-sink"]) node.registerAgent(a);
  const n = READ_PAGE * 3 + 7, ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(node.send({ from: "pg-sender", to: ["pg-sink"], subject: `m${i}`, body: "b @someone-else", // a mention, so the pass has to read the message
    kind: "message", needs_reply: false, refs: [] }).envelope.id);
  const last = ids.at(-1)!;
  let rows = 0, worst = 0, checked = 0, done = false, acked = false;
  const count = (k: number) => { rows += k; worst = Math.max(worst, rows); };
  const wants = node.wantsWake.bind(node);
  node.wantsWake = (agent, m) => { checked++; count(1); return wants(agent, m); };
  // Full messages (rows with an envelope) read by any statement, counted between two turns of the event loop.
  const prepare = node.store.db.prepare.bind(node.store.db);
  node.store.db.prepare = ((sql: string) => {
    const s = prepare(sql);
    return new Proxy(s, { get: (o, p) => { const v = Reflect.get(o, p, o) as unknown;
      if (typeof v !== "function") return v;
      return (...a: unknown[]) => { const r = (v as (...x: unknown[]) => unknown).apply(o, a);
        count((Array.isArray(r) ? r : [r]).filter((x) => x && typeof x === "object" && "envelope" in x).length); return r; }; } });
  }) as typeof node.store.db.prepare;
  const turn = () => { rows = 0; if (!acked) { acked = true; node.setDelivery(last, "pg-sink", "acked"); } if (!done) setImmediate(turn); };
  setImmediate(turn);
  await dispatchWakes(node); done = true;
  assert.ok(acked, "the event loop ran during the pass");
  assert.ok(worst <= READ_PAGE * 2, `${worst} messages were handled without a turn`);
  assert.equal(checked, n - 1, "the message acked during the pass was not considered for a wake");
  const state = prepare("SELECT state, count(*) n FROM deliveries WHERE agent='pg-sink' GROUP BY state ORDER BY state").all().map((r) => ({ ...r }));
  assert.deepEqual(state, [{ state: "acked", n: 1 }, { state: "notified", n: n - 1 }]);
});

test("T1060: a pass never skips a message that wantsWake would wake for, and reads no ordinary mail", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-wake-may-")); t.after(() => rmSync(home, { recursive: true, force: true }));
  const node = new MbxNode(home, { host: "bench" }); t.after(() => node.close());
  for (const a of ["mw-sender", "mw-sink"]) node.registerAgent(a);
  const db = node.store.db, kinds: Kind[] = ["message", "reply", "status", "request", "task", "decision", "alert"];
  for (const kind of kinds) for (const needs_reply of [false, true]) for (const body of ["plain", "for @mw-sink", "for @someone-else"])
    node.send({ from: "mw-sender", to: ["mw-sink"], subject: `${kind} ${needs_reply} ${body}`, body, kind, needs_reply, refs: [] });
  // Envelopes without the fields the filter looks at are left to wantsWake.
  for (const strip of ["$.kind", "$.needs_reply", "$.meta.mentions", "$.meta"]) { const { envelope } = node.send({ from: "mw-sender", to: ["mw-sink"], subject: `no ${strip}`, body: "plain", kind: "message", needs_reply: false, refs: [] });
    db.prepare("UPDATE messages SET envelope=json_remove(envelope,?) WHERE id=?").run(strip, envelope.id); }
  // The envelope decides, not the kind column, should a stored row ever disagree with itself.
  const { envelope: odd } = node.send({ from: "mw-sender", to: ["mw-sink"], subject: "column differs", body: "plain", kind: "request", needs_reply: false, refs: [] });
  db.prepare("UPDATE messages SET kind='message' WHERE id=?").run(odd.id);
  const rows = db.prepare(`SELECT m.*, ${MAY_WAKE_SQL} AS may_wake FROM messages m`).all() as unknown as (Parameters<MbxNode["wantsWake"]>[1] & { may_wake: number })[];
  const skipped = rows.filter((r) => !r.may_wake);
  assert.deepEqual(skipped.filter((r) => node.wantsWake("mw-sink", r)).map((r) => r.subject), []);
  assert.equal(rows.some((r) => r.subject === "column differs" && r.may_wake && node.wantsWake("mw-sink", r)), true);
  assert.deepEqual(skipped.map((r) => r.subject).sort(), ["message false plain", "reply false plain", "status false plain"]);
});
