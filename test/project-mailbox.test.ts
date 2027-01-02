// T493 slice 1: the project mailbox registry, the bare-name rewrite, and the guards that keep a project slot out of every place that
// lists mailbox names. AC1 (one durable project delivery), the enumeration contract, and the deliveries-query ratchet.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, fingerprint, generateKeyPair, signData } from "../src/crypto.ts";
import { createOwnerKey, unlockOwnerKey } from "../src/owner.ts";
import { strandedMail } from "../src/doctor.ts";
import { checkAuthority, verifyEnvelope, type Envelope } from "../src/envelope.ts";
import { IdentityLeases, inspectLeaseProcess } from "../src/identity-leases.ts";
import { randomUUID } from "node:crypto";
import { applyForward, buildForward, moveUnread, pruneCandidates } from "../src/identity-cleanup.ts";
import { listIdentityStatus } from "../src/identity-status.ts";
import { makeLead, makeLeadRevocation, revokeLead, storeLead } from "../src/lead-record.ts";
import { MbxNode } from "../src/node.ts";
import { officeLine, officeView } from "../src/project-ledger.ts";
import { allocateProjectMailbox, aliasFor, projectMailboxByAlias, projectMailboxBySlot, projectReader, reservedByProjectMailbox, rewriteProjectAliases } from "../src/project-mailbox.ts";
import { SLOT_GLOB, isSlotName, notSlot, slotFor } from "../src/project-slot.ts";
import { mailboxLiveness, recipientReceipts } from "../src/receipts.ts";
import { escalateUnheldMail, returnNeverClaimed } from "../src/stranded.ts";
import { loadSyncSnapshot } from "../src/sync-daemon.ts";
import { dispatchWakes } from "../src/wake.ts";

const CLEO_ID = "071b70b3-551d-44bb-b993-1e84bfa2fe09";
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));

/** A host with an owner it trusts, a project folder with a commented .cleo/project-id, and the legacy alias that used to catch the bare name. */
function world(t: TestContext, o: { folder?: string; cleo?: boolean } = {}) {
  const n = new MbxNode(tmp("mbx-pm-"), { host: "testhost", bind: "127.0.0.1", port: 0 });
  createOwnerKey(n.home, "test-only-passphrase");
  const owner = unlockOwnerKey(n.home, "test-only-passphrase");
  t.after(() => { try { n.close(); } catch { /* reopened and closed by the test */ } rmSync(n.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const dir = join(n.home, o.folder ?? "agentmbx");
  mkdirSync(dir, { recursive: true });
  if (o.cleo !== false) { mkdirSync(join(dir, ".cleo"), { recursive: true }); writeFileSync(join(dir, ".cleo", "project-id"), `# CLEO project id: write once, commit it\n${CLEO_ID}\n`); }
  const folder = realpathSync(dir);
  for (const name of ["agentmbx-lead", "agentmbx-builder"]) n.registerAgent(name);
  n.store.set("alias:agentmbx", "agentmbx-lead"); // the legacy forward that used to catch the bare project name
  const sign = (rec: unknown) => signData(owner.privateKey, canonical(rec));
  const draft = (to: string[], extra: Record<string, unknown> = {}) => ({ from: "agentmbx-builder", to, subject: "for the project", body: "please look", kind: "message" as const, ...extra });
  const lead = (agent = "agentmbx-lead", now?: Date) => { const rec = makeLead({ project: folder, agent, host: n.host, ownerPub: owner.publicKey, now }); return storeLead(n, rec, sign(rec)); };
  /** A lease held on its own pid: the persona on this process, a second persona on its parent, as two separate CLIs would be. */
  const hold = (name: string, sid: string, pid = process.pid) => new IdentityLeases(n.store).claim(name, { pid, start: inspectLeaseProcess(pid).start!, keyFp: fingerprint(generateKeyPair().publicKey), cli: "claude", sessionId: sid });
  const deliveriesOf = (id: string) => n.store.db.prepare("SELECT agent,state FROM deliveries WHERE msg_id=? ORDER BY agent").all(id).map((r) => ({ ...r })) as { agent: string; state: string }[];
  return { n, owner, folder, sign, draft, lead, hold, deliveriesOf };
}

test("T1126: batched task search shares project names only within a lookup and rechecks the project lead", t => {
  const w = world(t);
  allocateProjectMailbox(w.n, w.folder);
  w.lead();
  const lead = "agentmbx-lead";
  const office = w.n.send(w.draft(["agentmbx"], { body: "T21", project_key: CLEO_ID })).envelope.id;
  const direct = w.n.send(w.draft([lead], { body: "T22", project_key: CLEO_ID })).envelope.id;
  w.n.send(w.draft([lead], { body: "T23", project_key: "other" }));
  w.n.send(w.draft(["agentmbx-builder"], { body: "T24", project_key: CLEO_ID }));
  const named = w.n.send(w.draft([lead], { subject: "late-team T31, late-team T32", project_key: "other" })).envelope.id;
  const lease = w.hold(lead, "lead-search");
  const ls = new IdentityLeases(w.n.store);
  const search = (tasks: string[], project = w.folder) => ls.withHeldRead(lead, lease.token, () =>
    w.n.searchTasks(tasks, lead, project).results.map(r => r.message?.id ?? null));
  const names: string[] = [];
  const scan = t.mock.method(w.n, "knownProjects", () => names.slice());
  assert.deepEqual(search(["T21", "T22", "T23", "T24", "T25"]), [office, direct, null, null, null]);
  assert.equal(scan.mock.callCount(), 0, "stored scopes and misses require no project scan");
  w.lead("agentmbx-builder", new Date(Date.now() + 2000));
  assert.deepEqual(search(["T21", "T22"]), [null, direct]);

  const tasks = Array.from({ length: 10 }, (_, i) => "T" + (31 + i));
  assert.deepEqual(search(tasks, "late-team"), Array(10).fill(null));
  assert.equal(scan.mock.callCount(), 1);
  names.push("late-team");
  assert.deepEqual(search(tasks, "late-team"), [named, named, ...Array(8).fill(null)]);
  assert.equal(scan.mock.callCount(), 2);
  assert.equal(w.n.taskThreads("T31", lead, { project: "late-team" }).threads.length, 1);
});

// ── AC1 ─────────────────────────────────────────────────────────────────────────────────────────────────────

test("T493 AC1: mail to the bare project name is one durable delivery to the project mailbox, not to the legacy alias target", async (t) => {
  const w = world(t);
  const { mailbox, created } = allocateProjectMailbox(w.n, w.folder);
  assert.equal(created, true);
  assert.equal(mailbox.alias, "agentmbx"); assert.equal(mailbox.key, CLEO_ID); assert.equal(mailbox.slot, slotFor(CLEO_ID)); assert.equal(mailbox.home_host, "testhost");
  assert.match(mailbox.slot, /^pm-[0-9a-f]{32}$/);

  const r = w.n.send(w.draft(["agentmbx"]));
  assert.deepEqual(r.local, [mailbox.slot]);
  assert.deepEqual(r.envelope.to, [mailbox.slot], "the signed envelope names the destination that is used");
  assert.equal(verifyEnvelope(r.envelope, w.n.key.publicKey), true);
  assert.ok(r.warnings.some((x) => /project mailbox/.test(x)), "the sender is told");
  assert.equal(r.warnings.some((x) => /not a known agent/.test(x)), false, "an allocated slot is a known mailbox");
  assert.equal((w.n.store.db.prepare("SELECT count(*) n FROM messages").get() as { n: number }).n, 1);
  assert.deepEqual(w.deliveriesOf(r.envelope.id), [{ agent: mailbox.slot, state: "delivered" }], "one delivery, to the slot, none to the legacy target or to an agent named agentmbx");
  assert.equal(w.n.unreadCount("agentmbx-lead"), 0); assert.equal(w.n.unreadCount("agentmbx"), 0);
  for (const sql of ["SELECT 1 FROM agents WHERE name=?", "SELECT 1 FROM identities WHERE name=?", "SELECT 1 FROM identity_leases WHERE name=?"])
    assert.equal(w.n.store.db.prepare(sql).get(mailbox.slot), undefined, sql);

  // The explicit local spelling is the same destination, and the two spellings collapse to one recipient.
  const again = w.n.send(w.draft(["agentmbx@testhost", "agentmbx"]));
  assert.deepEqual(again.envelope.to, [mailbox.slot]); assert.deepEqual(w.deliveriesOf(again.envelope.id), [{ agent: mailbox.slot, state: "delivered" }]);
  // Direct mail to the persona is untouched.
  const direct = w.n.send(w.draft(["agentmbx-lead"]));
  assert.deepEqual(w.deliveriesOf(direct.envelope.id), [{ agent: "agentmbx-lead", state: "delivered" }]);

  // It is durable: a restart keeps the registry row, the alias and the unread delivery.
  const home = w.n.home; w.n.close();
  const reopened = new MbxNode(home, { host: "testhost", bind: "127.0.0.1", port: 0 });
  t.after(() => reopened.close());
  assert.equal(projectMailboxByAlias(reopened.store, "agentmbx")?.slot, mailbox.slot);
  assert.equal((reopened.store.db.prepare("SELECT count(*) n FROM deliveries WHERE agent=? AND state<>'acked'").get(mailbox.slot) as { n: number }).n, 2);
});

for (const end of ["revoked", "expired"]) test(`T562: a ${end} replacement never restores the old project mailbox reader`, t => {
  const w = world(t), now = Date.now();
  w.lead("agentmbx-lead", new Date(now - 1000));
  const rec = makeLead({ project: w.folder, agent: "replacement", host: w.n.host, ownerPub: w.owner.publicKey, now: new Date(now), ttlMs: 1000 });
  storeLead(w.n, rec, w.sign(rec));
  const box = allocateProjectMailbox(w.n, w.folder).mailbox;
  assert.equal(projectReader(w.n, box.slot, new Date(now))?.lead?.id, rec.id);
  const mail = w.n.send(w.draft(["agentmbx"]));
  const before = w.deliveriesOf(mail.envelope.id);
  if (end === "revoked") { const rev = makeLeadRevocation(rec.id, w.owner.publicKey, new Date(now)); revokeLead(w.n, rev, w.sign(rev)); }
  const at = new Date(now + (end === "revoked" ? 500 : 1000));
  assert.equal(projectReader(w.n, box.slot, at)?.lead, null);
  assert.deepEqual(w.deliveriesOf(mail.envelope.id), before, "project mail remains queued, never ACKed or moved by head expiry/revocation");
  const fresh = w.lead("agentmbx-lead", new Date(now + 2000));
  assert.equal(projectReader(w.n, box.slot, new Date(now + 2000))?.lead?.id, fresh.id);
});

test("T493 AC1: an owner-signed send to the bare name is rewritten before the owner signs, and its bytes still verify", async (t) => {
  const w = world(t);
  const { mailbox } = allocateProjectMailbox(w.n, w.folder);
  const r = await w.n.sendAsOwner({ ...w.draft(["agentmbx"]), from: "owner" }, async (payload) => ({ sig: signData(w.owner.privateKey, payload) }));
  assert.deepEqual(r.envelope.to, [mailbox.slot]);
  assert.equal(verifyEnvelope(r.envelope, w.n.key.publicKey), true);
  const auth = checkAuthority(r.envelope, w.owner.publicKey, new Set());
  assert.equal(auth.ok, true, auth.ok ? "" : auth.reason);
  assert.deepEqual(w.deliveriesOf(r.envelope.id), [{ agent: mailbox.slot, state: "delivered" }]);
});

test("T493 AC1: a bare name with no allocated project mailbox behaves exactly as before", (t) => {
  const w = world(t);
  const r = w.n.send(w.draft(["agentmbx"]));
  assert.deepEqual(r.envelope.to, ["agentmbx"]);
  assert.deepEqual(w.deliveriesOf(r.envelope.id), [{ agent: "agentmbx-lead", state: "delivered" }], "the legacy alias still catches it until a project mailbox exists");
  const other = w.n.send(w.draft(["some-other-project"]));
  assert.deepEqual(other.local, ["some-other-project"]);
  assert.ok(other.warnings.some((x) => /not a known agent/.test(x)));
});

test("T493 AC1: only an allocated alias is rewritten; broadcast, role, owner and lead tokens and other hosts pass through", (t) => {
  const w = world(t);
  allocateProjectMailbox(w.n, w.folder);
  const slot = slotFor(CLEO_ID);
  const rw = (to: string[]) => rewriteProjectAliases(w.n, to).to;
  assert.deepEqual(rw(["*", "owner", "lead", "role:lead", "role:builder", "agentmbx-lead", "agentmbx@otherhost", "agentmbx-builder@testhost"]),
    ["*", "owner", "lead", "role:lead", "role:builder", "agentmbx-lead", "agentmbx@otherhost", "agentmbx-builder@testhost"]);
  assert.deepEqual(rw(["agentmbx", "agentmbx-lead"]), [slot, "agentmbx-lead"]);
  assert.deepEqual(rw(["agentmbx-lead", "agentmbx@testhost", "agentmbx"]), ["agentmbx-lead", slot]);
  // A live mailbox of the same name is called out; it does not receive the mail.
  w.n.registerAgent("agentmbx"); w.hold("agentmbx", "legacy-session");
  const note = rewriteProjectAliases(w.n, ["agentmbx"]).notes[0] ?? "";
  assert.match(note, /live mailbox of the same name exists/);
});

test("T806: a reply to a live persona named like the project mailbox reaches that persona; new mail to the bare name still goes to the project", (t) => {
  const w = world(t);
  const { mailbox } = allocateProjectMailbox(w.n, w.folder);
  w.n.store.db.prepare("DELETE FROM kv WHERE k='alias:agentmbx'").run(); // a live persona of this name is not a forward
  w.n.registerAgent("agentmbx"); w.hold("agentmbx", "persona-session");
  const asked = w.n.send({ from: "agentmbx", to: ["agentmbx-builder"], subject: "proof", body: "answer me", kind: "request" });
  assert.equal(asked.envelope.from, "agentmbx@testhost");
  // mbx_reply answers m.from_addr; a CLI reply may name the bare name. Both reach the persona that asked.
  for (const to of [["agentmbx@testhost"], ["agentmbx"]]) {
    const r = w.n.send(w.draft(to, { kind: "reply", reply_to: asked.envelope.id, thread: asked.envelope.thread }));
    assert.deepEqual(r.envelope.to, ["agentmbx@testhost"], `reply to ${to[0]} names the persona in the signed envelope`);
    assert.deepEqual(w.deliveriesOf(r.envelope.id).map((d) => d.agent), ["agentmbx"], "delivered to the persona, not the project slot");
  }
  // Without reply_to, the bare name and name@this-host keep their T493 meaning: the project mailbox.
  assert.deepEqual(w.n.send(w.draft(["agentmbx"])).envelope.to, [mailbox.slot]);
  assert.deepEqual(w.n.send(w.draft(["agentmbx@testhost"])).envelope.to, [mailbox.slot]);
  // A reply to a message from someone else does not open the exemption for the alias.
  const other = w.n.send({ from: "agentmbx-lead", to: ["agentmbx-builder"], subject: "x", body: "y", kind: "message" });
  assert.deepEqual(w.n.send(w.draft(["agentmbx"], { reply_to: other.envelope.id })).envelope.to, [mailbox.slot]);
  // A reply_to the sender cannot see grants nothing.
  const hidden = w.n.send({ from: "agentmbx", to: ["agentmbx-lead"], subject: "private", body: "z", kind: "message" });
  assert.deepEqual(w.n.send(w.draft(["agentmbx"], { reply_to: hidden.envelope.id })).envelope.to, [mailbox.slot]);
});

// ── allocation and names ────────────────────────────────────────────────────────────────────────────────────

test("T493: allocation is idempotent, keeps the first alias and home host, and one CLEO project is one mailbox from every checkout", (t) => {
  const w = world(t);
  const first = allocateProjectMailbox(w.n, w.folder);
  const second = allocateProjectMailbox(w.n, w.folder);
  assert.equal(second.created, false); assert.deepEqual({ ...second.mailbox }, { ...first.mailbox });
  const clone = join(w.n.home, "agentmbx-clone", "deep"); mkdirSync(join(w.n.home, "agentmbx-clone", ".cleo"), { recursive: true });
  writeFileSync(join(w.n.home, "agentmbx-clone", ".cleo", "project-id"), `${CLEO_ID}\n`); mkdirSync(clone, { recursive: true });
  const fromClone = allocateProjectMailbox(w.n, realpathSync(clone));
  assert.equal(fromClone.created, false); assert.equal(fromClone.mailbox.slot, first.mailbox.slot); assert.equal(fromClone.mailbox.alias, "agentmbx");
  assert.equal((w.n.store.db.prepare("SELECT count(*) n FROM project_mailboxes").get() as { n: number }).n, 1);
  const audits = w.n.store.db.prepare("SELECT count(*) n FROM audit WHERE event='project_mailbox.allocated'").get() as { n: number };
  assert.equal(audits.n, 1);
});

test("T493: a folder without a CLEO id is keyed by its path; another project cannot take a name that is already a project's", (t) => {
  const w = world(t);
  allocateProjectMailbox(w.n, w.folder);
  const plain = join(w.n.home, "elsewhere", "agentmbx"); mkdirSync(plain, { recursive: true });
  const dup = allocateProjectMailbox(w.n, realpathSync(plain));
  assert.equal(dup.created, true); assert.equal(dup.mailbox.source, "folder"); assert.equal(dup.mailbox.key, realpathSync(plain));
  assert.equal(dup.mailbox.alias, null);
  assert.ok(dup.warnings.some((x) => /already names another project's mailbox/.test(x)));
  assert.notEqual(dup.mailbox.slot, slotFor(CLEO_ID));
  assert.equal(projectMailboxByAlias(w.n.store, "agentmbx")?.key, CLEO_ID, "the first project keeps the name");
});

test("T493: folder names become mailbox aliases; unusable and reserved names get none", () => {
  assert.equal(aliasFor("/x/Agent MBX_v2", null), "agent-mbx-v2");
  assert.equal(aliasFor("/x/ok-name", "/x/other-root"), "other-root", "the project root names it, not a subfolder");
  assert.equal(aliasFor("/x/!!!", null), null);
  assert.equal(aliasFor("/x/a", null), null, "one character is below the mailbox name minimum");
  assert.equal(aliasFor("/x/owner", null), null); assert.equal(aliasFor("/x/lead", null), null);
  assert.equal(aliasFor(`/x/${"a".repeat(80)}`, null)?.length, 40);
});

const SLOT_OWNERS: Record<string, (n: MbxNode, slot: string) => void> = {
  "an agents row": (n, slot) => { n.store.db.prepare("INSERT INTO agents (name,host) VALUES (?,?)").run(slot, n.host); },
  "an identity": (n, slot) => { n.store.db.prepare("INSERT INTO identities (name,role,registered_at) VALUES (?,?,?)").run(slot, "builder", new Date().toISOString()); },
  "a lease": (n, slot) => { n.store.db.prepare("INSERT INTO identity_leases (name,token,holder_pid,holder_start,key_fp,cli,session_id,claimed_at,heartbeat_at,idle_ttl) VALUES (?,?,?,?,?,?,?,?,?,?)").run(slot, "t", 1, "s", "fp", "claude", "sid", 1, 1, 1); },
  "mail already delivered under the name": (n, slot) => { n.send({ from: "agentmbx-builder", to: ["agentmbx-lead"], subject: "x", body: "y", kind: "message" }); n.store.addDelivery((n.store.db.prepare("SELECT id FROM messages LIMIT 1").get() as { id: string }).id, slot); },
  "a rename alias": (n, slot) => { n.store.set(`alias:${slot}`, "agentmbx-lead"); },
};
for (const [owner, give] of Object.entries(SLOT_OWNERS)) test(`T493: allocation refuses a slot name that already belongs to ${owner}`, (t) => {
  const w = world(t);
  const slot = slotFor(CLEO_ID);
  give(w.n, slot);
  assert.throws(() => allocateProjectMailbox(w.n, w.folder), /refusing to allocate over it/);
  assert.equal(projectMailboxBySlot(w.n.store, slot), undefined);
});

test("T493: slot-shaped names and an allocated project's bare name are reserved for the project mailbox", (t) => {
  const w = world(t);
  assert.equal(reservedByProjectMailbox(w.n.store, "agentmbx"), false, "nothing allocated yet");
  allocateProjectMailbox(w.n, w.folder);
  assert.equal(reservedByProjectMailbox(w.n.store, "agentmbx"), true);
  assert.equal(reservedByProjectMailbox(w.n.store, "agentmbx-lead"), false);
  assert.equal(reservedByProjectMailbox(w.n.store, "pm-" + "a".repeat(32)), true, "any slot shape, allocated or not");
  assert.equal(isSlotName("pm-" + "a".repeat(31)), false); assert.equal(isSlotName("pm-" + "a".repeat(33)), false); assert.equal(isSlotName("pm-" + "A".repeat(32)), false); assert.equal(isSlotName("xpm-" + "a".repeat(32)), false);
  assert.equal(slotFor(CLEO_ID).length, 35);
});

test("T493: the slot guard excludes exactly the slot shape in SQL", (t) => {
  const w = world(t);
  const slot = slotFor(CLEO_ID);
  const rows = (names: string[]) => w.n.store.db.prepare(`SELECT value v FROM json_each(?) WHERE ${notSlot("value")}`).all(JSON.stringify(names)).map((r) => (r as { v: string }).v);
  assert.deepEqual(rows([slot, "agentmbx-lead", "pm-short", "pm-" + "g".repeat(32), "pm-" + "a".repeat(33)]), ["agentmbx-lead", "pm-short", "pm-" + "g".repeat(32), "pm-" + "a".repeat(33)]);
  assert.match(SLOT_GLOB, /^pm-(\[0-9a-f\]){32}$/);
});

// ── the reader ──────────────────────────────────────────────────────────────────────────────────────────────

test("T493: a project mailbox is live exactly when the project's current lead on this host is", (t) => {
  const w = world(t);
  const { mailbox } = allocateProjectMailbox(w.n, w.folder);
  const none = mailboxLiveness(w.n, mailbox.slot);
  assert.equal(none.live, false); assert.match(none.detail, /project mailbox agentmbx: no owner-designated lead/);
  assert.equal(projectReader(w.n, mailbox.slot)?.lead, null);
  const l = w.lead();
  assert.equal(projectReader(w.n, mailbox.slot)?.lead?.id, l.id);
  assert.equal(mailboxLiveness(w.n, mailbox.slot).live, false, "designated but nobody holds the lead's mailbox");
  w.hold("agentmbx-lead", "lead-session");
  const live = mailboxLiveness(w.n, mailbox.slot);
  assert.equal(live.live, true); assert.match(live.detail, /project mailbox agentmbx, read by its lead agentmbx-lead: held by claude session/);
  const rv = makeLeadRevocation(l.id, w.owner.publicKey); revokeLead(w.n, rv, w.sign(rv));
  assert.equal(mailboxLiveness(w.n, mailbox.slot).live, false, "a revoked lead reads nothing");
  assert.equal(mailboxLiveness(w.n, slotFor("not-allocated")).live, false);
});

test("T493: a lead record designated for another host does not make the home mailbox live here", (t) => {
  const w = world(t);
  const { mailbox } = allocateProjectMailbox(w.n, w.folder);
  const rec = makeLead({ project: w.folder, agent: "agentmbx-lead", host: "elsewhere", ownerPub: w.owner.publicKey });
  storeLead(w.n, rec, w.sign(rec));
  w.hold("agentmbx-lead", "lead-session");
  assert.equal(projectReader(w.n, mailbox.slot)?.lead, null);
  assert.equal(mailboxLiveness(w.n, mailbox.slot).live, false);
});

// ── slice 2: allocation on lead set, the lease-fenced read scope, replacement, send-time receipts ─────────────

test("T493: a lead set on this host allocates the project mailbox once; one for another host does not; a refusal leaves no lead behind", (t) => {
  const w = world(t);
  assert.equal(projectMailboxByAlias(w.n.store, "agentmbx"), undefined);
  w.lead();
  const box = projectMailboxByAlias(w.n.store, "agentmbx")!;
  assert.equal(box.home_host, "testhost"); assert.equal(box.key, CLEO_ID);
  w.lead("agentmbx-builder", new Date(Date.now() + 1000)); // a replacement lead
  const count = () => (w.n.store.db.prepare("SELECT count(*) n FROM project_mailboxes").get() as { n: number }).n;
  assert.equal(count(), 1); assert.deepEqual({ ...projectMailboxByAlias(w.n.store, "agentmbx")! }, { ...box });

  const other = join(w.n.home, "other-proj"); mkdirSync(other, { recursive: true });
  const farRec = makeLead({ project: realpathSync(other), agent: "agentmbx-lead", host: "elsewhere", ownerPub: w.owner.publicKey });
  storeLead(w.n, farRec, w.sign(farRec));
  assert.equal(count(), 1, "the lead of another host's project does not make this host its home");

  const third = join(w.n.home, "third"); mkdirSync(join(third, ".cleo"), { recursive: true }); writeFileSync(join(third, ".cleo", "project-id"), "third-project-id-0123\n");
  w.n.store.db.prepare("INSERT INTO identities (name,role,registered_at) VALUES (?,?,?)").run(slotFor("third-project-id-0123"), "builder", new Date().toISOString());
  const rec = makeLead({ project: realpathSync(third), agent: "agentmbx-lead", host: "testhost", ownerPub: w.owner.publicKey });
  assert.throws(() => storeLead(w.n, rec, w.sign(rec)), /refusing to allocate over it/);
  assert.equal(w.n.store.db.prepare("SELECT 1 FROM project_leads WHERE id=?").get(rec.id), undefined, "no half-designated lead");
  assert.equal(count(), 1);
});

test("T493: only the project's current lead, inside its own held lease, can read the project mailbox", (t) => {
  const w = world(t);
  const { mailbox } = allocateProjectMailbox(w.n, w.folder);
  w.lead();
  const sent = w.n.send(w.draft(["agentmbx"]));
  const leadLease = w.hold("agentmbx-lead", "lead-s", process.ppid), memberLease = w.hold("agentmbx-builder", "member-s");
  const ls = new IdentityLeases(w.n.store);
  const asLead = <T>(fn: () => T) => ls.withHeldRead("agentmbx-lead", leadLease.token, fn);
  const asMember = <T>(fn: () => T) => ls.withHeldRead("agentmbx-builder", memberLease.token, fn);

  assert.deepEqual(w.n.readableSlots("agentmbx-lead"), [], "outside any lease scope (a shell --as, a hook) it reads nothing");
  assert.equal(w.n.canSee(w.n.message(sent.envelope.id) as never, "agentmbx-lead"), false);
  assert.equal(w.n.projectInboxes("agentmbx-lead").length, 0);
  assert.deepEqual(asLead(() => w.n.readableSlots("agentmbx-lead")), [mailbox.slot]);
  assert.equal(asLead(() => w.n.projectInboxes("agentmbx-lead")[0]?.messages.map((m) => m.id).join()), sent.envelope.id);
  assert.equal(asLead(() => w.n.canSee(w.n.message(sent.envelope.id, "agentmbx-lead") as never, "agentmbx-lead")), true);
  assert.deepEqual(asMember(() => w.n.readableSlots("agentmbx-builder")), [], "a member that is not the lead");
  assert.deepEqual(asMember(() => w.n.readableSlots("agentmbx-lead")), [], "the lead's name asked for inside someone else's scope");
  assert.equal(asMember(() => w.n.message(sent.envelope.id, "agentmbx-lead")), undefined);
  assert.throws(() => asMember(() => w.n.read(sent.envelope.id, "agentmbx-lead")), /no message/);
  assert.equal(asLead(() => w.n.search("for the project", 5, "agentmbx-lead")).length, 1);
  assert.equal(asMember(() => w.n.search("for the project", 5, "agentmbx-builder")).length, 1, "the author finds their own sent mail, as before");
});

test("T493 AC3: a replaced lead loses read and ack at once, even with its old lease token; the new lead inherits the same delivery with no forward", (t) => {
  const w = world(t);
  const { mailbox } = allocateProjectMailbox(w.n, w.folder);
  w.n.registerAgent("agentmbx-second");
  w.lead("agentmbx-lead");
  const sent = w.n.send(w.draft(["agentmbx"]));
  const a = w.hold("agentmbx-lead", "a-session", process.ppid), b = w.hold("agentmbx-second", "b-session");
  const ls = new IdentityLeases(w.n.store);
  const asA = <T>(fn: () => T) => ls.withHeld("agentmbx-lead", a.token, fn);
  const asB = <T>(fn: () => T) => ls.withHeld("agentmbx-second", b.token, fn);
  assert.equal(asA(() => w.n.read(sent.envelope.id, "agentmbx-lead").id), sent.envelope.id, "the first lead can read it");
  assert.equal(asB(() => w.n.projectInboxes("agentmbx-second").length), 0, "and the second persona cannot");

  w.lead("agentmbx-second", new Date(Date.now() + 2000)); // the owner designates a different persona
  assert.throws(() => asA(() => w.n.read(sent.envelope.id, "agentmbx-lead")), /no message/);
  assert.throws(() => asA(() => w.n.ack(sent.envelope.id, "agentmbx-lead")), /no message/);
  assert.throws(() => asA(() => w.n.ack(sent.envelope.id, "agentmbx-lead", null, undefined, { project: "agentmbx" })), /no message/);
  assert.deepEqual(asA(() => w.n.readableSlots("agentmbx-lead")), []);
  assert.equal(asB(() => w.n.read(sent.envelope.id, "agentmbx-second").id), sent.envelope.id, "the new lead sees the same message");
  assert.equal(asB(() => w.n.projectInboxes("agentmbx-second")[0]?.unread), 1);
  assert.equal((w.n.store.db.prepare("SELECT count(*) n FROM deliveries WHERE msg_id=?").get(sent.envelope.id) as { n: number }).n, 1, "no new delivery");
  assert.equal((w.n.store.db.prepare("SELECT count(*) n FROM messages").get() as { n: number }).n, 1, "no new body");
  assert.equal((w.n.store.db.prepare("SELECT count(*) n FROM audit WHERE event LIKE '%forward%'").get() as { n: number }).n, 0);
  asB(() => w.n.ack(sent.envelope.id, "agentmbx-second"));
  assert.deepEqual(w.deliveriesOf(sent.envelope.id), [{ agent: mailbox.slot, state: "acked" }]);

  // A stale lease token is refused by the lease itself, whatever the lead record says.
  w.lead("agentmbx-lead", new Date(Date.now() + 4000)); // the first persona is the lead again
  assert.equal(ls.release("agentmbx-lead", a.token), true);
  assert.throws(() => asA(() => w.n.readableSlots("agentmbx-lead")), (e: Error & { code?: string }) => typeof e.code === "string");
});

test("T493: reading and acknowledging a project copy takes the lead's lease scope, a project copy that exists, and keeps the personal copy first", (t) => {
  const w = world(t);
  const { mailbox } = allocateProjectMailbox(w.n, w.folder);
  w.lead();
  const ls = new IdentityLeases(w.n.store);
  const leadLease = w.hold("agentmbx-lead", "lead-s", process.ppid), authorLease = w.hold("agentmbx-builder", "author-s");
  const asLead = <T>(fn: () => T) => ls.withHeld("agentmbx-lead", leadLease.token, fn);
  const asAuthor = <T>(fn: () => T) => ls.withHeld("agentmbx-builder", authorLease.token, fn);
  const state = (id: string, agent: string) => (w.n.store.db.prepare("SELECT state FROM deliveries WHERE msg_id=? AND agent=?").get(id, agent) as { state: string } | undefined)?.state;

  // The AUTHOR can see what it sent, but that is not the lead's mailbox: naming the project does not let it acknowledge the project's copy.
  const project = w.n.send(w.draft(["agentmbx"]));
  assert.throws(() => asAuthor(() => w.n.ack(project.envelope.id, "agentmbx-builder", null, undefined, { project: "agentmbx" })), /no message/);
  assert.throws(() => asAuthor(() => w.n.ack(project.envelope.id, "agentmbx-builder")), /not delivered to agentmbx-builder/);
  assert.equal(state(project.envelope.id, mailbox.slot), "delivered", "untouched");

  // A message that never reached the project mailbox has no project copy to acknowledge, however the lead names it.
  const personalOnly = w.n.send(w.draft(["agentmbx-lead"]));
  assert.throws(() => asLead(() => w.n.ack(personalOnly.envelope.id, "agentmbx-lead", null, undefined, { project: "agentmbx" })), /has no copy in project agentmbx's mailbox; nothing was acknowledged\. Your own copy is unacked: ack it without project/);
  assert.equal(state(personalOnly.envelope.id, "agentmbx-lead"), "delivered");
  // T912: once the personal copy is acked, the refusal no longer suggests acking it.
  asLead(() => w.n.ack(personalOnly.envelope.id, "agentmbx-lead"));
  assert.throws(() => asLead(() => w.n.ack(personalOnly.envelope.id, "agentmbx-lead", null, undefined, { project: "agentmbx" })), (e: Error) =>
    /nothing was acknowledged$/.test(e.message));

  // A message that reached both: reading marks the personal copy first and leaves the project copy alone; ack likewise.
  const both = w.n.send({ ...w.draft(["agentmbx", "agentmbx-lead"]), kind: "request" }); // T765: a work kind stays read until acked
  asLead(() => w.n.markRead([{ id: both.envelope.id }], "agentmbx-lead"));
  assert.equal(state(both.envelope.id, "agentmbx-lead"), "read"); assert.equal(state(both.envelope.id, mailbox.slot), "delivered");
  asLead(() => w.n.ack(both.envelope.id, "agentmbx-lead"));
  assert.equal(state(both.envelope.id, "agentmbx-lead"), "acked"); assert.equal(state(both.envelope.id, mailbox.slot), "delivered");
  asLead(() => w.n.ack(both.envelope.id, "agentmbx-lead", null, undefined, { project: "agentmbx" }));
  assert.equal(state(both.envelope.id, mailbox.slot), "acked");
});

test("T493: a lead designated for another host reads no project mailbox here, even holding its lease", (t) => {
  const w = world(t);
  const { mailbox } = allocateProjectMailbox(w.n, w.folder);
  const far = makeLead({ project: w.folder, agent: "agentmbx-lead", host: "elsewhere", ownerPub: w.owner.publicKey });
  storeLead(w.n, far, w.sign(far));
  const lease = w.hold("agentmbx-lead", "lead-s", process.ppid);
  const ls = new IdentityLeases(w.n.store);
  const sent = w.n.send(w.draft(["agentmbx"]));
  assert.deepEqual(ls.withHeldRead("agentmbx-lead", lease.token, () => w.n.readableSlots("agentmbx-lead")), []);
  assert.equal(ls.withHeldRead("agentmbx-lead", lease.token, () => w.n.message(sent.envelope.id, "agentmbx-lead")), undefined);
  assert.equal(mailbox.home_host, "testhost");
});

test("T493: a send to the project mailbox is queued-no-holder while its lead is missing, expired, revoked or not held, and live when held", (t) => {
  const w = world(t);
  allocateProjectMailbox(w.n, w.folder);
  const state = () => { const r = w.n.send(w.draft(["agentmbx"], { kind: "request", needs_reply: true })); return recipientReceipts(w.n, r.envelope.id, r.targets)[0]!; };
  let s = state();
  assert.equal(s.state, "queued-no-holder"); assert.match(s.detail, /project mailbox agentmbx.*no owner-designated lead/);
  assert.equal(/claim/.test(s.detail), false, "nothing to claim: the remedy is the lead's");
  const expired = makeLead({ project: w.folder, agent: "agentmbx-lead", host: w.n.host, ownerPub: w.owner.publicKey, ttlMs: 1000, now: new Date(Date.now() - 60_000) });
  storeLead(w.n, expired, w.sign(expired));
  assert.equal(state().state, "queued-no-holder", "an expired lead reads nothing");
  const l = w.lead("agentmbx-lead", new Date(Date.now() + 1000));
  s = state();
  assert.equal(s.state, "queued-no-holder"); assert.match(s.detail, /read by its lead agentmbx-lead/, "designated, but nobody holds the lead's mailbox");
  w.hold("agentmbx-lead", "lead-s", process.ppid);
  s = state();
  assert.equal(s.state, "live-next-prompt"); assert.match(s.detail, /project mailbox agentmbx.*project inbox on its next prompt/);
  const rv = makeLeadRevocation(l.id, w.owner.publicKey); revokeLead(w.n, rv, w.sign(rv));
  assert.equal(state().state, "queued-no-holder", "a revoked lead reads nothing even though its session is still live");
});

// ── enumeration contract: a slot is never an agent, a candidate, a cloud row or a thing to claim ──────────────

test("T493 enumeration contract: no place that lists mailbox names out of deliveries lists a project slot", async (t) => {
  const w = world(t);
  const { mailbox } = allocateProjectMailbox(w.n, w.folder);
  const slot = mailbox.slot;
  const urgent = w.n.send(w.draft(["agentmbx"], { kind: "request", needs_reply: true }));
  const calm = w.n.send(w.draft(["agentmbx"], { kind: "status" }));
  w.n.send(w.draft(["agentmbx-lead"], { kind: "status" })); // a normal persona delivery next to it
  assert.equal(w.deliveriesOf(urgent.envelope.id)[0]?.agent, slot);

  assert.equal(w.n.agents().some((a) => a.name === slot), false, "never an agent");
  const prune = pruneCandidates(w.n, { days: 0, now: Date.now() + 40 * 86_400_000 });
  assert.equal([...prune.retire, ...prune.kept].some((r: { name: string }) => r.name === slot), false, "never a prune candidate");
  assert.throws(() => buildForward(w.n, slot, "agentmbx-lead"), /project mailbox cannot be a forward/);
  assert.throws(() => buildForward(w.n, "agentmbx-lead", slot), /project mailbox cannot be a forward/);
  // An owner-signed approval that names a slot is refused too, and moves nothing.
  const now = Date.now();
  for (const [from, to] of [[slot, "agentmbx-lead"], ["agentmbx-lead", slot]] as const) {
    const payload = { v: 1 as const, type: "identity-forward" as const, id: randomUUID(), owner_fp: fingerprint(w.owner.publicKey), host: w.n.host, host_fp: fingerprint(w.n.key.publicKey),
      from, to, unread: 1, issued_at: now - 1000, expires_at: now + 60_000 };
    assert.throws(() => applyForward(w.n, { payload, sig: signData(w.owner.privateKey, canonical(payload)) }, now), /project mailbox cannot be a forward/);
  }
  assert.equal((w.n.store.db.prepare("SELECT count(*) n FROM deliveries WHERE agent=? AND state<>'acked'").get(slot) as { n: number }).n, 2, "nothing moved");
  const status = listIdentityStatus(w.n.home, { now: Date.now() });
  assert.equal(status.identities.some((i) => i.name === slot), false, "never an identity row");
  const snapshot = JSON.stringify(loadSyncSnapshot(w.n, { contractAllowsProjectPaths: false }));
  assert.equal(snapshot.includes(slot), false, "never in the cloud read model");

  // Stranded diagnostics recognise it: no "claim pm-..." remedy, the lead's remedy instead.
  const notices: string[] = [];
  const esc = escalateUnheldMail(w.n, Date.now(), (_s, body) => notices.push(body));
  assert.deepEqual(esc.map((e) => e.id), [urgent.envelope.id], "only the urgent copy escalates");
  assert.equal(notices.length, 1);
  assert.match(notices[0]!, /project mailbox agentmbx@testhost has no live reader/); assert.match(notices[0]!, /lead set/);
  assert.equal(/claim the mailbox|identity forward/.test(notices[0]!), false);
  assert.deepEqual(escalateUnheldMail(w.n, Date.now(), () => assert.fail("escalated twice")), [], "once per copy");
  assert.deepEqual(returnNeverClaimed(w.n, Date.now() + 30 * 86_400_000, 1), [], "not an unclaimed name that mail goes back from");
  const checks = strandedMail(w.n);
  const row = checks.find((c) => c.label.includes("project mailbox agentmbx"));
  assert.ok(row, "doctor lists it as a project mailbox");
  assert.match(row.label, /3? ?unread message\(s\) waiting/); assert.match(row.fix ?? "", /lead set/);
  assert.equal(checks.some((c) => c.label.includes(slot) || /claim.*pm-/.test(`${c.label} ${c.fix ?? ""}`)), false);

  // A slot with no lead to wake is left alone by the wake dispatcher: it stays delivered, nothing is woken or marked (T557 wakes a live lead: wake-project-mail.test.ts).
  const woken = await dispatchWakes(w.n, Date.now());
  assert.equal(woken.some((x) => x.agent === slot), false);
  assert.equal((w.n.store.db.prepare("SELECT state FROM deliveries WHERE msg_id=? AND agent=?").get(calm.envelope.id, slot) as { state: string }).state, "delivered");
});

test("T913: a lead sees the same project-mailbox copy source in its project inbox, mbx_read and search", (t) => {
  const w = world(t);
  const { mailbox } = allocateProjectMailbox(w.n, w.folder);
  w.lead();
  const direct = w.n.send(w.draft(["agentmbx"], { subject: "office direct" })).envelope.id;
  const moved = w.n.send(w.draft(["agentmbx-builder"], { subject: "office moved" })).envelope.id;
  w.n.store.tx(() => moveUnread(w.n, "agentmbx-builder", mailbox.slot, { authority: "lead", project: CLEO_ID, route: false }));
  const leadLease = w.hold("agentmbx-lead", "lead-s", process.ppid), ls = new IdentityLeases(w.n.store);
  ls.withHeldRead("agentmbx-lead", leadLease.token, () => {
    const listed = new Map(w.n.projectInboxes("agentmbx-lead")[0].messages.map((m) => [m.id, m.source]));
    assert.deepEqual([listed.get(direct), listed.get(moved)], ["direct", "forwarded"]);
    for (const id of [direct, moved]) {
      assert.equal(w.n.read(id, "agentmbx-lead").source, listed.get(id), "mbx_read agrees with the project inbox");
      assert.equal(w.n.search("office", 20, "agentmbx-lead").find((m) => m.id === id)?.source, listed.get(id), "and so does search");
    }
    assert.equal(w.n.read(moved, "agentmbx-lead").source_origin, "agentmbx-builder");
  });
});

test("T970 AC1: the lead lists its office newest first, bounded, metadata only, and nothing is marked read or acked", (t) => {
  const w = world(t);
  const { mailbox } = allocateProjectMailbox(w.n, w.folder);
  w.lead();
  const old = w.n.send(w.draft(["agentmbx"], { subject: "old original" })).envelope.id;
  const moved = w.n.send(w.draft(["agentmbx-builder"], { subject: "forwarded copy", kind: "request", needs_reply: true })).envelope.id;
  w.n.store.tx(() => moveUnread(w.n, "agentmbx-builder", mailbox.slot, { authority: "lead", project: CLEO_ID, route: false }));
  const fresh = w.n.send(w.draft(["agentmbx"], { subject: "newest original", kind: "request", needs_reply: true })).envelope.id;
  const ts = (id: string, at: string) => w.n.store.db.prepare("UPDATE messages SET ts=? WHERE id=?").run(at, id);
  ts(old, "2026-10-01T00:00:00.000Z"); ts(moved, "2026-11-01T00:00:00.000Z"); ts(fresh, "2026-12-21T00:00:00.000Z");
  const states = () => w.deliveriesOf(old).concat(w.deliveriesOf(moved), w.deliveriesOf(fresh));
  const before = states();
  const notLead = (e: Error & { code?: string }) => e.code === "NOT_LEAD";
  assert.throws(() => officeView(w.n, "agentmbx-lead", w.folder), notLead, "outside its own lease it lists nothing");
  const ls = new IdentityLeases(w.n.store);
  const member = w.hold("agentmbx-builder", "member-s");
  assert.throws(() => ls.withHeldRead("agentmbx-builder", member.token, () => officeView(w.n, "agentmbx-builder", w.folder)), notLead, "a member is not the lead");
  const lease = w.hold("agentmbx-lead", "lead-s", process.ppid);
  const v = ls.withHeldRead("agentmbx-lead", lease.token, () => officeView(w.n, "agentmbx-lead", w.folder, 2));
  assert.deepEqual(v.messages.map((m) => m.id), [fresh, moved], "newest first, bounded by limit");
  assert.deepEqual(Object.keys(v.messages[0]!).sort(), ["copy", "from", "id", "kind", "needs_reply", "source", "ts"], "metadata only: no subject or body");
  assert.deepEqual(v.messages.map((m) => [m.kind, m.needs_reply, m.source, m.copy]), [["request", true, "direct", false], ["request", true, "forwarded", true]]);
  assert.match(officeLine(v.messages[1]!), /\[request\] needs-reply {2}\(forwarded copy\)$/);
  assert.deepEqual(states(), before, "no read mark and no ack");
  assert.throws(() => ls.withHeldRead("agentmbx-lead", lease.token, () => officeView(w.n, "agentmbx-lead", w.folder, 101)), /limit/);
});

// ── ratchet: every deliveries query is classified, so a new one cannot silently list project slots ──────────

type Category = "enumerator (excludes project slots, asserted in the enumeration contract)" | "slot-aware (maps a project slot to its lead; test/wake-project-mail.test.ts)" | "by name (the caller's own mailbox)" | "per message" | "owner-level aggregate" | "writer" | "schema";
const RATCHET: Record<string, { max: number; category: Category; why: string }> = {
  "src/project-backlog.ts": { max: 3, category: "enumerator (excludes project slots, asserted in the enumeration contract)", why: "T982 counts only non-slot deliveries and withholds office-linked mail. Pending digest coverage requires the current held lead of that office." },
  "src/catchup.ts": { max: 1, category: "by name (the caller's own mailbox)", why: "T943: a catch-up restart counts and lists the open copies of ONE mailbox (d.agent=?): the held identity, or a project slot only after projectSlotFor checked the lead inside its own lease; lists no mailbox names" },
  "src/cli.ts": { max: 6, category: "by name (the caller's own mailbox)", why: "inbox/read/status/watch/hook paths all take an agent; the whole-store counter in `status` is an owner-level aggregate" },
  "src/diagnostics.ts": { max: 2, category: "by name (the caller's own mailbox)", why: "scoped to one mailbox argument" },
  "src/lead-escalation.ts": { max: 2, category: "slot-aware (maps a project slot to its lead; test/wake-project-mail.test.ts)", why: "officeBacklog counts one office's unacked copies (metadata only); it lists no mailbox names (d.agent = one office slot; test/lead-escalation.test.ts); T972: an EXISTS per office copy over that one message's other deliveries (is another live copy held), naming no mailbox" },
  "src/lead-succession.ts": { max: 1, category: "slot-aware (maps a project slot to its lead; test/wake-project-mail.test.ts)", why: "T1190 actedAsLead: did anyone open or settle a copy of one office since a time (agent = one office slot); lists no mailbox names (test/lead-succession.test.ts)" },
  "src/lead-controls.ts": { max: 1, category: "slot-aware (maps a project slot to its lead; test/wake-project-mail.test.ts)", why: "T597 runAutoResponse reads one office's unread copies (d.agent = one office slot) for their senders; it lists no mailbox names (test/lead-controls.test.ts)" },
  "src/doctor.ts": { max: 1, category: "enumerator (excludes project slots, asserted in the enumeration contract)", why: "strandedMail recognises slots and shows the lead's remedy instead of 'claim'" },
  "src/handoff.ts": { max: 2, category: "by name (the caller's own mailbox)", why: "T159: mbx_handoff's open-thread context for the held identity (d.agent=?); T833: openThreadCount for one named identity (moved from mcp.ts); lists threads, never mailbox names" },
  "src/hud.ts": { max: 2, category: "by name (the caller's own mailbox)", why: "counts for the session's own agent" },
  "src/identity-cleanup.ts": { max: 16, category: "enumerator (excludes project slots, asserted in the enumeration contract)", why: "prune names from deliveries exclude slots. T1163 snapshots one named mailbox and looks up, inserts and removes one exact message copy on undo; unreadWork reads one (message, project mailbox) copy, and takeBack finds the office copies of one mailbox's own messages on undo and who else holds each, never to show a name. Forwarding uses moveUnread (T495); T494 adds only a canonical-source delivery-state scan and a per-message exact-target dedup lookup, neither enumerates names; migration tests assert project/lease boundaries and preserved history; owner forward still refuses slots" },
  "src/identity-status.ts": { max: 1, category: "enumerator (excludes project slots, asserted in the enumeration contract)", why: "identity listing" },
  "src/loop-detector.ts": { max: 1, category: "per message", why: "the recipient list of one message" },
  "src/mcp.ts": { max: 3, category: "by name (the caller's own mailbox)", why: "handoff counts and the channel loop for the caller's agent; the idle-tick pre-check reads only the caller's own names and the slots readableSlots() returned inside its own read lease" },
  "src/hook-lines.ts": { max: 1, category: "by name (the caller's own mailbox)", why: "T973: the bound agent's own unacked live deliveries (d.agent=?) for the hook notices, shared by cli.ts hook() and the daemon; lists no mailbox names" },
  "src/node.ts": { max: 20, category: "by name (the caller's own mailbox)", why: "T1167 inboxLeftOut counts one mailbox like inbox; inbox/ack/canSee/search and the writers; T1067 taskThreads counts unread copies of one message for the caller's own names and readableSlots() (lists no names); T927 ageSplit/needsReplySplit count the named agent's own copies (d.agent=?); TBD-WAKE's per-sender wake rate counts one sender's deliveries to the named recipient; the project sections, mark-read, ack and ackCopies (T897: one named copy's state per name) read only slots readableSlots() returns inside the holder's own lease" },
  "src/prompt-hook.ts": { max: 3, category: "slot-aware (maps a project slot to its lead; test/wake-project-mail.test.ts)", why: "the Claude prompt fast path: the bound agent's own unacked deliveries, and T1166: the read-for-30-min check and the unread ids also for the slots a lead record names this agent for (d.agent IN named slots). It only decides to run the full hook, which verifies the lead; it lists no mailbox names (test/project-mail-notices.test.ts)" },
  "src/probe.ts": { max: 1, category: "per message", why: "one message and one target" },
  "src/relay-move.ts": { max: 1, category: "per message", why: "0.5.64 relay move: EXISTS over one message's deliveries (was it delivered here at all); lists no mailbox names" },
  "src/project-inbox.ts": { max: 3, category: "by name (the caller's own mailbox)", why: "T595: unread/settled counts and the existing mail of ONE named source mailbox (agent=?); never lists mailbox names; a slot source is refused" },
  "src/project-ledger.ts": { max: 4, category: "enumerator (excludes project slots, asserted in the enumeration contract)", why: "Members' deliveries and caller-aware exclusion of project mailbox mail before LIMIT (project-mailbox-mcp.test.ts). T1010 moves the prune check here from identity-cleanup. It counts copies outside the ledger for one pending.agent=? and returns no names or message IDs (identity-forward-project.test.ts)." },
  "src/project-mailbox.ts": { max: 1, category: "writer", why: "allocation checks that a slot name has no deliveries" },
  "src/receipt-push.ts": { max: 1, category: "slot-aware (maps a project slot to its lead; test/wake-project-mail.test.ts)", why: "T1175 runAnswerWaitNotices lists unread requests of the last day; a slot row is told as its current lead, and only the sender who addressed it is told" },
  "src/remote-receipts.ts": { max: 1, category: "slot-aware (maps a project slot to its lead; test/wake-project-mail.test.ts)", why: "T1184 dueWaits lists the unread mail of one paired host of the same owner; it names only the mailboxes that host's messages went to, which its signed receipts name already, and answerWait maps a slot to its lead" },
  "src/receipts.ts": { max: 1, category: "per message", why: "the recipients of one message; a slot shows as a project mailbox" },
  "src/relay-v2.ts": { max: 1, category: "per message", why: "re-queues receipts for one message" },
  "src/liveness.ts": { max: 1, category: "enumerator (excludes project slots, asserted in the enumeration contract)", why: "T1004: one shared untaken count query for CLI and MCP roster rows, with notSlot(); matched only against local identity names" },
  "src/resume-notice.ts": { max: 1, category: "by name (the caller's own mailbox)", why: "T189: the resume notice's open-thread count for the bound agent (d.agent=?); counts only, lists no names" },
  "src/retention.ts": { max: 7, category: "per message", why: "an unacked slot delivery keeps its message from being pruned; the 7th is pruneBatched's DELETE FROM deliveries for the ids in temp.prune_ids, the same per-message delete as prune() (PR #409)" },
  "src/store.ts": { max: 6, category: "schema", why: "T1060 markNotified advances the listed messages of ONE named mailbox (agent=?), naming no mailbox; triggers and the legacy visibility backfill; T913 deliverySource reads one (message, named mailbox) copy's source; T927 archivable selects only the named holder's own copies (d.agent=?)" },
  "src/persona-gc.ts": { max: 1, category: "by name (the caller's own mailbox)", why: "T841: newest unacked id of one member persona already filtered as not a slot; enumerates nothing" },
  "src/stranded.ts": { max: 5, category: "enumerator (excludes project slots, asserted in the enumeration contract)", why: "established-name gated; a slot is recognised, not claimed. T835: surfaceStrandedToLead excludes slots in SQL (NOT GLOB SLOT_GLOB) and its subquery only names the slots a copy went to, to withhold other offices' subjects" },
  "src/sync-daemon.ts": { max: 2, category: "enumerator (excludes project slots, asserted in the enumeration contract)", why: "cloud read model" },
  "src/unanswered.ts": { max: 4, category: "enumerator (excludes project slots, asserted in the enumeration contract)", why: "T765: the 2 h sweep lists agents with notSlot(); the auto-ack writer, the per-agent unanswered query and the alert note update work on one named mailbox or one message" },
  "src/wake-explain.ts": { max: 1, category: "by name (the caller's own mailbox)", why: "TBD-WAKE: doctor wake lists recent mail for the one named recipient (d.agent=?); lists no mailbox names" },
  "src/wake.ts": { max: 11, category: "slot-aware (maps a project slot to its lead; test/wake-project-mail.test.ts)", why: "T1123 the dispatcher re-reads each listed row by (msg_id, agent), naming no mailbox; T801 flagUntakenWakes marks per (msg_id, agent) row and alerts only for non-slot rows; the dispatcher keys a slot row to the project's current lead (T557) and operates on the row's own mailbox; reconcile works per (message, mailbox) pair; T679 keepCodexNotice reads one row by (msg_id, agent) to decide whether an owned Codex queue notice is still due; T667 noteWatchReported/requeueWatchReported read and requeue one row by (msg_id, agent), never enumerate names" },
};

test("T493 ratchet: every query over deliveries is classified, so a new one cannot silently list a project mailbox slot", () => {
  const src = join(import.meta.dirname, "../src");
  const rx = /\b(?:FROM|JOIN|INTO|UPDATE)\s+deliveries\b/g;
  const found: Record<string, number> = {};
  for (const f of readdirSync(src).filter((x) => x.endsWith(".ts")).sort()) {
    const n = (readFileSync(join(src, f), "utf8").match(rx) ?? []).length;
    if (n) found[`src/${f}`] = n;
  }
  const problems: string[] = [];
  for (const [file, n] of Object.entries(found)) {
    const allowed = RATCHET[file];
    if (!allowed) problems.push(`${file} has ${n} new deliveries query(ies) and is not classified`);
    else if (n > allowed.max) problems.push(`${file} went from ${allowed.max} to ${n} deliveries queries`);
  }
  assert.deepEqual(problems, [], "Classify each new deliveries query in RATCHET (test/project-mailbox.test.ts). If it lists mailbox NAMES from deliveries.agent, "
    + "it must exclude project slots with notSlot() from src/project-slot.ts (or recognise them on purpose) and be covered by the enumeration contract test above; "
    + "then raise the count here.");
});
