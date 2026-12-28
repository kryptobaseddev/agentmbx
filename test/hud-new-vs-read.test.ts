// T650: every count used to mean "unacked", including mail already read, so mail read and replied to without an ack looked
// like it came back after a restart. The status line headline now counts new mail only (queued, delivered, notified), and
// read-but-unacked mail is its own segment ("3↑ 2 read"). `unread` keeps its meaning (every unacked delivery) for existing
// readers, and both snapshots carry `new` and `read` additively. Counts stay the snapshot's own identity's only (T308 AC2).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, generateKeyPair, signData } from "../src/crypto.ts";
import { buildEnvelope, makeGrant, signEnvelope } from "../src/envelope.ts";
import { prune, pruneBatched } from "../src/retention.ts";
import { acceptSigned, makePolicy } from "../src/policy.ts";
import { Store } from "../src/store.ts";
import { MbxNode } from "../src/node.ts";
import { hudLine, hudSessionLinePath, hudSessionPath, hudSessionV2Path, hudStatus, newCount, unreadByTask, writeHud, type HudStatus } from "../src/hud.ts";
import { IdentityLeases, inspectLeaseProcess } from "../src/identity-leases.ts";
import { opencodeSidebarSchemaSource, opencodeSidebarSource } from "../src/opencode-sidebar.ts";
import { version } from "../src/version.ts";

const home = () => mkdtempSync(join(tmpdir(), "mbx-t650-"));
const claim = (n: MbxNode, name: string, sid: string, cli: string) =>
  new IdentityLeases(n.store).claim(name, { pid: process.pid, start: inspectLeaseProcess(process.pid).start!, keyFp: "aaaa-bbbb-cccc-dddd", cli, sessionId: sid });

/** drum (cli) with `fresh` new and `read` read-but-unacked messages, one acked, plus mail for another identity. */
function seeded(t: { after: (fn: () => void) => void }, cli: string, fresh: number, read: number) {
  const h = home(), n = new MbxNode(h, { host: "alpha" });
  t.after(() => { n.close(); rmSync(h, { recursive: true, force: true }); });
  n.bindSession({ agent: "drum", cli, session_id: `${cli}-sess`, pid: process.pid, session_key: "k" });
  claim(n, "drum", `${cli}-sess`, cli);
  const ids: string[] = [];
  for (let i = 0; i < fresh + read + 1; i++) ids.push(n.send({ from: "boss", to: ["drum"], subject: `m${i}`, body: "b", kind: "request", needs_reply: i === 0 }).envelope.id); // T765: work mail stays read-but-unacked
  n.markRead(ids.slice(0, read).map((id) => ({ id })), "drum"); // the first `read` messages: read, never acked
  n.ack(ids[ids.length - 1], "drum"); // one handled message
  // T308 AC2: another identity's new and read mail never reaches drum's counts
  const other = [n.send({ from: "boss", to: ["other"], subject: "x", body: "b", kind: "request" }).envelope.id, n.send({ from: "boss", to: ["other"], subject: "y", body: "b", kind: "request" }).envelope.id];
  n.markRead([{ id: other[0] }], "other");
  writeHud(n);
  const v1 = JSON.parse(readFileSync(hudSessionPath(h, cli, `${cli}-sess`), "utf8")) as HudStatus;
  const v2 = JSON.parse(readFileSync(hudSessionV2Path(h, cli, `${cli}-sess`), "utf8")) as { inbox: Record<string, number> };
  const line = readFileSync(hudSessionLinePath(h, cli, `${cli}-sess`), "utf8");
  return { n, v1, v2, line };
}

test("the snapshot splits unacked mail into new and read; unread keeps meaning every unacked delivery", (t) => {
  const { v1, v2 } = seeded(t, "claude", 3, 2);
  assert.deepEqual([v1.unread, v1.new, v1.read], [5, 3, 2], "unread = new + read; the acked message counts nowhere");
  assert.equal(v1.needs_reply, 1, "a read request still needs its reply: ↺ counts every unacked request");
  assert.deepEqual([v2.inbox.unread, v2.inbox.new, v2.inbox.read], [5, 3, 2], "status v2 carries both counts");
});

test("the status line headline is new mail only, with read-but-unacked as its own segment", (t) => {
  const { line } = seeded(t, "claude", 3, 2);
  assert.equal(line, "mbx drum 3↑ 2 read 1↺\n");
});

test("read-only mail shows only the read segment; nothing pending shows neither", (t) => {
  assert.equal(seeded(t, "claude", 0, 2).line, "mbx drum 2 read 1↺\n", "the read request still shows ↺");
  assert.equal(seeded(t, "grok", 0, 0).line, "mbx drum\n");
});

test("Kimi's alert-only line appears for new mail, not for read-but-unacked alone", (t) => {
  assert.equal(seeded(t, "kimi", 0, 2).line, "", "read-only mail leaves Kimi's own footer in place");
  assert.equal(seeded(t, "kimi", 1, 2).line, "mbx drum 1↑ 2 read 1↺\n");
});

test("a snapshot from before T650 (no new/read fields) still renders its unacked total as the headline", () => {
  const old = { schema: "mbx.status/v1", mbx_version: "0.5.35", update_available: null, identity: { name: "drum", role: null, state: "bound" },
    unread: 4, needs_reply: 0, from_owner: 0, outbox_unsent: 0, policy: [], resolved_by: "session_id" } as HudStatus;
  assert.equal(newCount(old), 4);
  assert.equal(hudLine(old), "mbx drum 4↑");
});

test("T308 AC2: hudStatus counts the named identity's own deliveries only", (t) => {
  const { n } = seeded(t, "claude", 1, 1);
  const s = hudStatus(n, { agent: "other", state: "bound", resolvedBy: "session_id" });
  assert.deepEqual([s.unread, s.new, s.read], [2, 1, 1]);
  const none = hudStatus(n, { agent: null, state: "unbound", resolvedBy: "none" });
  assert.deepEqual([none.unread, none.new, none.read], [0, 0, 0]);
});

test("the OpenCode sidebar renders the same split: headline new, a read segment, and the Inbox section line", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mbx-t650-sidebar-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "status-schema.ts"), opencodeSidebarSchemaSource());
  writeFileSync(join(dir, "agentmbx-sidebar.ts"), opencodeSidebarSource(version()));
  const mod = await import(join(dir, "agentmbx-sidebar.ts")) as { formatStatusV2: (s: unknown) => string; statusSections: (s: unknown) => { title: string; lines: string[] }[] };
  const snap = (inbox: Record<string, number>) => ({ schema: "mbx.status/v2", mbx_version: "0.5.36", identity: { name: "drum", role: "builder", state: "bound" },
    registration: { registered: true, lease: { holder_cli: "opencode", holder_session: "ses_x", verified: true } },
    inbox: { needs_reply: 1, from_owner: 0, outbox_unsent: 0, ...inbox }, harness: { cli: "opencode", session_id: "ses_x", wake_path: "plugin", policy: [] },
    cloud: { relay: { url: null, state: "unset", last_ack: null }, key_ad_expiry: null, account: null }, devices: [], project: null, resolved_by: "session_id" });
  assert.equal(mod.formatStatusV2(snap({ unread: 5, new: 3, read: 2 })), "mbx drum(builder) 3↑ 2 read 1↺");
  assert.equal(mod.formatStatusV2(snap({ unread: 2, new: 0, read: 2 })), "mbx drum(builder) 2 read 1↺", "no headline for read-only mail");
  assert.equal(mod.formatStatusV2(snap({ unread: 4 })), "mbx drum(builder) 4↑ 1↺", "a pre-T650 daemon's unread is the headline");
  const inbox = mod.statusSections(snap({ unread: 5, new: 3, read: 2 })).find((x) => x.title === "Inbox")!;
  assert.equal(inbox.lines[0], "3 new · 2 read · 1 needs reply");
});

// T918: delivery state and message changes must both invalidate the aggregate.
// In particular, counts read from a transaction must never survive its rollback.
test("HUD reuses unchanged counts but sees local and other-connection commits and rollback", t => {
  const h = home(), n = new MbxNode(h, { host: "alpha" }), writer = new Store(h);
  t.after(() => { writer.close(); n.close(); rmSync(h, { recursive: true, force: true }); });
  const prepare = n.store.db.prepare.bind(n.store.db);
  let scans = 0;
  t.mock.method(n.store.db, "prepare", (sql: string) => {
    if (sql.includes("AS delivery_state")) scans++;
    return prepare(sql);
  });
  const snapshot = (agent = "drum") => hudStatus(n, { agent, state: "bound", resolvedBy: "session_id" });
  const id = n.send({ from: "boss", to: ["drum"], subject: "request", body: "payload", kind: "request", needs_reply: true }).envelope.id;
  const first = snapshot();
  assert.equal(first.new, 1);
  first.new = 42; // the returned snapshot is not the reusable value
  assert.equal(snapshot().new, 1);
  assert.equal(scans, 1);
  assert.equal(snapshot("other").unread, 0);
  assert.equal(snapshot().needs_reply, 1);
  assert.throws(() => n.store.tx(() => {
    n.store.setDelivery(id, "drum", "read");
    assert.equal(snapshot().read, 1);
    throw new Error("undo");
  }), /undo/);
  assert.equal(snapshot().new, 1);
  writer.setDelivery(id, "drum", "read");
  assert.equal(snapshot().read, 1);
  assert.equal(snapshot().new, 0);
  n.ack(id, "drum");
  assert.equal(snapshot().unread, 0);
  assert.equal(snapshot().needs_reply, 0);
  n.send({ from: "boss", to: ["drum"], subject: "second", body: "new", kind: "request" });
  assert.equal(snapshot().new, 1);
});

// T1060: any commit on the host invalidates the counts, so a recount must not read every unread message again.
test("T1060: a recount after a commit reads only the messages it has not seen, and equals a fresh reader's count", t => {
  const h = home(), n = new MbxNode(h, { host: "alpha" }), writer = new MbxNode(h, { host: "alpha" });
  t.after(() => { writer.close(); n.close(); rmSync(h, { recursive: true, force: true }); });
  const prepare = n.store.db.prepare.bind(n.store.db);
  let messageReads = 0;
  t.mock.method(n.store.db, "prepare", (sql: string) => {
    const st = prepare(sql);
    if (/FROM messages WHERE id/.test(sql)) { // the store compiles a statement once, so count its reads, not its prepares
      const get = st.get.bind(st);
      st.get = ((...args: Parameters<typeof get>) => { messageReads++; return get(...args); }) as typeof st.get;
    }
    return st;
  });
  const view = (x: MbxNode) => ({ status: hudStatus(x, { agent: "drum", state: "bound", resolvedBy: "session_id" }), tasks: unreadByTask(x, "drum") });
  const check = (reads: number, what: string) => {
    messageReads = 0;
    const got = view(n);
    assert.equal(messageReads, reads, what);
    const fresh = new MbxNode(h, { host: "alpha" });
    try { assert.deepEqual(got, view(fresh), `${what}: same as a reader with nothing cached`); } finally { fresh.close(); }
    return got;
  };
  const send = (i: number, more: { kind?: "request"; needs_reply?: boolean } = {}) =>
    writer.send({ from: "boss", to: ["drum"], subject: `m${i}`, body: i % 5 ? "plain" : "about T123", kind: "request", ...more }).envelope.id;
  const ids = Array.from({ length: 20 }, (_, i) => send(i, { needs_reply: i % 4 === 0 }));
  const first = check(20, "the first count reads each message");
  assert.equal(first.status.needs_reply, 5); assert.equal(first.tasks[0]?.task, "T123"); assert.equal(first.tasks[0]?.unread, 4);
  writer.store.set("unrelated", "1");
  check(0, "an unrelated commit");
  writer.markRead([{ id: ids[1]! }], "drum"); writer.ack(ids[0]!, "drum");
  assert.deepEqual((({ unread, read, needs_reply }) => ({ unread, read, needs_reply }))(check(0, "a read and an ack").status), { unread: 19, read: 1, needs_reply: 4 });
  send(20, { needs_reply: true });
  assert.equal(check(1, "one new message").status.needs_reply, 5);
});

// Review of #655: after a prune and the end of its tombstone, the same id can be stored again with other content.
for (const [how, run] of [["prune", prune], ["pruneBatched", pruneBatched]] as const)
  test(`T1060: an id stored again after ${how} on another connection is counted by its new content`, t => {
    const h = home(), n = new MbxNode(h, { host: "alpha" }), other = new MbxNode(h, { host: "alpha" }), key = generateKeyPair();
    t.after(() => { other.close(); n.close(); rmSync(h, { recursive: true, force: true }); });
    n.registerAgent("drum");
    n.addApprovedPeer({ host: "sender", pubkey: key.publicKey, owner_pubkey: null, addr: "unused" }, "fixture");
    const first = buildEnvelope({ from: "out@sender", to: ["drum@alpha"], subject: "one", body: "one", needs_reply: false });
    const receive = (e: typeof first) => other.receive(signEnvelope(e, "sender", key.publicKey, key.privateKey), "sender");
    const status = () => hudStatus(n, { agent: "drum", state: "bound", resolvedBy: "session_id" });
    const later = (days: number) => ({ now: Date.now() + days * 86_400_000 });
    assert.equal(receive(first), "accepted"); assert.equal(status().needs_reply, 0);
    other.ack(first.id, "drum");
    assert.equal(run(other.store, 1, later(2)).messages, 1);
    prune(other.store, 1, later(25)); // only the tombstone goes: nothing is left to delete
    assert.equal(receive({ ...first, subject: "two", needs_reply: true }), "accepted");
    assert.equal(status().unread, 1); assert.equal(status().needs_reply, 1);
  });

test("HUD rechecks policy and owner expiry even when no database record changes", t => {
  const h = home(), owner = generateKeyPair(), session = generateKeyPair();
  writeFileSync(join(h, "owner.json"), JSON.stringify({ backend: "keychain", public_key: owner.publicKey }), { mode: 0o600 });
  const n = new MbxNode(h, { host: "alpha" });
  t.after(() => { n.close(); rmSync(h, { recursive: true, force: true }); });
  const rec = makePolicy({ level: "collaborate", agents: ["ordinary"], hosts: ["alpha"], ownerPub: owner.publicKey });
  assert.equal(acceptSigned(n.store.db, { rec, sig: signData(owner.privateKey, canonical(rec)) }, "alpha"), null);
  const grant = makeGrant(owner.publicKey, owner.privateKey, session.publicKey, "master", "alpha", ["task.assign"], 1);
  n.send({ from: "master", to: ["drum"], subject: "authorized", body: "b", kind: "task" },
    { pub: session.publicKey, priv: session.privateKey, grant });
  n.send({ from: "boss", to: ["ordinary"], subject: "ordinary", body: "b", kind: "request" });
  const snapshot = (agent: string) => hudStatus(n, { agent, state: "bound", resolvedBy: "session_id" });
  assert.equal(snapshot("drum").from_owner, 1);
  assert.deepEqual(snapshot("ordinary").policy, ["collaborate"]);
  t.mock.timers.enable({ apis: ["Date"], now: Math.max(Date.parse(grant.exp), Date.parse(rec.exp)) + 1 });
  assert.equal(snapshot("drum").from_owner, 0);
  assert.deepEqual(snapshot("ordinary").policy, []);
  assert.equal(snapshot("ordinary").new, 1);
});
