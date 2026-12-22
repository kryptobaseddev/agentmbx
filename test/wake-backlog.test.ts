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
