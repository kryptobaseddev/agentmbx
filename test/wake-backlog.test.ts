// T966: a wake pass over a backlog of delivered mail marks it notified in batches of MARK_BATCH rows per transaction.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MbxNode } from "../src/node.ts";
import { dispatchWakes, MARK_BATCH } from "../src/wake.ts";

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
