// T966: a wake pass over a backlog of delivered mail marks it notified in batches of MARK_BATCH rows per transaction.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MbxNode } from "../src/node.ts";
import { dispatchWakes, MARK_BATCH, READ_PAGE } from "../src/wake.ts";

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

test("T1123: the event loop gets a turn after every page of waiting mail, and mail read meanwhile is left alone", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-wake-pages-")); t.after(() => rmSync(home, { recursive: true, force: true }));
  const node = new MbxNode(home, { host: "bench" }); t.after(() => node.close());
  for (const a of ["pg-sender", "pg-sink"]) node.registerAgent(a);
  const n = READ_PAGE * 3 + 7, ids: string[] = [];
  for (let i = 0; i < n; i++) ids.push(node.send({ from: "pg-sender", to: ["pg-sink"], subject: `m${i}`, body: "b", kind: "message", needs_reply: false, refs: [] }).envelope.id);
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
