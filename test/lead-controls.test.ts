// T597 (T588 S7): the fixed lead controls in every mode, receipt push over the existing receipts, and the new-lead context
// rebuild. Fake clock, injected process evidence, temporary homes; nothing touches a live store, and no real cleo is required.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, fingerprint, generateKeyPair, signData } from "../src/crypto.ts";
import { activityKey } from "../src/identity-availability.ts";
import { moveUnread } from "../src/identity-cleanup.ts";
import { IdentityLeases, type ProcessEvidence } from "../src/identity-leases.ts";
import { makeLead, storeLead } from "../src/lead-record.ts";
import { GLOBAL_SCOPE, LEAD_CONTROL_CATALOG, makeLeadMode, modeDecision, modeGeneration, effectiveMode, storeLeadMode, type LeadMode } from "../src/lead-seat.ts";
import { runLeadEscalation, deliverOwnerDigest } from "../src/lead-escalation.ts";
import { applyControl, AUTO_RESPONSE_CAP, controlCatalog, planControl, readControls, SETTABLE_CONTROLS, type ControlPlan } from "../src/lead-controls.ts";
import { CONTEXT_ORDER, cleoResume, leadContext, runCleo } from "../src/lead-context.ts";
import { MbxNode } from "../src/node.ts";
import { allocateProjectMailbox, slotFor } from "../src/project-mailbox.ts";
import { resolveProject } from "../src/project-key.ts";
import { receiptSubscription, receiptTruth, runReceiptPush, subscribeReceipts, unsubscribeReceipts, outstandingReceipts } from "../src/receipt-push.ts";
import { recipientReceipts } from "../src/receipts.ts";
import { noteProject } from "../src/registry.ts";
import { saveHandoff, validateHandoff } from "../src/handoff.ts";
import { returnNeverClaimed } from "../src/stranded.ts";

const S = 1000;
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c;

function world(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mbx-lead-controls-")));
  const n = new MbxNode(join(root, "home"), { host: "alpha", bind: "127.0.0.1", port: 0 });
  const owner = generateKeyPair(), peer = generateKeyPair();
  const opened: MbxNode[] = [n];
  t.after(() => { for (const x of opened) try { x.close(); } catch { /* closed */ } rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  n.addApprovedPeer({ host: "ownerhost", pubkey: peer.publicKey, owner_pubkey: owner.publicKey, addr: "127.0.0.1:1" }, "test");
  n.adoptOwner("ownerhost");
  const checkout = (name: string) => { const dir = join(root, name); mkdirSync(dir, { recursive: true }); return realpathSync(dir); };
  const project = checkout("project");
  const key = resolveProject(project).key, office = slotFor(key);
  const sign = (rec: unknown) => signData(owner.privateKey, canonical(rec));
  // One hour into the current UTC day: every scenario stays inside one budget day.
  const T0 = Math.floor(Date.now() / 86_400_000) * 86_400_000 + 3_600 * S;
  let clock = T0;
  const procs = new Map<number, ProcessEvidence>();
  const inspect = (pid: number): ProcessEvidence => procs.get(pid) ?? { alive: null, start: null };
  const leases = (node = n) => new IdentityLeases(node.store, { clock: () => clock, inspect });
  let nextPid = 960_000;
  const mode = (m: LeadMode, scope = GLOBAL_SCOPE) => {
    const rec = makeLeadMode({ mode: m, scope, gen: modeGeneration(n.store, scope) + 1, ownerPub: owner.publicKey, now: new Date(T0) });
    storeLeadMode(n, rec, sign(rec));
  };
  /** A project member with a live native session now; returns its lease token. */
  const member = (agent: string, p = project) => {
    const pid = nextPid++, start = `birth-${pid}`;
    procs.set(pid, { alive: true, start });
    n.registerAgent(agent); noteProject(n.store, agent, p, true);
    const lease = leases().claim(agent, { pid, start, keyFp: fingerprint(generateKeyPair().publicKey), cli: "claude", sessionId: `s-${agent}` });
    n.store.set(activityKey(agent), JSON.stringify({ at: clock, shared: false }));
    n.store.db.prepare("INSERT INTO sessions (agent,cli,session_id,pid,updated_at,pid_start) VALUES (?,?,?,?,?,?)").run(agent, "claude", `s-${agent}`, pid, new Date(clock).toISOString(), start);
    return lease.token;
  };
  const lead = (agent: string, p = project) => { const r = makeLead({ project: p, agent, host: n.host, ownerPub: owner.publicKey, now: new Date(T0) }); storeLead(n, r, sign(r)); allocateProjectMailbox(n, p); return r; };
  const now = () => new Date(clock);
  /** Mail received at the fake clock (receive times decide what auto-response and backlog consider new). */
  const mail = (to: string, o: { from?: string; kind?: "request" | "status" | "alert" | "message"; onBehalfOf?: string; needs_reply?: boolean } = {}) => {
    const id = n.send({ from: o.from ?? "outsider", to: [to], kind: o.kind, needs_reply: o.needs_reply, subject: "secret plans", body: "private body text", ...(o.onBehalfOf ? { onBehalfOf: o.onBehalfOf } : {}) }).envelope.id;
    n.store.db.prepare("UPDATE messages SET received_at=? WHERE id=?").run(new Date(clock).toISOString(), id);
    return id;
  };
  const fromMbx = (to: string) => (n.store.db.prepare(`SELECT m.id, m.kind, m.subject, m.envelope, m.reply_to FROM messages m JOIN deliveries d ON d.msg_id=m.id
    WHERE m.from_addr='mbx@alpha' AND d.agent=? ORDER BY m.rowid`).all(to) as { id: string; kind: string; subject: string; envelope: string; reply_to: string | null }[])
    .map((r) => ({ ...r, body: (JSON.parse(r.envelope) as { body: string }).body }));
  const audits = (event: string) => (n.store.db.prepare("SELECT detail FROM audit WHERE event=? ORDER BY rowid").all(event) as { detail: string }[]).map((r) => JSON.parse(r.detail));
  const asLead = (who: string, token: string, plan: ControlPlan) => leases().withHeld(who, token, () => applyControl(n, plan, { kind: "mode", caller: who }, { now: now(), inspect }));
  const asOwner = (plan: ControlPlan) => applyControl(n, plan, { kind: "owner", sig: sign(plan) }, { now: now(), inspect });
  const plan = (control: string, value: string) => planControl(n, { project, control, value, now: now(), inspect });
  const esc = () => runLeadEscalation(n, { now: now(), inspect });
  const reopen = () => { const x = new MbxNode(n.home, { host: "alpha", bind: "127.0.0.1", port: 0 }); opened.push(x); return x; };
  return { n, owner, project, key, office, checkout, sign, T0, set: (ms: number) => { clock = ms; }, procs, inspect, leases, mode, member, lead, now, mail, fromMbx, audits, asLead, asOwner, plan, esc, reopen };
}

// ---- AC1: one catalog, every mode ---------------------------------------------------------------------------------------
test("T597 AC1: one control catalog in strict, balanced and yolo; the mode changes approval and notice only", (t) => {
  const w = world(t);
  w.lead("boss");
  const seen: Record<string, ReturnType<typeof controlCatalog>> = {};
  for (const m of ["strict", "balanced", "yolo"] as const) { w.mode(m); seen[m] = controlCatalog(w.n, w.project); }
  const names = (m: string) => seen[m]!.controls.map((c) => c.control);
  assert.deepEqual(names("strict"), [...LEAD_CONTROL_CATALOG]);
  assert.deepEqual(names("balanced"), names("strict"));
  assert.deepEqual(names("yolo"), names("strict"), "yolo is not broader");
  for (const c of SETTABLE_CONTROLS) assert.ok(names("yolo").includes(c), `${c} is in the one catalog`);
  assert.deepEqual(seen.strict!.protected, seen.yolo!.protected);
  assert.deepEqual(seen.strict!.controls.map((c) => [c.approval, c.notify]), seen.strict!.controls.map(() => ["owner", "owner-request"]));
  assert.ok(seen.balanced!.controls.every((c) => c.approval === "mode" && c.notify === "digest"));
  assert.ok(seen.yolo!.controls.every((c) => c.approval === "mode" && c.notify === "audit"));
});

test("T597 AC1: protected boundaries stay outside the catalog in yolo: no control grants keys, credentials, grants, other projects or deletion", (t) => {
  const w = world(t);
  const token = w.member("boss"); w.lead("boss");
  w.mode("yolo");
  for (const p of ["owner-keys", "credentials", "policy-grants", "other-projects", "deletion"]) {
    assert.throws(() => w.plan(p, "on"), code("LEAD_CONTROL_PROTECTED"), p);
    assert.equal(modeDecision(effectiveMode(w.n, w.key), p).approval, "owner", `${p} needs the owner even in yolo`);
  }
  assert.throws(() => w.plan("inbox.everything", "on"), code("LEAD_CONTROL_UNKNOWN"));
  assert.throws(() => w.plan("inbox.auto-response", "maybe"), code("LEAD_CONTROL_VALUE"));
  // A forward target never crosses projects: another project's member or office is refused.
  const other = w.checkout("other");
  w.member("stranger", other);
  assert.throws(() => w.plan("inbox.forward-target", "stranger"), code("LEAD_CONTROL_VALUE"));
  allocateProjectMailbox(w.n, other);
  assert.throws(() => w.plan("inbox.forward-target", slotFor(resolveProject(other).key)), code("LEAD_CONTROL_VALUE"));
  // A forged plan for a protected name is refused at apply as well, whoever signs it.
  const p = w.plan("inbox.auto-response", "on").plan;
  assert.throws(() => w.asLead("boss", token, { ...p, control: "credentials" as ControlPlan["control"] }), code("LEAD_CONTROL_PROTECTED"));
  assert.equal(readControls(w.n, w.key).gen, 0);
});

test("T597 AC1: every toggle is audited with its actual actor; strict needs the owner, a non-lead is refused, stale plans refuse", (t) => {
  const w = world(t);
  const boss = w.member("boss"), amy = w.member("amy");
  w.lead("boss");
  w.mode("balanced");
  w.esc(); // the digest cursor starts here
  const p = w.plan("inbox.response-availability", "unavailable");
  assert.deepEqual([p.plan.before, p.plan.after, p.decision.approval, p.decision.notify], ["available", "unavailable", "mode", "digest"]);
  assert.equal(readControls(w.n, w.key).response_availability, "available", "a preview changes nothing");
  assert.throws(() => w.asLead("amy", amy, p.plan), code("CUTOVER_AUTH"), "a member that is not the lead cannot toggle");
  assert.throws(() => applyControl(w.n, p.plan, { kind: "mode", caller: "boss" }, { now: w.now(), inspect: w.inspect }), code("CUTOVER_AUTH"), "outside its own lease");
  const r = w.asLead("boss", boss, p.plan);
  assert.deepEqual([r.outcome, r.by, r.notify], ["applied", "boss@alpha", "digest"]);
  assert.equal(w.asLead("boss", boss, p.plan).outcome, "already applied", "re-applying the plan is not a second change");
  const a = w.audits("lead.control");
  assert.equal(a.length, 1);
  assert.deepEqual([a[0].control, a[0].before, a[0].after, a[0].by, a[0].authority, a[0].mode.mode, a[0].notify], ["inbox.response-availability", "available", "unavailable", "boss@alpha", "mode", "balanced", "digest"]);
  assert.match(a[0].lease, /^[a-f0-9]{64}$/, "the actor's lease generation, never its token");
  assert.match(deliverOwnerDigest(w.n, w.T0 + 3_600 * S) ?? "", /inbox\.response-availability available -> unavailable by boss@alpha/);
  // A plan made before another change is stale.
  const old = w.plan("inbox.auto-response", "on").plan;
  w.asLead("boss", boss, w.plan("inbox.pileup-alerts", "off").plan);
  assert.throws(() => w.asLead("boss", boss, old), code("LEAD_CONTROL_STALE"));
  // strict: the mode path is denied; the owner's signature over the exact plan works and is audited as the owner.
  w.mode("strict");
  const sp = w.plan("inbox.auto-response", "on").plan;
  assert.throws(() => w.asLead("boss", boss, sp), code("CUTOVER_MODE_DENIED"));
  assert.throws(() => applyControl(w.n, sp, { kind: "owner", sig: signData(generateKeyPair().privateKey, canonical(sp)) }, { now: w.now() }), code("CUTOVER_AUTH"));
  assert.equal(w.asOwner(sp).by, "owner");
  assert.equal(w.audits("lead.control").at(-1).authority, "owner");
  // yolo: same catalog, audit only.
  w.mode("yolo");
  assert.equal(w.asLead("boss", boss, w.plan("inbox.forward-target", "amy").plan).notify, "audit");
  assert.equal(readControls(w.n, w.key).forward_target, "amy");
});

test("T597 AC1: paused responses change sender guidance only; read and ACK receipts stay truthful", (t) => {
  const w = world(t);
  const boss = w.member("boss"); w.lead("boss");
  w.mode("balanced");
  w.asLead("boss", boss, w.plan("inbox.response-availability", "unavailable").plan);
  const id = w.mail(w.office);
  const [r] = recipientReceipts(w.n, id, [{ to: w.office, name: w.office }], w.T0);
  assert.match(r!.detail, /responses are paused since .*read and ACK receipts stay truthful/);
  assert.equal((w.n.store.db.prepare("SELECT state FROM deliveries WHERE msg_id=?").get(id) as { state: string }).state, "delivered", "still delivered, not returned or read");
});

test("T597 AC1: auto-response is one metadata-only template per sender and episode, never to a notice, and never loops between offices", (t) => {
  const w = world(t);
  const boss = w.member("boss"); w.lead("boss");
  const second = w.checkout("second");
  w.member("cara", second); w.lead("cara", second);
  const office2 = slotFor(resolveProject(second).key);
  w.mode("yolo");
  w.member("amy");
  w.asLead("boss", boss, w.plan("inbox.auto-response", "on").plan);
  w.esc();
  assert.equal(w.fromMbx("outsider").length, 0, "the lead is live and answering: no auto-response");
  w.asLead("boss", boss, w.plan("inbox.response-availability", "unavailable").plan);
  const first = w.mail(w.office, { kind: "request", needs_reply: true });
  w.mail(w.office, { kind: "request" }); // same sender, same episode
  w.mail(w.office, { from: "mbx", kind: "status" }); // a notice or another office's auto-response
  w.mail(w.office, { from: "amy", kind: "alert" }); // an alert (bounces and notices are alerts or status)
  w.mail(w.office, { from: "amy", kind: "status" });
  for (let i = 0; i < 3; i++) w.esc(); // several passes: still exactly once
  const got = w.fromMbx("outsider");
  assert.equal(got.length, 1);
  assert.equal(got[0]!.kind, "status", "no wake");
  assert.equal(got[0]!.reply_to, first);
  assert.match(got[0]!.body, /fixed system template, not a reply from any agent/);
  assert.match(got[0]!.body, new RegExp(`message ${first} is queued`));
  assert.match(got[0]!.body, /queued is not read/);
  assert.doesNotMatch(got[0]!.body + got[0]!.subject, /private body text|secret plans/, "no body or subject echo");
  assert.equal(w.fromMbx("amy").length, 0, "never to a notice, alert or status");
  assert.equal(w.audits("lead.auto_response").length, 1);
  assert.equal(w.audits("lead.auto_response")[0].actor, "mbx@alpha");
  // Two offices that both auto-respond: a sender writing to both gets one notice from each; the notices themselves (from mbx,
  // status) never trigger another, so no pass makes the offices answer each other.
  w.set(w.T0 + 60 * S);
  const p2 = planControl(w.n, { project: second, control: "inbox.auto-response", value: "on", now: w.now(), inspect: w.inspect }).plan;
  applyControl(w.n, p2, { kind: "owner", sig: w.sign(p2) }, { now: w.now(), inspect: w.inspect });
  const p3 = planControl(w.n, { project: second, control: "inbox.response-availability", value: "unavailable", now: w.now(), inspect: w.inspect }).plan;
  applyControl(w.n, p3, { kind: "owner", sig: w.sign(p3) }, { now: w.now(), inspect: w.inspect });
  w.set(w.T0 + 120 * S);
  w.n.send({ from: "zed", to: [w.office, office2], kind: "request", subject: "x", body: "y" });
  w.n.store.db.prepare("UPDATE messages SET received_at=? WHERE from_addr='zed@alpha'").run(new Date(w.T0 + 120 * S).toISOString());
  // Simulate each office's notice reaching the other office (the worst case: a notice addressed to an office).
  const before = (w.n.store.db.prepare("SELECT COUNT(*) n FROM messages WHERE from_addr='mbx@alpha'").get() as { n: number }).n;
  for (let i = 0; i < 4; i++) { w.esc(); w.mail(w.office, { from: "mbx", kind: "status" }); w.mail(office2, { from: "mbx", kind: "status" }); }
  const autos = (w.n.store.db.prepare("SELECT COUNT(*) n FROM messages WHERE from_addr='mbx@alpha' AND subject LIKE 'Auto-response:%'").get() as { n: number }).n;
  assert.equal(autos, 3, "outsider once, zed once from each office; nothing more");
  assert.equal(w.fromMbx("zed").length, 2);
  assert.equal((w.n.store.db.prepare("SELECT COUNT(*) n FROM messages WHERE from_addr='mbx@alpha'").get() as { n: number }).n - before, 2 + 8, "only the two notices and the eight simulated ones");
});

test("T597 AC1: auto-responses are capped per episode", (t) => {
  const w = world(t);
  const boss = w.member("boss"); w.lead("boss");
  w.mode("balanced");
  w.asLead("boss", boss, w.plan("inbox.auto-response", "on").plan);
  w.asLead("boss", boss, w.plan("inbox.response-availability", "unavailable").plan);
  for (let i = 0; i < AUTO_RESPONSE_CAP + 5; i++) w.mail(w.office, { from: `sender-${i}`, kind: "request" });
  w.esc(); w.esc();
  assert.equal(w.audits("lead.auto_response").length, AUTO_RESPONSE_CAP);
});

test("T597 AC1: the CLI lists the one catalog and previews a toggle without applying it", (t) => {
  const w = world(t);
  w.lead("boss"); w.mode("yolo");
  const run = (...args: string[]) => spawnSync(process.execPath, [join(process.cwd(), "bin/agentmbx.js"), "lead", ...args], { encoding: "utf8", timeout: 20_000,
    env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: w.n.home, MBX_NO_DESKTOP: "1", MBX_NO_UPDATE_CHECK: "1" } });
  const list = run("control", "list", "--project", w.project, "--json");
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(JSON.parse(list.stdout).controls.map((c: { control: string }) => c.control), [...LEAD_CONTROL_CATALOG]);
  const preview = run("control", "inbox.auto-response", "on", "--project", w.project);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /set inbox\.auto-response from off to on.*\n.*lead under the mode|the current lead under the mode .*owner audit/s);
  assert.match(preview.stdout, /preview only/);
  assert.equal(readControls(w.n, w.key).gen, 0, "a preview changes nothing");
  assert.notEqual(run("control", "credentials", "on", "--project", w.project).status, 0, "protected in yolo too");
});

test("T597 AC1: pile-up alerts off silences only the live lead's backlog alert", (t) => {
  const w = world(t);
  const boss = w.member("boss"); w.lead("boss");
  w.mode("balanced");
  w.asLead("boss", boss, w.plan("inbox.pileup-alerts", "off").plan);
  const late = w.mail(w.office, { kind: "request" });
  w.n.store.db.prepare("UPDATE messages SET received_at=? WHERE id=?").run(new Date(w.T0 - 700 * S).toISOString(), late); // unread past the notice rung
  const out = w.esc()[0]!;
  assert.deepEqual(out.fired.map((f) => f.rung), ["notice"]);
  assert.match(out.fired[0]!.outcome, /pile-up alerts off/);
  assert.equal(w.fromMbx("boss").length, 0);
});

test("T597 AC1: the forward target control names where the stale lead's project work goes", (t) => {
  const w = world(t);
  w.mode("balanced");
  // A stale head: a lease whose process exited (lease-lost), so its project work may move.
  w.n.registerAgent("old-lead"); noteProject(w.n.store, "old-lead", w.project, true);
  w.procs.set(970_001, { alive: true, start: "gone" });
  w.leases().claim("old-lead", { pid: 970_001, start: "gone", keyFp: fingerprint(generateKeyPair().publicKey), cli: "claude", sessionId: "s-old-lead" });
  w.lead("old-lead");
  w.procs.set(970_001, { alive: false, start: null });
  w.member("amy");
  const p = w.plan("inbox.forward-target", "amy").plan;
  w.asOwner(p);
  const work = w.mail("old-lead", { kind: "request" });
  w.set(w.T0 + 600 * S); w.esc();
  w.set(w.T0 + 1_800 * S);
  const out = w.esc()[0]!;
  assert.match(out.fired.find((f) => f.rung === "reassign")!.outcome, /to amy/);
  assert.deepEqual((w.n.store.db.prepare("SELECT agent FROM deliveries WHERE msg_id=?").all(work) as { agent: string }[]).map((r) => r.agent), ["amy"]);
});

// ---- AC2: receipts push over the existing receipts ------------------------------------------------------------------------
test("T597 AC2: opt-in sender-scoped push, coalesced in the T596 budget, deduplicated by revision, with sub-agent attribution", (t) => {
  const w = world(t);
  w.member("sam"); w.member("bob");
  const before = w.mail("bob", { from: "sam", kind: "request" });
  assert.throws(() => subscribeReceipts(w.n, "nobody-here", { by: "x" }), code("RECEIPT_SUB_SCOPE"));
  assert.throws(() => subscribeReceipts(w.n, "sam", { states: ["read", "seen"], by: "x" }), code("RECEIPT_SUB_STATES"));
  subscribeReceipts(w.n, "sam", { by: "sam@alpha" });
  assert.deepEqual(receiptSubscription(w.n, "sam")!.states, ["read", "acked"]);
  // Work mail (request) stays read until acked; informational mail closes itself on a full read (T765 "auto: read").
  const a = w.mail("bob", { from: "sam", onBehalfOf: "agent-6", kind: "request" }), b = w.mail("bob", { from: "sam", kind: "request" });
  assert.deepEqual(runReceiptPush(w.n, w.T0), [], "delivered is not subscribed: nothing to push");
  w.n.markRead([{ id: a }, { id: b }, { id: before }], "bob");
  assert.deepEqual(runReceiptPush(w.n, w.T0 + 1 * S), ["sam"]);
  const pushes = () => w.fromMbx("sam").filter((m) => /^Receipts:/.test(m.subject));
  assert.equal(pushes().length, 1, "one coalesced push for both reads");
  const body = pushes()[0]!.body;
  assert.match(body, new RegExp(`${a} \\(sent on behalf of agent-6\\) -> bob@alpha: read`));
  assert.match(body, new RegExp(`${b} -> bob@alpha: read`));
  assert.doesNotMatch(body, new RegExp(before), "mail sent before subscribing is not covered");
  assert.equal(pushes()[0]!.kind, "status", "no wake");
  assert.doesNotMatch(body, /private body text|secret plans/);
  assert.deepEqual(runReceiptPush(w.n, w.T0 + 2 * S), [], "nothing new: no second push");
  w.n.ack(a, "bob");
  assert.deepEqual(runReceiptPush(w.n, w.T0 + 3 * S), [], "within 15 minutes: coalesced, not lost");
  assert.deepEqual(runReceiptPush(w.n, w.T0 + 16 * 60 * S), ["sam"]);
  assert.match(pushes()[1]!.body, new RegExp(`${a} \\(sent on behalf of agent-6\\) -> bob@alpha: acked`));
  assert.doesNotMatch(pushes()[1]!.body, new RegExp(`${b}`), "each revision once");
  assert.ok(unsubscribeReceipts(w.n, "sam", "sam@alpha"));
  assert.equal(receiptSubscription(w.n, "sam"), null);
});

test("T597 AC2: inspection, administrative return and forwarding never become a read, an agent ACK or proof of work", (t) => {
  const w = world(t);
  w.member("sam"); w.member("bob"); w.member("carl");
  subscribeReceipts(w.n, "sam", { states: ["read", "acked"], by: "sam@alpha" });
  const peek = w.mail("bob", { from: "sam", kind: "request" });
  const real = w.mail("carl", { from: "sam", kind: "request" });
  w.n.markRead([{ id: real }], "carl");
  w.n.markRead([{ id: peek }], "bob", { mode: "metadata" });
  assert.equal(receiptTruth({ state: "read", note: "metadata" }), "inspected");
  assert.equal(receiptTruth({ state: "acked", note: "returned to sender after 14 days (mailbox never established)" }), "returned");
  assert.equal(receiptTruth({ state: "acked", note: "returned to sender after 0.5 days (mailbox never established)" }), "returned");
  assert.equal(receiptTruth({ state: "acked", note: "stranded: no sender to return it to" }), "returned");
  assert.equal(receiptTruth({ state: "acked", note: "phantom mailbox retired: addressed to bob@alpha, which received it there" }), "returned");
  const fwd = w.mail("bob", { from: "sam", kind: "request" });
  w.member("dana");
  moveUnread(w.n, "bob", "dana", { authority: "owner", route: false });
  // A message to a mailbox that never existed is returned administratively (acked with a return note).
  const lost = w.n.send({ from: "sam", to: ["ghost-box@alpha"], subject: "s", body: "b" }).envelope.id;
  w.n.store.db.prepare("UPDATE messages SET received_at=? WHERE id=?").run(new Date(w.T0 - 30 * 86_400_000).toISOString(), lost);
  w.n.store.set("stranded-return-since", new Date(w.T0 - 40 * 86_400_000).toISOString());
  assert.deepEqual(returnNeverClaimed(w.n, w.T0, 14).map((r) => r.id), [lost]);
  runReceiptPush(w.n, w.T0 + S);
  const body = w.fromMbx("sam").filter((m) => /^Receipts:/.test(m.subject)).map((m) => m.body).join("\n");
  assert.doesNotMatch(body, new RegExp(`${peek} -> bob@alpha: (read|acked)`), "a metadata inspection is not a read");
  assert.doesNotMatch(body, new RegExp(`${fwd} -> \\S+: (read|acked)`), "forwarding is not a read");
  assert.match(body, new RegExp(`${real} -> carl@alpha: read`));
  assert.match(body, new RegExp(`${lost} -> ghost-box@alpha: returned administratively \\(not read, not an agent ACK\\)`));
  assert.match(body, /not a reply, a task completion or proof of work/);
  const out = outstandingReceipts(w.n, "sam");
  assert.ok(out.items.some((i) => i.id === peek && i.truth === "inspected"));
  assert.ok(out.items.some((i) => i.id === fwd && i.recipient === "dana@alpha" && i.truth === "delivered"), "the forwarded copy is still outstanding, unread, at its new mailbox");
});

test("T597 AC2: a project office read names its actual reader; a peer's duplicate receipt is pushed once", (t) => {
  const w = world(t);
  const boss = w.member("boss"); w.lead("boss"); w.member("sam");
  subscribeReceipts(w.n, "sam", { states: ["read"], by: "sam@alpha" });
  const id = w.mail(w.office, { from: "sam", kind: "request" });
  w.leases().withHeld("boss", boss, () => w.n.markRead([{ id }], "boss"));
  runReceiptPush(w.n, w.T0 + S);
  assert.match(w.fromMbx("sam").at(-1)!.body, new RegExp(`${id} -> ${w.office}@alpha: read .*read by lead boss`));
  // Peer dedup: the same remote receipt accepted again (and a lower one) never yields a second line.
  w.n.store.db.prepare("INSERT INTO remote_receipts (msg_id,recipient,state,at,note,did,seq,record,sig,received_at) VALUES (?,?,?,?,?,?,?,?,?,?)")
    .run(id, "remy@ownerhost", "read", new Date(w.T0).toISOString(), null, null, 1, "{}", "x", new Date(w.T0).toISOString());
  runReceiptPush(w.n, w.T0 + 16 * 60 * S);
  runReceiptPush(w.n, w.T0 + 32 * 60 * S);
  const all = w.fromMbx("sam").map((m) => m.body).join("\n");
  assert.equal(all.split(`-> remy@ownerhost: read`).length - 1, 1);
});

// ---- AC3: the new-lead context rebuild -------------------------------------------------------------------------------------
test("T597 AC3: a new lead's context follows the ADR-100 2.7 order, bounded, metadata only, read-only, no ACK, no cleo needed", (t) => {
  const w = world(t);
  const boss = w.member("boss"); w.lead("boss"); w.member("sam");
  for (let i = 0; i < 25; i++) w.n.send({ from: "sam", to: [w.office], kind: "request", needs_reply: true, subject: `office thread ${i}`, body: "private body text" });
  w.n.send({ from: "sam", to: ["boss"], subject: "personal", body: "private body text" });
  const sent = w.n.send({ from: "boss", to: ["sam"], subject: "q", body: "b", onBehalfOf: "agent-2" }).envelope.id;
  saveHandoff(w.n.store, "boss", validateHandoff(w.n, "boss", { note: "carry on with the release" }), "boss@alpha");
  const snapshot = () => JSON.stringify([w.n.store.db.prepare("SELECT msg_id,agent,state,note FROM deliveries ORDER BY msg_id,agent").all(),
    w.n.store.db.prepare("SELECT COUNT(*) n FROM audit").get(), w.n.store.db.prepare("SELECT k,v FROM kv WHERE k NOT LIKE 'mcp-%' ORDER BY k").all()]);
  const was = snapshot();
  const ctx = w.leases().withHeld("boss", boss, () => leadContext(w.n, { project: w.project, agent: "boss", now: w.now(), inspect: w.inspect }));
  assert.equal(snapshot(), was, "nothing written, acknowledged or marked read");
  assert.deepEqual(ctx.order, [...CONTEXT_ORDER]);
  assert.deepEqual(Object.keys(ctx).filter((k) => (CONTEXT_ORDER as readonly string[]).includes(k)), [...CONTEXT_ORDER], "fields in the fixed order");
  assert.equal(ctx.identity.is_head, true);
  assert.equal(ctx.identity.seat.state, "live");
  assert.equal(ctx.cleo.resume.status, "not-run");
  assert.ok(ctx.cleo.commands.includes("cleo briefing"));
  assert.equal(ctx.threads.office!.open, 25);
  assert.equal(ctx.threads.office!.threads.length, 20, "bounded");
  assert.ok(ctx.threads.office!.threads.every((x) => x.last_activity && x.subject.startsWith("office thread")));
  assert.ok(ctx.threads.office!.replay.cursor && ctx.threads.own.replay.cursor, "bounded replay cursors");
  assert.ok(ctx.threads.office!.replay.end >= ctx.threads.office!.replay.position);
  assert.equal(ctx.threads.own.unacked, 1);
  assert.ok(ctx.receipts.items.some((r) => r.id === sent && r.on_behalf_of === "agent-2"));
  assert.equal(ctx.handoff.note, "carry on with the release");
  const text = JSON.stringify(ctx);
  assert.doesNotMatch(text, /private body text/);
  assert.doesNotMatch(text, /"token"|lease_token|privateKey/);
  assert.ok(text.length < 64_000, `bounded output (${text.length} bytes)`);
  // A member that does not hold the seat sees no office threads and is told what is missing.
  const samCtx = leadContext(w.n, { project: w.project, agent: "sam", now: w.now(), inspect: w.inspect });
  assert.equal(samCtx.threads.office, null);
  assert.match(samCtx.missing.join("\n"), /does not hold the lead seat/);
  // Restart: a reopened store rebuilds the same MBX context (nothing lived only in a process).
  const n2 = w.reopen();
  const again = w.leases(n2).withHeld("boss", boss, () => leadContext(n2, { project: w.project, agent: "boss", now: w.now(), inspect: w.inspect }));
  assert.deepEqual({ ...again, generated_at: null }, { ...ctx, generated_at: null });
});

test("T597 AC3: the passive board is bounded and optional: missing, slow or failing cleo returns the command", (t) => {
  const w = world(t);
  assert.equal(cleoResume(w.project, null).status, "not-run");
  assert.deepEqual([cleoResume(w.project, () => ({ status: "missing" })).status, cleoResume(w.project, () => ({ status: "timeout" })).status, cleoResume(w.project, () => ({ status: "error", error: "x" })).status], ["missing", "timeout", "error"]);
  assert.match(cleoResume(w.project, () => ({ status: "timeout" }), 1234).note, /1234 ms/);
  assert.equal(cleoResume(w.project, () => ({ status: "ok", stdout: "not json" })).status, "error");
  const items = Array.from({ length: 30 }, (_, i) => ({ id: `T${100 + i}`, title: "t".repeat(400), stateClass: "ready", claim: i === 0 ? { agentId: "boss" } : null, linkedPrs: [] }));
  let seen: string[] = [];
  const ok = cleoResume(w.project, (args, o) => { seen = args; assert.equal(o.cwd, w.project); return { status: "ok", stdout: JSON.stringify({ success: true, data: { summary: { open: 30 }, tasks: { items } } }) }; });
  assert.equal(ok.status, "ok");
  assert.deepEqual(seen, ["session", "board", "--no-prs", "--no-mbx", "--no-git-page", "--limit", "10"], "offline, passive and bounded");
  assert.equal(ok.tasks!.length, 10);
  assert.equal(ok.tasks![0]!.claimed_by, "boss");
  assert.ok(ok.tasks!.every((x) => x.title.length <= 160));
  // The real runner with no cleo on PATH reports missing.
  const path = process.env.PATH;
  process.env.PATH = join(w.project, "no-such-bin");
  try { assert.equal(cleoResume(w.project, runCleo).status, "missing"); } finally { process.env.PATH = path; }
});

test("T854: only an unsupported board command falls back to a bounded, passive briefing", (t) => {
  const w = world(t), calls: string[][] = [];
  const roots = Array.from({ length: 15 }, (_, i) => ({ task: { id: "T" + i, title: "r".repeat(200), stateClass: "paused", claim: { agentId: "boss" } } }));
  let now = 0;
  t.mock.method(performance, "now", () => now);
  const content = JSON.stringify({ projectAnchors: { roots }, totals: { all: 9000 }, open: { paused: 5 }, next: "cleo resume" });
  const result = cleoResume(w.project, (args, o) => {
    calls.push(args);
    assert.ok(o.timeoutMs > 0 && o.timeoutMs <= 1000);
    if (calls.length === 1) { now += 731; return { status: "error", error: "E_UNKNOWN_COMMAND" }; }
    assert.equal(o.timeoutMs, 269);
    return { status: "ok", stdout: JSON.stringify({ success: true, data: { section: "resume", content, truncated: false } }) };
  }, 1000);
  assert.deepEqual(calls.map(a => a.join(" ")), ["session board --no-prs --no-mbx --no-git-page --limit 10", "briefing inject --section resume --full"]);
  assert.equal(result.status, "ok");
  assert.match(result.note, /root/i);
  assert.deepEqual(result.summary, { totals: { all: 9000 }, open: { paused: 5 } });
  assert.equal(result.tasks?.length, 10);
  assert.equal(result.tasks![0]!.claimed_by, "boss");
  assert.equal(result.tasks![0]!.title.length, 160);
  let attempts = 0;
  const expired = cleoResume(w.project, () => {
    attempts++; now += 1000;
    return { status: "error", error: "E_UNKNOWN_COMMAND" };
  }, 1000);
  assert.equal(expired.status, "timeout");
  assert.equal(attempts, 1);
  for (const status of ["missing", "error", "timeout"] as const) {
    let n = 0;
    const failed = cleoResume(w.project, () => { n++; return { status }; });
    assert.equal(failed.status, status);
    assert.equal(failed.command, "cleo briefing inject --section resume --full");
    assert.equal(n, 1);
  }
});
