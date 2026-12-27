import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MbxNode } from "../src/node.ts";
import { buildEnvelope, signEnvelope } from "../src/envelope.ts";
import { Store, type DeliveryState } from "../src/store.ts";

test("a concurrent ack cannot be overwritten by a stale notification", (t) => {
  const n = new MbxNode(mkdtempSync(join(tmpdir(), "mbx-delivery-")), { host: "alpha" });
  const other = new Store(n.home);
  try {
    const id = n.send({ from: "sender", to: ["receiver"], subject: "race", body: "x" }).envelope.id;
    const prepare = n.store.db.prepare.bind(n.store.db);
    let interleaved = false;
    t.mock.method(n.store.db, "prepare", (sql: string) => {
      if (!interleaved && sql.startsWith("UPDATE deliveries SET state=")) {
        interleaved = true;
        assert.equal(other.setDelivery(id, "receiver", "acked", "handled by receiver"), true);
      }
      return prepare(sql);
    });
    assert.equal(n.setDelivery(id, "receiver", "notified", "desktop"), false);
    assert.equal(interleaved, true, "the other connection acked immediately before the notification update");
    const row = other.db.prepare("SELECT state,note FROM deliveries WHERE msg_id=? AND agent=?").get(id, "receiver");
    assert.deepEqual({ ...row }, { state: "acked", note: "handled by receiver" });
    assert.equal(n.unreadCount("receiver"), 0);
  } finally { t.mock.restoreAll(); other.close(); n.close(); }
});

test("all delivery transitions are monotonic and only successful transitions update notes", () => {
  const n = new MbxNode(mkdtempSync(join(tmpdir(), "mbx-delivery-")), { host: "alpha" });
  try {
    const id = n.send({ from: "sender", to: ["receiver"], subject: "states", body: "x" }).envelope.id;
    const states: DeliveryState[] = ["queued", "delivered", "notified", "read", "acked"];
    for (const [i, from] of states.entries()) for (const [j, to] of states.entries()) {
      n.store.db.prepare("UPDATE deliveries SET state=?,note='original',updated_at='old' WHERE msg_id=?").run(from, id);
      assert.equal(n.setDelivery(id, "receiver", to, "new"), j > i, `${from} -> ${to}`);
      const row = n.store.db.prepare("SELECT state,note,updated_at FROM deliveries WHERE msg_id=?").get(id)!;
      assert.equal(row.state, j > i ? to : from);
      assert.equal(row.note, j > i ? "new" : "original");
      assert.equal(row.updated_at === "old", j <= i);
    }
    n.store.db.prepare("UPDATE deliveries SET state='delivered',note='original' WHERE msg_id=?").run(id);
    assert.equal(n.setDelivery(id, "receiver", "read"), true);
    assert.equal(n.store.db.prepare("SELECT note FROM deliveries WHERE msg_id=?").get(id)!.note, "original");
    assert.equal(n.setDelivery(id, "another-agent", "acked"), false);
    assert.equal(n.setDelivery("missing", "receiver", "acked"), false);
  } finally { n.close(); }
});

test("batch delivery writes match the legacy loop through mixed-source replay", () => {
  const legacy = new MbxNode(mkdtempSync(join(tmpdir(), "mbx-delivery-legacy-")), { host: "alpha" });
  const batch = new MbxNode(mkdtempSync(join(tmpdir(), "mbx-delivery-batch-")), { host: "alpha" });
  const writes = [
    { agent: "aa", source: { source: "routed" as const, origin: "alias-a" } },
    { agent: "bb", source: { source: "forwarded" as const, origin: "host-b" } },
  ];
  const replay = [
    { agent: "aa", source: { source: "direct" as const, origin: "new-a" } },
    { agent: "bb", source: { source: "routed" as const, origin: "new-b" } },
    { agent: "cc" },
  ];
  const insert = (n: MbxNode) => {
    const e = signEnvelope(buildEnvelope({ from: "sender@alpha", to: ["aa", "bb"], subject: "batch", body: "x" }),
      "alpha", n.key.publicKey, n.key.privateKey);
    n.store.insertMessage(e, "local", "local", null);
    return e.id;
  };
  const rows = (n: MbxNode, id: string) => ({
    deliveries: n.store.db.prepare("SELECT agent,state FROM deliveries WHERE msg_id=? ORDER BY agent").all(id).map((row) => ({ ...row })),
    sources: n.store.db.prepare("SELECT agent,source,origin FROM delivery_sources WHERE msg_id=? ORDER BY agent").all(id).map((row) => ({ ...row })),
    visibility: n.store.db.prepare("SELECT mailbox FROM mailbox_visibility WHERE message_id=? ORDER BY mailbox").all(id).map((row) => ({ ...row })),
  });
  const legacyId = insert(legacy), batchId = insert(batch);
  try {
    for (const entry of writes) legacy.store.addDelivery(legacyId, entry.agent, "delivered", entry.source);
    batch.store.addDeliveries(batchId, writes);
    assert.deepEqual(rows(batch, batchId), rows(legacy, legacyId));

    for (const n of [legacy, batch]) {
      const id = n === legacy ? legacyId : batchId;
      n.setDelivery(id, "aa", "read");
      n.store.setDeliverySource(id, "aa", "owner-transferred", "kept-origin");
    }
    for (const entry of replay) legacy.store.addDelivery(legacyId, entry.agent, "delivered", entry.source);
    batch.store.addDeliveries(batchId, replay);
    assert.deepEqual(rows(batch, batchId), rows(legacy, legacyId));
    assert.equal(batch.store.deliverySource(batchId, "aa")?.origin, "kept-origin");
    assert.equal(batch.store.deliverySource(batchId, "bb")?.origin, "host-b");
    assert.equal(batch.store.deliverySource(batchId, "cc")?.source, "direct");
  } finally { legacy.close(); batch.close(); }
});

test("batch delivery writes chunk groups larger than SQLite's variable floor", () => {
  const n = new MbxNode(mkdtempSync(join(tmpdir(), "mbx-delivery-chunks-")), { host: "alpha" });
  try {
    const e = signEnvelope(buildEnvelope({ from: "sender@alpha", to: ["aa"], subject: "chunks", body: "x" }),
      "alpha", n.key.publicKey, n.key.privateKey);
    n.store.insertMessage(e, "local", "local", null);
    const entries = Array.from({ length: 250 }, (_, i) => ({ agent: `agent-${i}`, source: { source: "routed" as const, origin: `origin-${i}` } }));
    n.store.addDeliveries(e.id, entries);
    assert.equal(n.store.db.prepare("SELECT count(*) AS n FROM deliveries").get()!.n, 250);
    assert.equal(n.store.db.prepare("SELECT count(*) AS n FROM delivery_sources").get()!.n, 250);
    assert.equal(n.store.deliverySource(e.id, "agent-249")?.origin, "origin-249");
    n.store.addDeliveries(e.id, entries);
    assert.equal(n.store.db.prepare("SELECT count(*) AS n FROM deliveries").get()!.n, 250);
    assert.equal(n.store.db.prepare("SELECT count(*) AS n FROM delivery_sources").get()!.n, 250);
  } finally { n.close(); }
});

test("a duplicate group send adds no delivery or source rows", () => {
  const n = new MbxNode(mkdtempSync(join(tmpdir(), "mbx-delivery-duplicate-")), { host: "alpha" });
  try {
    n.registerAgent("aa"); n.registerAgent("bb");
    const draft = { from: "sender", to: ["aa", "bb"], subject: "duplicate group", body: "x" };
    const sent = n.send(draft, undefined, undefined, undefined, undefined, { key: "group-key" });
    assert.throws(() => n.send(draft, undefined, undefined, undefined, undefined, { key: "group-key" }),
      (error: unknown) => (error as { code?: string; id?: string }).code === "IDEMPOTENT_DUPLICATE"
        && (error as { id?: string }).id === sent.envelope.id);
    assert.equal(n.store.db.prepare("SELECT count(*) AS n FROM messages").get()!.n, 1);
    assert.equal(n.store.db.prepare("SELECT count(*) AS n FROM deliveries").get()!.n, 2);
    assert.equal(n.store.db.prepare("SELECT count(*) AS n FROM delivery_sources").get()!.n, 2);
  } finally { n.close(); }
});

test("a source-write failure rolls back the whole group send", (t) => {
  const n = new MbxNode(mkdtempSync(join(tmpdir(), "mbx-delivery-atomic-")), { host: "alpha" });
  try {
    n.registerAgent("aa"); n.registerAgent("bb");
    const prepare = n.store.db.prepare.bind(n.store.db);
    let injected = false;
    t.mock.method(n.store.db, "prepare", (sql: string) => {
      if (!injected && sql.startsWith("INSERT OR REPLACE INTO delivery_sources")) {
        injected = true;
        throw new Error("injected source-write failure");
      }
      return prepare(sql);
    });
    assert.throws(() => n.send({ from: "sender", to: ["aa", "bb"], subject: "atomic group", body: "x" }), /injected source-write failure/);
    assert.equal(injected, true);
    for (const table of ["messages", "deliveries", "delivery_sources", "mailbox_visibility"])
      assert.equal(n.store.db.prepare(`SELECT count(*) AS n FROM ${table}`).get()!.n, 0, table);
  } finally { t.mock.restoreAll(); n.close(); }
});
