// T980: audit history must not cost a scan per message on a ledger or sent page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MbxNode } from "../src/node.ts";
import { deliveryReceipts, recipientReceipts } from "../src/receipts.ts";
import { HOT_INDEXES } from "../src/housekeeping.ts";
import { signReceipt } from "../src/remote-receipts.ts";
import { canonical, signData } from "../src/crypto.ts";
import { IdentityLeases } from "../src/identity-leases.ts";
import { makeLead, storeLead } from "../src/lead-record.ts";
import { wakeWarnings } from "../src/mcp.ts";
import { unlockOwnerKey } from "../src/owner.ts";
import { slotFor } from "../src/project-slot.ts";
import { dispatchWakes } from "../src/wake.ts";
import { writeCodexQueueStub } from "./helpers/codex-queue.ts";
import { sendLeased } from "./helpers/leased-send.ts";
import { bindWakeLease } from "./helpers/wake-lease.ts";

// Only the provider queue is a stub. Each route gets its own dispatcher pass
// so a personal wake cannot conceal a missing project wake (or vice versa).
for (const route of ["orbit-lead@alpha", "orbit"] as const) {
  test(`T868/T884: a request to ${route} reports eligibility, admission, read and ACK separately`, async (t) => {
    const home = mkdtempSync(join(tmpdir(), "mbx-office-receipts-"));
    const n = new MbxNode(home, { host: "alpha" });
    const bin = join(home, "codex"), prior = process.env.MBX_CODEX_BIN;
    t.after(() => {
      if (prior === undefined) delete process.env.MBX_CODEX_BIN; else process.env.MBX_CODEX_BIN = prior;
      n.close();
      rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    });
    writeCodexQueueStub(bin);
    process.env.MBX_CODEX_BIN = bin;
    const project = join(realpathSync(home), "orbit"), id = "54d274cc-faaa-4efe-82c2-d621fc6d80d2";
    mkdirSync(join(project, ".cleo"), { recursive: true });
    writeFileSync(join(project, ".cleo", "project-id"), id + "\n");
    const lead = "orbit-lead", session = "exact-thread";
    n.registerAgent(lead);
    n.registerAgent("sender");
    const held = bindWakeLease(n, { agent: lead, cli: "codex", session_id: session, pid: process.pid });
    const owner = unlockOwnerKey(home, "test-only-passphrase");
    const rec = makeLead({ project, agent: lead, host: n.host, ownerPub: owner.publicKey });
    storeLead(n, rec, signData(owner.privateKey, canonical(rec)));
    const request = { from: "sender", to: [route], project, subject: "review", body: "private brief", needs_reply: true };
    const address = (route === "orbit" ? slotFor(id) : lead) + "@alpha";
    const quiet = sendLeased(n, { ...request, kind: "status" });
    assert.equal(recipientReceipts(n, quiet.envelope.id, quiet.targets)[0]!.state, "live-next-prompt");
    assert.deepEqual(await dispatchWakes(n), []);
    const sent = sendLeased(n, { ...request, kind: "request" });
    const msg = sent.envelope.id;
    const receipts = recipientReceipts(n, msg, sent.targets);
    const progress = () => deliveryReceipts(n, n.message(msg)!).map(r => [r.address, r.state, r.did]);
    assert.deepEqual(progress(), [[address, "delivered", null]]);
    assert.deepEqual(receipts.map(r => [r.address, r.state]), [[address, "live-wake"]]);
    assert.match(receipts[0]!.detail, /dispatcher admission pending/);
    assert.deepEqual(wakeWarnings(receipts, sent.envelope), []);

    const wakes = await dispatchWakes(n);
    assert.deepEqual(wakes.map(w => [w.agent, w.result.ok]), [[lead, true]]);
    const queue = JSON.parse(readFileSync(bin + ".queue.json", "utf8"));
    assert.equal(queue.length, 1);
    assert.equal(queue[0].threadId, session);
    const hint = queue[0].input[0].text;
    assert.ok(hint.includes(msg));
    assert.equal(hint.includes("(project orbit)"), route === "orbit");
    assert.ok(!hint.includes("private brief"));
    assert.deepEqual(progress(), [[address, "notified", null]]);

    new IdentityLeases(n.store).withHeld(lead, held.token, () => {
      assert.equal(n.read(msg, lead).id, msg);
      n.markRead([{ id: msg }], lead);
      assert.deepEqual(progress(), [[address, "read", null]]);
      const reply = n.send({ from: lead, to: ["sender"], kind: "reply", subject: "done", body: "reviewed", reply_to: msg, thread: sent.envelope.thread });
      assert.equal(n.read(reply.envelope.id, "sender").reply_to, msg);
      n.ack(msg, lead, null, "reviewed");
    });
    assert.deepEqual(progress(), [[address, "acked", "reviewed"]]);
    const self = new IdentityLeases(n.store).withHeld(lead, held.token, () => n.send({ ...request, from: lead, kind: "request" }));
    const selfReceipts = recipientReceipts(n, self.envelope.id, self.targets);
    assert.equal(selfReceipts[0]!.state, "live-next-prompt");
    assert.match(wakeWarnings(selfReceipts, self.envelope)[0]!, /self-sent mail/);
  });
}

test("local and signed receipts seek by message after reopening an existing store", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-receipts-"));
  let reopened: MbxNode | undefined;
  t.after(() => { reopened?.close(); rmSync(home, { recursive: true, force: true }); });
  const first = new MbxNode(home, { host: "alpha" });
  const version = first.store.schemaVersion();
  const msg = first.send({ from: "sender", to: ["bass", "drum"], subject: "pair", body: "x" }).envelope.id;
  try {
    // Simulate an old store or a missing index with a surviving schema marker.
    first.store.db.exec("DROP INDEX IF EXISTS audit_peer_message");
    const add = first.store.db.prepare("INSERT INTO audit VALUES (?, 'peer_action', ?)");
    add.run("2026-01-02", JSON.stringify({ msg, recipient: "bass", did: "latest" }));
    add.run("2026-01-01", JSON.stringify({ msg, recipient: "bass", did: "previous" }));
    add.run("2026-01-03", JSON.stringify({ msg, recipient: "drum", did: "other" }));
    add.run("2026-01-04", JSON.stringify({ msg: "another", recipient: "bass", did: "unrelated" }));
    add.run("2026-01-05", "malformed");
  } finally { first.close(); }
  const n = reopened = new MbxNode(home, { host: "alpha" });
  assert.equal(n.store.schemaVersion(), version);
  const db = n.store.db, prepare = db.prepare.bind(db);
  assert.equal(prepare("SELECT count(*) n FROM audit WHERE event='peer_action'").get()!.n, 5);
  const plans: string[] = [];
  t.mock.method(db, "prepare", (sql: string) => {
    if (sql.includes("FROM audit") && sql.includes("peer_action")) {
      const rows = prepare("EXPLAIN QUERY PLAN " + sql).all(...Array(sql.split("?").length - 1).fill(msg));
      plans.push(rows.map(r => r.detail).join(" | "));
    }
    return prepare(sql);
  });
  const local = deliveryReceipts(n, n.message(msg)!);
  assert.deepEqual(local.map(r => [r.address, r.did]), [["bass@alpha", "latest"], ["drum@alpha", "other"]]);
  const signed = signReceipt(n, { seq: 1, msg_id: msg, agent: "bass", state: "acked", note: null, at: new Date().toISOString() });
  assert.equal(signed.rec.did, "latest");
  assert.equal(plans.length, 2);
  for (const plan of plans) assert.match(plan, /SEARCH audit USING INDEX audit_peer_message/);
});

test("T1156: what a recipient did is looked up by message, also once housekeeping has added its audit index", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-did-index-")), n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  for (const name of ["sender", "reader"]) n.registerAgent(name);
  for (const ix of HOT_INDEXES) n.store.db.exec(ix.sql);
  const id = n.send({ from: "sender", to: ["reader"], subject: "s", body: "b" }).envelope.id, asked: string[] = [];
  const prepare = n.store.db.prepare.bind(n.store.db);
  n.store.db.prepare = ((sql: string) => { if (/event='peer_action'/.test(sql)) asked.push(sql); return prepare(sql); }) as typeof n.store.db.prepare;
  n.ack(id, "reader", null, "done");
  n.ack(id, "reader", null, "done"); // the repeat looks for the same action first
  assert.equal(deliveryReceipts(n, n.message(id)!)[0]!.did, "done");
  assert.equal(asked.length, 2);
  for (const sql of asked) assert.match(JSON.stringify(prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...Array(sql.split("?").length - 1).fill("x"))), /audit_peer_message/);
});
