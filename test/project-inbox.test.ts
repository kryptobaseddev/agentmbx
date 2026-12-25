// T595 (T588 S5): mode-gated inbox dispositions and project membership as a journaled local cutover. Fake clock, injected process
// evidence, temporary homes; no live store.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, fingerprint, generateKeyPair, signData } from "../src/crypto.ts";
import { activityKey } from "../src/identity-availability.ts";
import { IdentityLeases, type ProcessEvidence } from "../src/identity-leases.ts";
import { isRetired } from "../src/identity-cleanup.ts";
import { makeLead, makeLeadRevocation, revokeLead, storeLead } from "../src/lead-record.ts";
import { GLOBAL_SCOPE, effectiveMode, makeLeadMode, storeLeadMode, type LeadMode } from "../src/lead-seat.ts";
import { runLeadSuccession } from "../src/lead-succession.ts";
import { MbxNode } from "../src/node.ts";
import { buildEnvelope, signEnvelope } from "../src/envelope.ts";
import { applyCutover, closedKey, cutoverJournal, planCutover, readCutover, resumeCutover, type CutoverAuth, type CutoverOp, type CutoverPlan } from "../src/project-inbox.ts";
import { allocateProjectMailbox, projectKeysOf, slotFor } from "../src/project-mailbox.ts";
import { resolveProject } from "../src/project-key.ts";
import { noteProject } from "../src/registry.ts";

const S = 1000;
const ID_A = "6b2f6a52-9c1e-4d7e-b0a4-5f2a17c3e9d1", ID_B = "0f3d7c11-2b4e-4a8f-9e61-7a2c5d9b8e40";
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c;

function world(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mbx-project-inbox-")));
  const n = new MbxNode(join(root, "home"), { host: "alpha", bind: "127.0.0.1", port: 0 });
  const owner = generateKeyPair(), peer = generateKeyPair();
  const opened: MbxNode[] = [n];
  t.after(() => { for (const x of opened) try { x.close(); } catch { /* closed */ } rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  n.addApprovedPeer({ host: "ownerhost", pubkey: peer.publicKey, owner_pubkey: owner.publicKey, addr: "127.0.0.1:1" }, "test");
  n.adoptOwner("ownerhost");
  const checkout = (name: string, id: string) => {
    const dir = join(root, name);
    mkdirSync(join(dir, ".cleo"), { recursive: true });
    writeFileSync(join(dir, ".cleo", "project-id"), `${id}\n`);
    return realpathSync(dir);
  };
  const A = checkout("orbit", ID_A), B = checkout("other", ID_B);
  const key = resolveProject(A).key, office = slotFor(key);
  const sign = (rec: unknown) => signData(owner.privateKey, canonical(rec));
  const T0 = Math.floor(Date.now() / 1000) * 1000;
  let clock = T0;
  const procs = new Map<number, ProcessEvidence>();
  const inspect = (pid: number): ProcessEvidence => procs.get(pid) ?? { alive: null, start: null };
  const leases = () => new IdentityLeases(n.store, { clock: () => clock, inspect });
  let nextPid = 940_000;
  const mode = (m: LeadMode) => {
    const rec = makeLeadMode({ mode: m, scope: GLOBAL_SCOPE, gen: effectiveMode(n, GLOBAL_SCOPE).gen + 1, ownerPub: owner.publicKey, now: new Date(T0) });
    storeLeadMode(n, rec, sign(rec));
  };
  /** A member with a live native session (lease, process, session row, recent activity). */
  const live = (agent: string, project = A, cli = "claude") => {
    const pid = nextPid++, start = "birth-" + pid;
    procs.set(pid, { alive: true, start });
    n.registerAgent(agent); noteProject(n.store, agent, project, true);
    const lease = leases().claim(agent, { pid, start, keyFp: fingerprint(generateKeyPair().publicKey), cli, sessionId: `s-${agent}` });
    n.store.set(activityKey(agent), JSON.stringify({ at: clock, shared: false }));
    n.store.db.prepare("INSERT INTO sessions (agent,cli,session_id,pid,updated_at,pid_start) VALUES (?,?,?,?,?,?)").run(agent, cli, `s-${agent}`, pid, new Date(clock).toISOString(), start);
    return lease;
  };
  /** A member whose holder process exited: T593 lease-lost evidence, so it may move. */
  const dead = (agent: string, project: string | string[] = A) => {
    n.registerAgent(agent);
    for (const p of [project].flat()) noteProject(n.store, agent, p, true);
    const pid = nextPid++;
    procs.set(pid, { alive: true, start: "gone" });
    leases().claim(agent, { pid, start: "gone", keyFp: fingerprint(generateKeyPair().publicKey), cli: "claude", sessionId: `s-${agent}` });
    procs.set(pid, { alive: false, start: null }); // the holder exits
  };
  const bossLease = live("boss");
  const lead = (agent = "boss") => { const r = makeLead({ project: A, agent, host: n.host, ownerPub: owner.publicKey, now: new Date(T0) }); return storeLead(n, r, sign(r)); };
  const rec = lead();
  allocateProjectMailbox(n, A);
  const mail = (to: string, subject = "m") => n.send({ from: "outsider", to: [to], subject, body: subject }).envelope.id;
  const deliveries = (id: string) => (n.store.db.prepare("SELECT agent,state FROM deliveries WHERE msg_id=? ORDER BY agent").all(id) as { agent: string; state: string }[]).map((r) => `${r.agent}:${r.state}`);
  const now = () => new Date(clock + 5 * S);
  const plan = (op: CutoverOp, source: string, dest?: string) => planCutover(n, { project: A, op, source, dest, now: now(), inspect });
  /** Apply under the boss lead's own held lease (the mode path). */
  const asLead = (p: CutoverPlan, extra: { crashAfter?: "prepared" | "committed" } = {}, who = "boss", token = bossLease.token) =>
    leases().withHeld(who, token, () => applyCutover(n, p, { kind: "mode", caller: who }, { now: now(), inspect, ...extra }));
  const asOwner = (p: CutoverPlan, extra: { crashAfter?: "prepared" | "committed" } = {}, node = n) => applyCutover(node, p, { kind: "owner", sig: sign(p) }, { now: now(), inspect, ...extra });
  const audits = (event: string) => (n.store.db.prepare("SELECT detail FROM audit WHERE event=? ORDER BY rowid").all(event) as { detail: string }[]).map((r) => JSON.parse(r.detail));
  const reopen = () => { const x = new MbxNode(n.home, { host: "alpha", bind: "127.0.0.1", port: 0 }); opened.push(x); return x; };
  return { n, owner, A, B, key, office, sign, T0, set: (ms: number) => { clock = ms; }, procs, inspect, leases, mode, live, dead, lead, rec, bossLease, mail, deliveries, plan, asLead, asOwner, audits, reopen, now };
}

test("T595 AC1: a preview names source, destination, memberships, counts and the authority; it changes nothing", (t) => {
  const w = world(t); w.mode("balanced");
  w.dead("gone"); w.live("heir");
  const id = w.mail("gone", "one"); w.mail("gone", "two");
  w.n.ack(id, "gone");
  const { plan, decision } = w.plan("transfer", "gone", "heir");
  assert.deepEqual([plan.source, plan.dest, plan.op, plan.key], ["gone", "heir", "transfer", w.key]);
  assert.deepEqual([plan.preview.pending, plan.preview.settled, plan.preview.outside_ledger, plan.preview.liveness], [1, 1, 0, "dead"]);
  assert.deepEqual(plan.preview.source_projects, [w.key]);
  assert.deepEqual(plan.preview.dest_projects, [w.key]);
  assert.deepEqual(plan.preview.members, ["boss", "gone", "heir"]);
  assert.deepEqual(plan.preview.blocked, []);
  assert.equal(plan.guards.epoch, 1); assert.equal(plan.guards.head, w.rec.id); assert.equal(plan.guards.mode_gen, 1);
  assert.match(plan.guards.source_lease ?? "", /^[0-9a-f]{64}$/, "a lease generation, never the token");
  assert.ok(!JSON.stringify(plan).includes(w.bossLease.token), "no lease token in a plan");
  assert.deepEqual([decision.approval, decision.notify], ["mode", "digest"]);
  assert.equal(cutoverJournal(w.n).length, 0, "a preview journals nothing");
});

test("T595 AC1: keep, transfer, forward-retire, close and reopen under the balanced mode, each journaled and audited", (t) => {
  const w = world(t); w.mode("balanced");
  w.dead("gone"); w.dead("old"); w.dead("shut"); w.live("heir");
  const a = w.mail("gone", "a"), settled = w.mail("gone", "settled");
  w.n.ack(settled, "gone");
  const msgBefore = w.n.store.db.prepare("SELECT envelope, from_addr FROM messages WHERE id=?").get(a) as { envelope: string; from_addr: string };

  // keep: nothing moves, the persona keeps its lease.
  const keep = w.asLead(w.plan("keep", "heir").plan);
  assert.deepEqual([keep.step, keep.outcome, keep.moved, keep.notify], ["finalized", "kept", [], "digest"]);

  // transfer: unread mail moves with its ids; settled history, routing and the mailbox stay.
  const tr = w.asLead(w.plan("transfer", "gone", "heir").plan);
  assert.deepEqual([tr.step, tr.outcome, tr.moved], ["finalized", "transferred 1", [a]]);
  assert.deepEqual(w.deliveries(a), ["heir:delivered"]);
  assert.deepEqual(w.deliveries(settled), ["gone:acked"], "settled history stays");
  assert.equal(w.n.store.get("alias:gone"), undefined, "a transfer does not reroute the name");
  assert.equal(isRetired(w.n, "gone"), false);
  const msgAfter = w.n.store.db.prepare("SELECT envelope, from_addr FROM messages WHERE id=?").get(a) as { envelope: string; from_addr: string };
  assert.deepEqual({ ...msgAfter }, { ...msgBefore }, "the original envelope (sender, project, provenance) is untouched");

  // forward-retire into the project office: moves, routes, retires; membership goes with retirement.
  const o1 = w.mail("old", "o1");
  const fr = w.asLead(w.plan("forward-retire", "old", "orbit").plan);
  assert.equal(fr.outcome, "forwarded 1 and retired");
  assert.deepEqual(w.deliveries(o1), [`${w.office}:delivered`]);
  assert.equal(w.n.store.get("alias:old"), w.office);
  assert.equal(isRetired(w.n, "old"), true);
  assert.deepEqual(projectKeysOf(w.n.store, "old"), []);

  // close: new mail is refused visibly; accepted mail stays. reopen restores delivery.
  const before = w.mail("shut", "before");
  assert.equal(w.asLead(w.plan("close", "shut").plan).outcome, "closed");
  const sent = w.n.send({ from: "outsider", to: ["shut"], subject: "after", body: "after" });
  assert.deepEqual(sent.local, []);
  assert.ok(sent.warnings.some((x) => /shut is closed to new mail/.test(x)), sent.warnings.join("; "));
  assert.deepEqual(w.deliveries(before), ["shut:delivered"]);
  assert.equal(w.asLead(w.plan("reopen", "shut").plan).outcome, "reopened");
  assert.deepEqual(w.n.send({ from: "outsider", to: ["shut"], subject: "again", body: "again" }).local, ["shut"]);

  const done = w.audits("project.cutover").filter((x) => x.step === "finalized");
  assert.deepEqual(done.map((x) => x.op), ["keep", "transfer", "forward-retire", "close", "reopen"]);
  assert.ok(done.every((x) => x.authority === "mode" && x.by === "boss" && x.notify === "digest"));
  assert.equal(cutoverJournal(w.n, w.key).filter((j) => j.step === "finalized").length, 5);
});

test("T595 AC1: strict needs the owner's signature over the exact plan; yolo audits; an unsigned mode needs the owner", (t) => {
  const w = world(t);
  w.dead("gone"); w.live("heir"); w.mail("gone");
  // Unsigned mode: the lead cannot act alone.
  assert.throws(() => w.asLead(w.plan("transfer", "gone", "heir").plan), code("CUTOVER_MODE_DENIED"));
  w.mode("strict");
  const { plan, decision } = w.plan("transfer", "gone", "heir");
  assert.deepEqual([decision.approval, decision.notify], ["owner", "owner-request"]);
  assert.throws(() => w.asLead(plan), code("CUTOVER_MODE_DENIED"));
  // A stranger's signature, a tampered plan and an expired approval are refused.
  const stranger = generateKeyPair();
  assert.throws(() => applyCutover(w.n, plan, { kind: "owner", sig: signData(stranger.privateKey, canonical(plan)) }, { now: w.now(), inspect: w.inspect }), code("CUTOVER_AUTH"));
  assert.throws(() => applyCutover(w.n, { ...plan, dest: w.office }, { kind: "owner", sig: w.sign(plan) }, { now: w.now(), inspect: w.inspect }), code("CUTOVER_AUTH"));
  assert.throws(() => applyCutover(w.n, plan, { kind: "owner", sig: w.sign(plan) }, { now: new Date(Date.parse(plan.exp) + 1), inspect: w.inspect }), code("CUTOVER_AUTH"));
  assert.equal(cutoverJournal(w.n).length, 0);
  assert.equal(w.asOwner(plan).outcome, "transferred 1");
  w.mode("yolo");
  w.dead("gone2"); w.mail("gone2");
  assert.equal(w.asLead(w.plan("transfer", "gone2", "heir").plan).notify, "audit");
});

test("T595 AC2: a live, idle or unknown-held inbox never moves or closes; only lease-lost or released does", (t) => {
  const w = world(t); w.mode("yolo");
  w.live("busy"); w.live("heir"); w.mail("busy");
  for (const op of ["transfer", "forward-retire", "close"] as const) {
    const p = w.plan(op, "busy", op === "close" ? undefined : "heir").plan;
    assert.ok(p.preview.blocked.some((b) => /busy is active/.test(b)), `${op}: ${p.preview.blocked.join("; ")}`);
    assert.throws(() => w.asLead(p), code("CUTOVER_REFUSED"));
  }
  // An MCP-only holder with no native session id is unknown, not gone.
  w.live("mcp-held", w.A, "codex");
  w.n.store.db.prepare("UPDATE identity_leases SET session_id='mcp-1' WHERE name='mcp-held'").run();
  assert.ok(w.plan("close", "mcp-held").plan.preview.blocked.some((b) => /unknown/.test(b)));
  // keep of a live persona is fine: it keeps its own inbox.
  assert.equal(w.asLead(w.plan("keep", "busy").plan).outcome, "kept");
  // A released lease whose session ended may move.
  w.procs.set(950_123, { alive: true, start: "x" });
  const l = w.leases().claim("free", { pid: 950_123, start: "x", keyFp: fingerprint(generateKeyPair().publicKey), cli: "claude", sessionId: "s-free" });
  w.n.registerAgent("free"); noteProject(w.n.store, "free", w.A, true);
  w.leases().release("free", l.token);
  w.mail("free");
  assert.equal(w.asLead(w.plan("transfer", "free", "heir").plan).outcome, "transferred 1");
});

test("T595 AC2: mixed-project sources, foreign destinations, collisions and forward cycles are refused; nothing crosses projects", (t) => {
  const w = world(t); w.mode("balanced");
  w.dead("both", [w.A, w.B]); w.mail("both");
  w.live("stranger", w.B); w.live("heir"); w.dead("gone"); w.mail("gone");
  const blocked = (op: CutoverOp, s: string, d?: string) => w.plan(op, s, d).plan.preview.blocked.join("; ");
  assert.match(blocked("transfer", "both", "heir"), /member of 2 projects/);
  assert.match(blocked("forward-retire", "gone", "stranger"), /not a member of this project only/);
  assert.match(blocked("transfer", "stranger", "heir"), /not a member of this project/);
  // Another project's office as destination.
  const other = allocateProjectMailbox(w.n, w.B).mailbox;
  assert.match(blocked("forward-retire", "gone", other.slot), /not this project's mailbox/);
  // A persona sharing the project's bare name: ambiguous, never guessed.
  w.live("orbit");
  assert.match(blocked("forward-retire", "gone", "orbit"), /both this project's name and a persona/);
  // A destination that routes back to the source.
  w.n.store.set("alias:heir", "gone");
  assert.match(blocked("forward-retire", "gone", "heir"), /routes back to gone/);
  w.n.store.db.prepare("DELETE FROM kv WHERE k='alias:heir'").run();
  // Membership: a persona of another project, or one carrying private mail, is not pulled in; the lead is not removed.
  assert.match(blocked("member-add", "stranger"), /belongs to another project/);
  w.n.registerAgent("loner"); w.mail("loner", "private");
  assert.match(blocked("member-add", "loner"), /1 existing message\(s\) of loner are not this project's mail/);
  assert.match(blocked("member-remove", "boss"), /is the project's lead/);
  // A project homed elsewhere is not managed here.
  w.n.store.db.prepare("UPDATE project_mailboxes SET home_host='beta' WHERE key=?").run(w.key);
  assert.throws(() => w.plan("keep", "heir"), code("PROJECT_NOT_HOME"));
  w.n.store.db.prepare("UPDATE project_mailboxes SET home_host='alpha' WHERE key=?").run(w.key);
  // No grants and no mail were touched by any refusal.
  assert.equal((w.n.store.db.prepare("SELECT COUNT(*) c FROM kv WHERE k GLOB 'cutover:*'").get() as { c: number }).c, 0);
});

test("T595: membership add and remove under the mode; membership never takes mail with it", (t) => {
  const w = world(t); w.mode("balanced");
  w.n.registerAgent("newbie");
  assert.equal(w.asLead(w.plan("member-add", "newbie").plan).outcome, "member added");
  assert.deepEqual(projectKeysOf(w.n.store, "newbie"), [w.key]);
  const id = w.mail("newbie");
  assert.equal(w.asLead(w.plan("member-remove", "newbie").plan).outcome, "member removed");
  assert.deepEqual(projectKeysOf(w.n.store, "newbie"), []);
  assert.deepEqual(w.deliveries(id), ["newbie:delivered"], "its mail stays its own");
});

test("T595 AC3: a concurrent revocation or a source re-claim between prepare and commit aborts the cutover with nothing moved", (t) => {
  const w = world(t); w.mode("strict");
  w.dead("gone"); w.live("heir");
  const id = w.mail("gone");
  // Revocation mid-operation: prepared, then the head is revoked, then resumed.
  const p1 = w.plan("transfer", "gone", "heir").plan;
  assert.throws(() => w.asOwner(p1, { crashAfter: "prepared" }), code("CUTOVER_CRASH"));
  assert.equal(readCutover(w.n, p1.id)!.step, "prepared");
  const rev = makeLeadRevocation(w.rec.id, w.owner.publicKey); revokeLead(w.n, rev, w.sign(rev));
  const r1 = resumeCutover(w.n, p1.id, { kind: "owner", sig: w.sign(p1) }, { now: w.now(), inspect: w.inspect });
  assert.equal(r1.step, "aborted"); assert.match(r1.outcome, /lead seat moved|head/);
  assert.deepEqual(w.deliveries(id), ["gone:delivered"]);
  // Holder comes back mid-operation: the source's lease generation changed, so its mail stays with it.
  w.lead();
  const p2 = w.plan("transfer", "gone", "heir").plan;
  assert.throws(() => w.asOwner(p2, { crashAfter: "prepared" }), code("CUTOVER_CRASH"));
  w.procs.set(960_000, { alive: true, start: "back" });
  w.leases().claim("gone", { pid: 960_000, start: "back", keyFp: fingerprint(generateKeyPair().publicKey), cli: "claude", sessionId: "s-back" });
  const r2 = resumeCutover(w.n, p2.id, { kind: "owner", sig: w.sign(p2) }, { now: w.now(), inspect: w.inspect });
  assert.equal(r2.step, "aborted"); assert.match(r2.outcome, /lease changed/);
  assert.deepEqual(w.deliveries(id), ["gone:delivered"]);
  // A retried aborted plan returns its outcome; it never runs again.
  assert.equal(w.asOwner(p2).step, "aborted");
});

test("T595 AC3: the lead's own holder loss refuses the mode path; a crash inside the held operation leaves nothing behind", (t) => {
  const w = world(t); w.mode("balanced");
  w.dead("gone"); w.live("heir");
  const id = w.mail("gone");
  const p = w.plan("transfer", "gone", "heir").plan;
  // Atomic: the whole mode-path cutover runs in the lead's lease transaction; a crash rolls every step back.
  assert.throws(() => w.asLead(p, { crashAfter: "committed" }), code("CUTOVER_CRASH"));
  assert.equal(readCutover(w.n, p.id), null);
  assert.deepEqual(w.deliveries(id), ["gone:delivered"]);
  // The lead's lease is lost: it can no longer act under the mode.
  w.leases().release("boss", w.bossLease.token);
  assert.throws(() => w.asLead(p), code("IDENTITY_LEASE_LOST"));
  assert.throws(() => applyCutover(w.n, p, { kind: "mode", caller: "boss" }, { now: w.now(), inspect: w.inspect }), code("CUTOVER_AUTH"));
  assert.deepEqual(w.deliveries(id), ["gone:delivered"]);
});

test("T595 AC3: crash recovery: a restarted host resumes from the journal; ids, settled history and receipts survive; no double move", (t) => {
  const w = world(t); w.mode("strict");
  w.dead("gone"); w.live("heir");
  const a = w.mail("gone", "a"), b = w.mail("gone", "b"), s = w.mail("gone", "settled");
  w.n.ack(s, "gone", "done");
  const p = w.plan("forward-retire", "gone", "heir").plan;
  // Crash after prepare: nothing moved yet.
  assert.throws(() => w.asOwner(p, { crashAfter: "prepared" }), code("CUTOVER_CRASH"));
  assert.deepEqual(w.deliveries(a), ["gone:delivered"]);
  // Crash after commit (resume on a restarted node): mail moved, not yet retired.
  const n2 = w.reopen();
  assert.throws(() => applyCutover(n2, p, { kind: "owner", sig: w.sign(p) }, { now: w.now(), inspect: w.inspect, crashAfter: "committed" }), code("CUTOVER_CRASH"));
  assert.equal(readCutover(n2, p.id)!.step, "committed");
  assert.deepEqual([w.deliveries(a), w.deliveries(b)], [["heir:delivered"], ["heir:delivered"]]);
  assert.equal(isRetired(n2, "gone"), false);
  // Resume finalizes; re-applying returns the recorded outcome and moves nothing twice.
  const n3 = w.reopen();
  const r = resumeCutover(n3, p.id, { kind: "owner", sig: w.sign(p) }, { now: w.now(), inspect: w.inspect });
  assert.deepEqual([r.step, r.outcome, r.moved.sort()], ["finalized", "forwarded 2 and retired", [a, b].sort()]);
  assert.deepEqual(applyCutover(n3, p, { kind: "owner", sig: w.sign(p) }, { now: w.now(), inspect: w.inspect }), r);
  assert.deepEqual(w.deliveries(s), ["gone:acked"], "settled history and its receipt stay");
  assert.equal((n3.store.db.prepare("SELECT note FROM deliveries WHERE msg_id=? AND agent='gone'").get(s) as { note: string }).note, "done");
  assert.equal((n3.store.db.prepare("SELECT COUNT(*) c FROM messages WHERE id IN (?,?,?)").get(a, b, s) as { c: number }).c, 3, "no message deleted");
  assert.equal(w.audits("identity.forward").filter((x) => x.cutover === p.id).length, 1, "one move, whatever the retries");
  // A plan id cannot be reused with different content.
  assert.throws(() => applyCutover(n3, { ...p, dest: w.office }, { kind: "owner", sig: w.sign({ ...p, dest: w.office }) }, { now: w.now(), inspect: w.inspect }), code("CUTOVER_CONFLICT"));
});

test("T595 AC3: same-session resume continues a journaled cutover; a non-lead session cannot; a source held again is not retired", (t) => {
  const w = world(t); w.mode("balanced");
  w.dead("gone"); w.live("heir"); const intruder = w.live("intruder");
  w.mail("gone");
  // An owner-approved plan crashes after prepare; the lead's same session resumes it under the mode.
  const p = w.plan("forward-retire", "gone", "heir").plan;
  assert.throws(() => w.asOwner(p, { crashAfter: "prepared" }), code("CUTOVER_CRASH"));
  const auth: CutoverAuth = { kind: "mode", caller: "intruder" };
  assert.throws(() => w.leases().withHeld("intruder", intruder.token, () => resumeCutover(w.n, p.id, auth, { now: w.now(), inspect: w.inspect })), code("CUTOVER_AUTH"));
  assert.equal(readCutover(w.n, p.id)!.step, "prepared", "a refused resume changes nothing");
  // Crash after commit, then the source's holder comes back before finalize: the mail moved, but the name is not retired.
  const r0 = w.leases().withHeld("boss", w.bossLease.token, () => resumeCutover(w.n, p.id, { kind: "mode", caller: "boss" }, { now: w.now(), inspect: w.inspect }));
  assert.equal(r0.outcome, "forwarded 1 and retired");
  w.dead("gone2"); w.mail("gone2");
  const q = w.plan("forward-retire", "gone2", "heir").plan;
  assert.throws(() => w.asOwner(q, { crashAfter: "committed" }), code("CUTOVER_CRASH"));
  w.procs.set(970_000, { alive: true, start: "again" });
  w.leases().claim("gone2", { pid: 970_000, start: "again", keyFp: fingerprint(generateKeyPair().publicKey), cli: "claude", sessionId: "s-again" });
  const r = w.asOwner(q);
  assert.match(r.outcome, /not retired: gone2 is held again/);
  assert.equal(isRetired(w.n, "gone2"), false);
});

test("T595 AC1: facade promotion keeps the appointed persona's lease and inbox by default", (t) => {
  const w = world(t); w.mode("balanced");
  const rev = makeLeadRevocation(w.rec.id, w.owner.publicKey); revokeLead(w.n, rev, w.sign(rev)); // a vacancy
  const id = w.mail("boss", "boss mail");
  const before = w.n.store.db.prepare("SELECT token, session_id FROM identity_leases WHERE name='boss'").get() as { token: string };
  w.live("solo");
  const out = runLeadSuccession(w.n, { now: w.now(), inspect: w.inspect });
  const appointed = out.find((x) => x.outcome === "appointed")!;
  assert.ok(appointed, JSON.stringify(out));
  const keep = cutoverJournal(w.n, w.key).find((j) => j.plan.op === "keep")!;
  assert.deepEqual([keep.step, keep.plan.source, keep.outcome, keep.authority.notify], ["finalized", appointed.agent, "kept (promotion default)", "digest"]);
  const lease = w.n.store.db.prepare("SELECT token FROM identity_leases WHERE name=?").get(appointed.agent!) as { token: string };
  assert.ok(lease.token, "the appointed persona still holds its own lease");
  assert.deepEqual({ ...(w.n.store.db.prepare("SELECT token, session_id FROM identity_leases WHERE name='boss'").get() as object) }, { ...before });
  assert.deepEqual(w.deliveries(id), ["boss:delivered"], "nobody's inbox moved");
  assert.ok(w.audits("project.cutover").some((x) => x.op === "keep" && x.default === true));
  assert.equal(w.n.store.get(closedKey(appointed.agent!)), undefined);
});

test("T595: the CLI previews dispositions and lists members without changing anything", (t) => {
  const w = world(t); w.mode("balanced");
  w.dead("gone"); w.live("heir");
  w.mail("gone");
  w.n.close();
  const user = mkdtempSync(join(tmpdir(), "mbx-project-inbox-user-"));
  t.after(() => rmSync(user, { recursive: true, force: true }));
  const cli = (...args: string[]) => spawnSync(process.execPath, [join(import.meta.dirname, "../bin/agentmbx.js"), ...args],
    { env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: w.n.home, HOME: user, MBX_AGENT: "", MBX_NO_DESKTOP: "1" }, encoding: "utf8", cwd: w.A, timeout: 60_000 });
  const members = cli("lead", "members", "--project", w.A);
  assert.equal(members.status, 0, members.stderr);
  assert.deepEqual(members.stdout.trim().split("\n"), ["boss", "gone", "heir"]);
  const preview = cli("lead", "inbox", "transfer", "gone", "--to", "gone", "--project", w.A);
  assert.equal(preview.status, 1, "a refused plan exits non-zero");
  assert.match(preview.stdout, /refused:[\s\S]*the same mailbox/);
  const json = cli("lead", "inbox", "forward-retire", "gone", "--to", "orbit", "--project", w.A, "--json");
  assert.equal(json.status, 0, json.stderr);
  const { plan, decision } = JSON.parse(json.stdout);
  assert.deepEqual([plan.op, plan.source, plan.dest, plan.preview.pending, decision.approval], ["forward-retire", "gone", w.office, 1, "mode"]);
  assert.match(cli("lead", "inbox", "journal", "--project", w.A).stdout, /no inbox cutovers/);
});

test("T595: mail from a paired host to a closed mailbox is refused, never stored undeliverable; mixed lists deliver to the open recipients", (t) => {
  const w = world(t); w.mode("balanced");
  w.dead("shut"); w.live("heir");
  assert.equal(w.asLead(w.plan("close", "shut").plan).outcome, "closed");
  const beta = generateKeyPair();
  w.n.addApprovedPeer({ host: "beta", pubkey: beta.publicKey, owner_pubkey: beta.publicKey, addr: "unused" }, "fixture");
  const from = (to: string[], subject: string) => signEnvelope(buildEnvelope({ from: "remote@beta", to, subject, body: subject }), "beta", beta.publicKey, beta.privateKey);
  const stored = (id: string) => !!w.n.store.db.prepare("SELECT 1 FROM messages WHERE id=?").get(id);
  // Every recipient closed: rejected (the sending host's outbox alerts its sender), nothing stored.
  const only = from(["shut@alpha"], "to the closed one");
  assert.equal(w.n.receive(only, "beta"), "rejected:shut is closed to new mail by its project");
  assert.equal(stored(only.id), false);
  assert.ok(w.audits("receive.skipped").some((x) => x.msg === only.id && /shut is closed to new mail/.test(x.notes.join(" "))));
  // Mixed: the open recipient gets it, the closed one is audited as skipped.
  const mixed = from(["shut@alpha", "heir@alpha"], "to both");
  assert.equal(w.n.receive(mixed, "beta"), "accepted");
  assert.deepEqual(w.deliveries(mixed.id), ["heir:delivered"]);
  assert.ok(w.audits("receive.skipped").some((x) => x.msg === mixed.id && /shut is closed to new mail/.test(x.notes.join(" "))));
  // A local send still tells its sender.
  const local = w.n.send({ from: "outsider", to: ["shut"], subject: "local", body: "local" });
  assert.deepEqual(local.local, []);
  assert.ok(local.warnings.some((x) => /shut is closed to new mail by its project; not delivered here/.test(x)));
  // Reopened: the same kind of peer mail is accepted again.
  assert.equal(w.asLead(w.plan("reopen", "shut").plan).outcome, "reopened");
  assert.equal(w.n.receive(from(["shut@alpha"], "after reopen"), "beta"), "accepted");
});

test("T841: the daemon closes idle member personas once the lead office was shown their mail; never the lead, never under strict", async (t) => {
  const { closeIdlePersonas } = await import("../src/persona-gc.ts");
  const { surfacedKey } = await import("../src/stranded.ts");
  const w = world(t); w.mode("yolo");
  w.dead("quiet"); w.dead("unshown"); w.dead("shown"); w.live("busy");
  w.mail("unshown", "never surfaced");
  const shownId = w.mail("shown", "surfaced");
  w.n.store.set(surfacedKey("shown"), JSON.stringify({ newest: shownId, at: Date.now(), digest: "" }));
  const later = Date.now() + 15 * 86_400_000;
  assert.deepEqual(closeIdlePersonas(w.n, Date.now() + 86_400_000, { force: true, inspect: w.inspect }), [], "one idle day is not enough");
  // A live session keeps heartbeating its lease; the lead's and busy's stay current.
  for (const a of ["busy", "boss"]) w.n.store.db.prepare("UPDATE identity_leases SET heartbeat_at=? WHERE name=?").run(later - 30_000, a);
  w.set(later);
  const closed = closeIdlePersonas(w.n, later, { force: true, inspect: w.inspect });
  assert.deepEqual(closed.map((c) => c.name).sort(), ["quiet", "shown"], "unshown mail keeps a persona open; live and lead personas stay");
  assert.equal(closed.find((c) => c.name === "shown")!.unread, 1);
  for (const name of ["quiet", "shown"]) assert.notEqual(w.n.store.get(closedKey(name)), undefined);
  for (const name of ["unshown", "busy", "boss"]) assert.equal(w.n.store.get(closedKey(name)), undefined);
  assert.deepEqual(w.deliveries(shownId), ["shown:delivered"], "accepted mail stays");
  const sent = w.n.send({ from: "outsider", to: ["quiet"], subject: "late", body: "late" });
  assert.deepEqual(sent.local, []);
  assert.ok(sent.warnings.some((x) => /quiet is closed to new mail.*write to the project office orbit/.test(x)), sent.warnings.join("; "));
  assert.equal(w.audits("persona.closed").length, 2);
  assert.equal(JSON.parse(w.n.store.get(closedKey("quiet"))!).by, "mode", "a daemon close is recorded as the mode's, not the owner's");
  assert.deepEqual(closeIdlePersonas(w.n, later + 60_000, { inspect: w.inspect }), [], "at most one sweep an hour");
  // T842: the persona comes back: its claim reopens the idle close; a close a lead made stays.
  w.procs.set(990_001, { alive: true, start: "back" });
  w.leases().claim("quiet", { pid: 990_001, start: "back", keyFp: fingerprint(generateKeyPair().publicKey), cli: "claude", sessionId: "s-back" });
  assert.equal(w.n.store.get(closedKey("quiet")), undefined, "a claim reopens an idle close");
  assert.deepEqual(w.n.send({ from: "outsider", to: ["quiet"], subject: "welcome back", body: "x" }).local, ["quiet"]);
  w.n.store.set(closedKey("unshown"), JSON.stringify({ at: "x", by: "mode", caller: "mode" })); // a lead persona named "mode"
  w.procs.set(990_002, { alive: true, start: "b2" });
  w.leases().claim("unshown", { pid: 990_002, start: "b2", keyFp: fingerprint(generateKeyPair().publicKey), cli: "claude", sessionId: "s-2" });
  assert.notEqual(w.n.store.get(closedKey("unshown")), undefined, "a lead's close is not undone by a claim");

  const s = world(t); s.mode("strict"); s.dead("quiet");
  assert.deepEqual(closeIdlePersonas(s.n, later, { force: true, inspect: s.inspect }), [], "strict needs the owner: nothing closes");
});
