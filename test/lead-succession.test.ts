// T594 (T588 S4): ranked automatic succession through the stable project office (D049, D050, D054). Fake clock, injected process
// evidence, temporary homes. The office is the project mailbox; the chosen agent keeps its persona, lease and inbox.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, fingerprint, generateKeyPair, signData } from "../src/crypto.ts";
import { activityKey } from "../src/identity-availability.ts";
import { IdentityLeases, type ProcessEvidence } from "../src/identity-leases.ts";
import { dueLeadReminders, sendLeadReminders, isLead, makeLead, makeLeadRevocation, revokeLead, storeLead } from "../src/lead-record.ts";
import { GLOBAL_SCOPE, appointLead, effectiveMode, leadState, localLeadSeat, makeLeadMode, storeLeadMode, type EffectiveMode, type LeadMode } from "../src/lead-seat.ts";
import { helperReason, LEAD_REPLACE_STALE_MS, planSuccession, rankCandidates, runLeadSuccession, seatViewOf, successionCandidates, type SeatView, type SuccessionCandidate } from "../src/lead-succession.ts";
import { MbxNode } from "../src/node.ts";
import { procStart } from "../src/proc.ts";
import { projectMailboxByKey, projectReader, projectsLedBy, rewriteProjectAliases, slotFor } from "../src/project-mailbox.ts";
import { resolveProject } from "../src/project-key.ts";
import { noteProject, registerIdentity } from "../src/registry.ts";

const S = 1000;
const HEAD_PID = 910_001;
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c;
const CLEO_ID = "6b2f6a52-9c1e-4d7e-b0a4-5f2a17c3e9d1";

function world(t: TestContext, o: { cleo?: boolean } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mbx-lead-succession-")));
  const n = new MbxNode(join(root, "home"), { host: "alpha", bind: "127.0.0.1", port: 0 });
  const owner = generateKeyPair(), peer = generateKeyPair();
  const opened: MbxNode[] = [n];
  t.after(() => { for (const x of opened) try { x.close(); } catch { /* closed */ } rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  n.addApprovedPeer({ host: "ownerhost", pubkey: peer.publicKey, owner_pubkey: owner.publicKey, addr: "127.0.0.1:1" }, "test");
  n.adoptOwner("ownerhost");
  const checkout = (name: string) => {
    const dir = join(root, name);
    mkdirSync(dir, { recursive: true });
    if (o.cleo) { mkdirSync(join(dir, ".cleo"), { recursive: true }); writeFileSync(join(dir, ".cleo", "project-id"), `${CLEO_ID}\n`); }
    return realpathSync(dir);
  };
  const project = checkout(o.cleo ? "orbit" : "project");
  const key = resolveProject(project).key, office = slotFor(key);
  const sign = (rec: unknown) => signData(owner.privateKey, canonical(rec));
  const T0 = Math.floor(Date.now() / 1000) * 1000; // sends and reads that take no clock use the real one
  let clock = T0;
  const procs = new Map<number, ProcessEvidence>([[HEAD_PID, { alive: true, start: "head-birth" }]]);
  const inspect = (pid: number): ProcessEvidence => procs.get(pid) ?? { alive: null, start: null };
  const leases = () => new IdentityLeases(n.store, { clock: () => clock, inspect });
  let nextPid = 920_000;
  const mode = (m: LeadMode, order?: string[]) => {
    const rec = makeLeadMode({ mode: m, scope: GLOBAL_SCOPE, gen: effectiveMode(n, GLOBAL_SCOPE).gen + 1, ownerPub: owner.publicKey, order, now: new Date(T0) });
    storeLeadMode(n, rec, sign(rec));
  };
  /** A project member with a live native session: registered, bound to the project, leased, active, with a native run start. */
  const member = (agent: string, o2: { cli?: string; role?: string; runStart?: number | null; at?: number; project?: string; forgedStart?: boolean } = {}) => {
    const pid = nextPid++, start = `ps-utc:${psDate(o2.runStart ?? T0 - 3_600 * S)}`;
    procs.set(pid, { alive: true, start: o2.forgedStart ? "ps-utc:Mon Jan 1 00:00:00 2024" : start });
    n.registerAgent(agent);
    if (o2.role) registerIdentity(n.store, { name: agent, role: o2.role });
    noteProject(n.store, agent, o2.project ?? project, true);
    const was = clock; clock = o2.at ?? clock;
    const lease = leases().claim(agent, { pid, start: procs.get(pid)!.start!, keyFp: fingerprint(generateKeyPair().publicKey), cli: o2.cli ?? "claude", sessionId: `s-${agent}` });
    clock = was;
    n.store.set(activityKey(agent), JSON.stringify({ at: (o2.at ?? clock), shared: false }));
    if (o2.runStart !== null) n.store.db.prepare("INSERT INTO sessions (agent,cli,session_id,pid,updated_at,pid_start) VALUES (?,?,?,?,?,?)")
      .run(agent, o2.cli ?? "claude", `s-${agent}`, pid, new Date(o2.at ?? clock).toISOString(), start);
    return lease;
  };
  const lead = (agent: string, ttlMs?: number) => { const r = makeLead({ project, agent, host: n.host, ownerPub: owner.publicKey, ttlMs, now: new Date(T0) }); return storeLead(n, r, sign(r)); };
  /** An owner-set head whose holder heartbeated last at T0 (then stops). */
  const staleHead = (agent = "old-lead", sessionId = `s-${agent}`) => {
    n.registerAgent(agent); noteProject(n.store, agent, project, true);
    leases().claim(agent, { pid: HEAD_PID, start: "head-birth", keyFp: fingerprint(generateKeyPair().publicKey), cli: "claude", sessionId });
    return lead(agent);
  };
  const pass = (at: number, node = n, extra: { inspect?: (pid: number) => ProcessEvidence } = {}) => runLeadSuccession(node, { now: new Date(at), inspect: extra.inspect ?? inspect });
  const audits = (event: string) => (n.store.db.prepare("SELECT detail FROM audit WHERE event=? ORDER BY rowid").all(event) as { detail: string }[]).map((r) => JSON.parse(r.detail));
  const messages = () => (n.store.db.prepare("SELECT count(*) c FROM messages").get() as { c: number }).c;
  const seatRows = () => (n.store.db.prepare("SELECT epoch, kind FROM lead_seats WHERE key=? ORDER BY epoch").all(key) as { epoch: number; kind: string }[]).map((r) => `${r.epoch}:${r.kind}`);
  const reopen = () => { const x = new MbxNode(n.home, { host: "alpha", bind: "127.0.0.1", port: 0 }); opened.push(x); return x; };
  return { n, owner, project, key, office, checkout, sign, T0, set: (ms: number) => { clock = ms; }, procs, inspect, leases, mode, member, lead, staleHead, pass, audits, messages, seatRows, reopen };
}

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"], MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
/** A UTC lstart string, as `ps -o lstart=` prints it under TZ=UTC. */
function psDate(ms: number): string {
  const d = new Date(ms), p = (x: number) => String(x).padStart(2, "0");
  return `${DAYS[d.getUTCDay()]} ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()} ${p(d.getUTCHours())}:${p(d.getUTCMinutes())}:${p(d.getUTCSeconds())} ${d.getUTCFullYear()}`;
}

const signed = (m: LeadMode, order: string[] = []): EffectiveMode => ({ mode: m, source: "global", authorized: true, id: "01JTESTMODE00000000000000", gen: 1, scope: GLOBAL_SCOPE, fault: null, order });
const cand = (agent: string, o: Partial<SuccessionCandidate> = {}): SuccessionCandidate => ({ agent, harness: "claude", role: null, runStartMs: 1_000, ...o });
const vacant: SeatView = { state: "expired", epoch: 1, evidence: null, heartbeatAgeS: null, headAgent: "old-lead" };

// ---- the pure planner -------------------------------------------------------------------------------------------------

test("T594 AC1: a lone eligible candidate fills a confirmed vacancy at once; none and revoked are vacancies (T892: expired is a lapse)", () => {
  for (const state of ["none", "revoked"] as const) {
    const p = planSuccession({ seat: { ...vacant, state, headAgent: state === "none" ? null : "old-lead" }, mode: signed("balanced"), candidates: [cand("solo")] });
    assert.equal(p.action, "appoint", state);
    assert.deepEqual(p.action === "appoint" && [p.agent, p.control, p.expectedEpoch], ["solo", "lead.fill-vacancy", 1]);
  }
  // T892: an expired designation is a lapse; another agent is only offered to the owner.
  assert.equal(planSuccession({ seat: vacant, mode: signed("balanced"), candidates: [cand("solo")] }).action, "ask-owner");
  assert.equal(planSuccession({ seat: vacant, mode: signed("balanced"), candidates: [] }).action, "hold", "no candidate: nothing to do");
  assert.equal(planSuccession({ seat: { ...vacant, state: "live" }, mode: signed("yolo"), candidates: [cand("solo")] }).action, "hold", "a live lead is never replaced");
});

test("T594 AC1: ranking is the signed harness/role order, then the oldest verified run, then the lowest normalized name", () => {
  const names = (cs: SuccessionCandidate[], order: string[] = []) => rankCandidates(cs, order).map((c) => c.agent);
  // Tied on tier and run age: the name decides, on every host and every pass.
  assert.deepEqual(names([cand("zed"), cand("amy"), cand("bob")]), ["amy", "bob", "zed"]);
  // Older verified run first; an unverified run age sorts after every verified one, however old it might be.
  assert.deepEqual(names([cand("amy", { runStartMs: 5_000 }), cand("bob", { runStartMs: 2_000 }), cand("abe", { runStartMs: null })]), ["bob", "amy", "abe"]);
  // The signed order is the first tier: a harness name or role:<role>; unmatched candidates come after every matched one.
  const pool = [cand("amy", { harness: "codex", runStartMs: 1 }), cand("bob", { harness: "claude", runStartMs: 9 }), cand("cat", { harness: "kimi", role: "lead", runStartMs: 5 })];
  assert.deepEqual(names(pool, ["role:lead", "claude"]), ["cat", "bob", "amy"]);
  assert.deepEqual(names(pool, ["claude"]), ["bob", "amy", "cat"]);
  assert.deepEqual(names(pool), ["amy", "cat", "bob"], "no signed order: every candidate ties at that tier");
  // Input order never matters.
  assert.deepEqual(names([...pool].reverse(), ["role:lead", "claude"]), ["cat", "bob", "amy"]);
});

test("T594 AC2: a lease-lost stale lead is replaced at 1800 s, not at 1799 s; unknown or unverified evidence is the owner's", () => {
  assert.equal(LEAD_REPLACE_STALE_MS, 1_800_000, "the T589 escalation list's 30-minute rung");
  const stale = (age: number | null, evidence: SeatView["evidence"] = "lease-lost"): SeatView => ({ state: "stale", epoch: 3, evidence, heartbeatAgeS: age, headAgent: "old-lead" });
  const at1799 = planSuccession({ seat: stale(1799), mode: signed("balanced"), candidates: [cand("next")] });
  assert.equal(at1799.action, "hold"); assert.equal(at1799.control, "lead.replace-stale"); assert.match(at1799.reason, /1800 s/);
  const at1800 = planSuccession({ seat: stale(1800), mode: signed("balanced"), candidates: [cand("next")] });
  assert.deepEqual(at1800.action === "appoint" && [at1800.agent, at1800.control, at1800.expectedEpoch], ["next", "lead.replace-stale", 3], "a fresh head at expected epoch + 1");
  for (const ev of ["unknown", "unverified"] as const)
    assert.equal(planSuccession({ seat: stale(99_999, ev), mode: signed("yolo"), candidates: [cand("next")] }).action, "hold", `${ev} evidence never auto-replaces`);
  // Tunable: the rung is one parameter.
  assert.equal(planSuccession({ seat: stale(60), mode: signed("balanced"), candidates: [cand("next")], replaceAfterMs: 60_000 }).action, "appoint");
});

test("T594 AC2: strict asks the owner, balanced digests, yolo audits; an unsigned mode asks the owner", () => {
  const out = (mode: EffectiveMode) => { const p = planSuccession({ seat: { ...vacant, state: "none", headAgent: null }, mode, candidates: [cand("solo")] }); return p.action === "hold" ? [p.action] : [p.action, p.decision.notify]; };
  assert.deepEqual(out(signed("strict")), ["ask-owner", "owner-request"]);
  assert.deepEqual(out(signed("balanced")), ["appoint", "digest"]);
  assert.deepEqual(out(signed("yolo")), ["appoint", "audit"]);
  assert.deepEqual(out({ ...signed("balanced"), authorized: false, source: "default", fault: "unsigned" }), ["ask-owner", "owner-request"]);
});

test("T594: a revoked head's own agent is not re-appointed automatically; an expired one may be, by a fresh event", () => {
  const p = planSuccession({ seat: { ...vacant, state: "revoked" }, mode: signed("yolo"), candidates: [cand("old-lead")] });
  assert.equal(p.action, "hold");
  const e = planSuccession({ seat: { ...vacant, state: "expired" }, mode: signed("yolo"), candidates: [cand("old-lead")] });
  assert.equal(e.action === "appoint" && e.agent, "old-lead");
});

test("T892 axiom-app regression: an expired designation stays with its live holder and is never handed silently to another agent", () => {
  // Audit 759107/759108: seat head axiom-lead expired, yolo signed, ranked [axiom-cleanup, axiom-lead] -> appointed axiom-cleanup.
  const lapsed: SeatView = { ...vacant, state: "expired", headAgent: "axiom-lead" };
  const both = [cand("axiom-cleanup", { runStartMs: 1_000 }), cand("axiom-lead", { runStartMs: 2_000 })];
  for (const mode of ["yolo", "balanced"] as const) {
    const p = planSuccession({ seat: lapsed, mode: signed(mode), candidates: both });
    assert.equal(p.action, "appoint", mode);
    assert.equal(p.action === "appoint" && p.agent, "axiom-lead", `${mode}: the lapsed holder keeps the office ahead of a better-ranked member`);
  }
  // The holder is gone: under every mode the owner is asked; nobody is appointed silently.
  for (const mode of ["yolo", "balanced", "strict"] as const) {
    const p = planSuccession({ seat: lapsed, mode: signed(mode), candidates: [cand("axiom-cleanup")] });
    assert.equal(p.action, "ask-owner", mode);
    assert.equal(p.action === "ask-owner" && p.decision.notify, "owner-request", mode);
  }
});

test("T1189: a worker, sub-agent, ephemeral or task-bound mailbox is passed over, also alone; a lapsed holder keeps its office whatever its role", () => {
  const kind = { lifetime: null, role: null, task: null };
  assert.deepEqual([{ ...kind, role: "worker" }, { ...kind, role: "Sub-Agent" }, { ...kind, lifetime: "ephemeral" }, { ...kind, task: "T77" }, { ...kind, lifetime: "persistent", role: "developer" }, kind].map(helperReason),
    ["role worker", "role Sub-Agent", "ephemeral mailbox", "bound to task T77", null, null]);
  const stale: SeatView = { state: "stale", epoch: 1, evidence: "lease-lost", heartbeatAgeS: 1_800, headAgent: "old-lead" };
  const helper = cand("helper", { role: "worker", runStartMs: 1, helper: "role worker" });
  for (const mode of ["yolo", "balanced", "strict"] as const) for (const seat of [stale, vacant, { ...vacant, state: "none", headAgent: null } as SeatView]) {
    const p = planSuccession({ seat, mode: signed(mode, ["role:worker"]), candidates: [helper] });
    assert.equal(p.action, "hold", `${mode} ${seat.state}: neither appointed nor offered`);
    assert.match(p.reason, /not chosen: helper \(role worker\)/);
  }
  const p = planSuccession({ seat: stale, mode: signed("yolo", ["role:worker"]), candidates: [helper, cand("dev")] });
  assert.deepEqual(p.action === "appoint" && [p.agent, p.ranked.map((c) => c.agent)], ["dev", ["dev"]]);
  const kept = planSuccession({ seat: { ...vacant, headAgent: "helper" }, mode: signed("yolo"), candidates: [helper, cand("dev")] });
  assert.deepEqual(kept.action === "appoint" && kept.agent, "helper", "the lapsed holder was appointed on purpose");
});

// ---- the home-host pass ----------------------------------------------------------------------------------------------

test("T594 AC1/AC4 (T892): the pass returns a lapsed office to its live holder, with no ballot and no change to its lease or inbox", t => {
  const w = world(t);
  w.mode("balanced");
  w.lead("solo", 60 * S); // expires at T0 + 60 s; T892: its live holder keeps the office
  const lease = w.member("solo", { at: w.T0 + 100 * S });
  w.n.send({ from: "other", to: ["solo"], subject: "personal", body: "for solo itself" });
  const leaseBefore = { ...(w.n.store.db.prepare("SELECT * FROM identity_leases WHERE name='solo'").get() as object) };
  const mailBefore = w.messages();
  assert.equal(leadState(w.n, w.project, new Date(w.T0 + 100 * S), { inspect: w.inspect }).state, "expired");

  const [r] = w.pass(w.T0 + 100 * S);
  assert.deepEqual([r!.outcome, r!.agent, r!.control, r!.notify, r!.epoch], ["appointed", "solo", "lead.fill-vacancy", "digest", 2]);
  assert.deepEqual(w.seatRows(), ["1:owner", "2:appointment"]);
  assert.equal(w.messages(), mailBefore, "no ballot, nomination or voting message was sent");
  // Same-session continuity: the persona, its lease (token, session, claim time) and its own inbox are untouched.
  assert.deepEqual({ ...(w.n.store.db.prepare("SELECT * FROM identity_leases WHERE name='solo'").get() as object) }, leaseBefore);
  assert.equal(lease.token, (leaseBefore as { token: string }).token);
  assert.equal(w.n.inbox("solo").filter((m) => m.subject === "personal").length, 1, "its own mail stays in its own inbox");
  // It now reads the office on top of its own work.
  assert.equal(projectReader(w.n, w.office, new Date(w.T0 + 101 * S))?.lead?.agent, "solo");
  assert.deepEqual(projectsLedBy(w.n, "solo", new Date(w.T0 + 101 * S)).map((m) => m.slot), [w.office]);
  const audit = w.audits("lead.succession");
  assert.deepEqual([audit.length, audit[0].outcome, audit[0].notify, audit[0].ranked], [1, "appointed", "digest", ["solo"]]);
  // A second pass finds the seat live and does nothing.
  assert.equal(w.pass(w.T0 + 160 * S)[0]!.outcome, "held");
  assert.deepEqual(w.seatRows(), ["1:owner", "2:appointment"]);
});

test("T594 AC1/AC4: tied live members rank deterministically by the signed order, verified run age, then name", t => {
  const w = world(t);
  w.mode("yolo", ["codex"]);
  w.lead("dee", 60 * S); // T892: the lapsed holder keeps it; the audit still records the full ranking after it
  const at = w.T0 + 100 * S;
  w.member("amy", { at, runStart: w.T0 - 7_200 * S });
  w.member("bob", { at, runStart: w.T0 - 9_000 * S, forgedStart: true }); // older on paper, but its run start does not verify
  w.member("cal", { at, runStart: w.T0 - 3_600 * S });
  w.member("dee", { at, cli: "codex", runStart: w.T0 - 60 * S });
  w.member("outsider", { at, project: w.checkout("elsewhere") }); // live, but not a member of this project
  const cands = successionCandidates(w.n, w.key, at, { inspect: w.inspect });
  assert.deepEqual(cands.map((c) => c.agent).sort(), ["amy", "bob", "cal", "dee"]);
  assert.equal(cands.find((c) => c.agent === "bob")!.runStartMs, null, "an unverified run start is unknown, not old");
  assert.equal(cands.find((c) => c.agent === "amy")!.runStartMs, w.T0 - 7_200 * S);
  assert.deepEqual(rankCandidates(cands, ["codex"]).map((c) => c.agent), ["dee", "amy", "cal", "bob"]);
  const [r] = w.pass(at);
  assert.deepEqual([r!.outcome, r!.agent, r!.notify], ["appointed", "dee", "audit"]);
  assert.deepEqual(w.audits("lead.succession")[0].ranked, ["dee", "amy", "cal", "bob"]);
});

test("T1189 cleocode regression: the only live member is a worker; the seat of the ended lead stays, and the owner can still appoint the worker", t => {
  const w = world(t);
  w.mode("yolo");
  w.staleHead("old-lead");
  const at = w.T0 + 1_800 * S;
  w.member("deputy", { at, role: "worker" });
  w.member("t7-helper", { at });
  w.n.setMailboxKind("t7-helper", { lifetime: "ephemeral", task: "T7" }, { owner: true });
  w.member("mixed", { at, role: "worker" }); // recorded as a reviewer, but its session registered as a worker
  w.n.setMailboxKind("mixed", { lifetime: "persistent", role: "reviewer" }, { owner: true });
  w.procs.set(HEAD_PID, { alive: false, start: null });
  const r = w.pass(at)[0]!;
  assert.deepEqual([r.outcome, r.control, r.epoch], ["held", "lead.replace-stale", 1]);
  assert.match(r.reason, /mixed \(role worker\)/);
  assert.match(r.reason, /deputy \(role worker\)/);
  assert.match(r.reason, /t7-helper \(ephemeral mailbox\)/);
  assert.deepEqual(w.seatRows(), ["1:owner"]);
  w.lead("deputy");
  const s = leadState(w.n, w.project, new Date(at), { inspect: w.inspect });
  assert.deepEqual([s.state, s.head?.agent], ["live", "deputy"]);
  assert.equal(w.pass(at)[0]!.outcome, "held", "the next pass leaves the owner's choice alone");
  assert.equal(leadState(w.n, w.project, new Date(at), { inspect: w.inspect }).head?.agent, "deputy");
});

/** old-lead was replaced by next while its chat was closed; `comeBack` opens a chat under its name again. */
function replaced(t: TestContext, mode: LeadMode = "yolo") {
  const w = world(t);
  w.mode(mode);
  w.staleHead("old-lead");
  const at = w.T0 + 1_800 * S;
  w.member("next", { at });
  w.procs.set(HEAD_PID, { alive: false, start: null });
  assert.deepEqual([w.pass(at)[0]!.outcome, w.pass(at)[0]!.outcome], ["appointed", "held"]);
  const later = at + 60 * S;
  const comeBack = (sessionId = "s-old-lead") => {
    w.procs.set(HEAD_PID + 1, { alive: true, start: "back-birth" }); w.set(later);
    w.leases().claim("old-lead", { pid: HEAD_PID + 1, start: "back-birth", keyFp: fingerprint(generateKeyPair().publicKey), cli: "claude", sessionId });
    w.n.store.set(activityKey("old-lead"), JSON.stringify({ at: later, shared: false }));
  };
  const stay = () => w.n.store.db.prepare("UPDATE identity_leases SET heartbeat_at=? WHERE name='next'").run(later);
  const head = () => leadState(w.n, w.project, new Date(later), { inspect: w.inspect }).head?.agent;
  return { ...w, later, comeBack, stay, head };
}

test("T1190: the replaced lead is back in the same session: the seat returns to it once, and both are told", t => {
  for (const mode of ["yolo", "balanced"] as const) {
    const w = replaced(t, mode);
    w.stay();
    assert.equal(w.pass(w.later)[0]!.outcome, "held", "nobody is back yet");
    w.comeBack();
    const r = w.pass(w.later)[0]!;
    assert.deepEqual([r.outcome, r.agent, r.epoch, r.notify], ["appointed", "old-lead", 3, mode === "yolo" ? "audit" : "digest"]);
    assert.deepEqual(w.seatRows(), ["1:owner", "2:appointment", "3:appointment"]);
    assert.equal(w.head(), "old-lead");
    const a = w.audits("lead.succession").at(-1)!;
    assert.deepEqual([a.outcome, a.agent, a.from], ["returned", "old-lead@alpha", "next@alpha"]);
    for (const name of ["old-lead", "next"]) assert.ok(w.n.inbox(name).some((m) => /^old-lead leads .* again$/.test(m.subject)), name);
    // The key of the notice has a fixed length: a project key can be a long folder path, and a key over 100 characters is refused.
    assert.match((w.n.store.db.prepare("SELECT k FROM kv WHERE k GLOB 'idem:mbx:lead-return:*'").get() as { k: string }).k, /^idem:mbx:lead-return:[0-9A-HJKMNP-TV-Z]{26}$/);
    assert.equal(w.pass(w.later)[0]!.outcome, "held", "once");
    assert.equal(w.seatRows().length, 3);
  }
});

test("T1190: another session under the same name, or a head the owner set, changes nothing", t => {
  const other = replaced(t);
  other.stay(); other.comeBack("another-session");
  assert.equal(other.pass(other.later)[0]!.outcome, "held");
  assert.equal(other.head(), "next");
  const owned = replaced(t);
  const rec = makeLead({ project: owned.project, agent: "next", host: owned.n.host, ownerPub: owned.owner.publicKey, now: new Date(owned.later) }); // signed after the appointment, as it would be
  storeLead(owned.n, rec, owned.sign(rec));
  owned.stay(); owned.comeBack();
  assert.equal(owned.pass(owned.later)[0]!.outcome, "held");
  assert.deepEqual([owned.head(), owned.seatRows().at(-1)], ["next", "3:owner"]);
});

test("T1190: a head that has acted as lead keeps the seat and the owner is told once; strict asks too", t => {
  const audit = (w: ReturnType<typeof replaced>, event: string, detail: object) => w.n.store.db.prepare("INSERT INTO audit (at,event,detail) VALUES (?,?,?)").run(new Date(w.later).toISOString(), event, JSON.stringify(detail));
  const acts: [string, (w: ReturnType<typeof replaced>) => void][] = [
    ["opened office mail", (w) => { const { envelope } = w.n.send({ from: "boss", to: ["lead"], subject: "s", body: "b", kind: "request", project: w.project });
      assert.equal(w.n.store.db.prepare("UPDATE deliveries SET state='read', updated_at=? WHERE msg_id=? AND agent=?").run(new Date(w.later).toISOString(), envelope.id, w.office).changes, 1); }],
    ["forwarded mail", (w) => { audit(w, "message.forwarded", { by: "next@alpha" }); }],
    ["set a mailbox kind", (w) => { audit(w, "mailbox.kind", { name: "x", lifetime: "persistent", by: "next" }); }],
    ["made a mailbox ephemeral", (w) => { audit(w, "mailbox.kind", { name: "x", lifetime: "ephemeral", by: "next" }); }],
    ["moved a member's mail", (w) => { audit(w, "identity.forward", { from: "a", to: "b", authority: "lead", lead: "next@alpha" }); }],
    ["moved an inbox", (w) => { audit(w, "project.cutover", { op: "transfer", by: "next" }); }],
    ["set a control", (w) => { audit(w, "lead.control", { control: "x", by: "next" }); }],
    ["gave out work", (w) => { const { envelope } = w.n.send({ from: "next", to: ["old-lead"], subject: "s", body: "b", kind: "request", project: w.project });
      w.n.store.db.prepare("UPDATE messages SET ts=? WHERE id=?").run(new Date(w.later).toISOString(), envelope.id); }],
  ];
  for (const [what, act] of acts) {
    const w = replaced(t);
    w.stay(); act(w); w.comeBack();
    const r = w.pass(w.later)[0]!;
    assert.deepEqual([r.outcome, r.agent, r.notify], ["approval-needed", "old-lead", "owner-request"], what);
    assert.match(r.reason, /next has acted as lead since/, what);
    assert.deepEqual([w.head(), w.pass(w.later)[0]!.outcome], ["next", "held"], `${what}: asked once`);
  }
  // What any member does is not acting as lead.
  const member = replaced(t);
  member.stay(); member.comeBack();
  const { envelope } = member.n.send({ from: "next", to: ["old-lead"], subject: "s", body: "b", kind: "status", project: member.project });
  member.n.store.db.prepare("UPDATE messages SET ts=? WHERE id=?").run(new Date(member.later).toISOString(), envelope.id);
  assert.deepEqual([member.pass(member.later)[0]!.agent, member.head()], ["old-lead", "old-lead"]);
  const strict = replaced(t);
  strict.stay(); strict.mode("strict"); strict.comeBack();
  assert.equal(strict.pass(strict.later)[0]!.outcome, "approval-needed");
  assert.equal(strict.head(), "next");
});

test("T594 AC2/AC4: a stale lead is replaced at 1800 s after its last heartbeat (1799 s holds) at epoch + 1, never by an older record", t => {
  const w = world(t);
  w.mode("balanced");
  w.lead("older-lead"); // an older, still-valid owner record: never a fallback
  w.staleHead("old-lead");
  w.member("next", { at: w.T0 + 1_700 * S });
  w.procs.set(HEAD_PID, { alive: false, start: null }); // T1031: only a holder proven gone is replaced
  assert.deepEqual(w.seatRows(), ["1:owner", "2:owner"]);
  const at1799 = w.pass(w.T0 + 1_799 * S)[0]!;
  assert.deepEqual([at1799.outcome, at1799.control], ["held", "lead.replace-stale"]);
  assert.deepEqual(w.seatRows(), ["1:owner", "2:owner"]);
  const s = leadState(w.n, w.project, new Date(w.T0 + 1_800 * S), { inspect: w.inspect });
  assert.deepEqual([s.state, s.evidence, s.liveness?.heartbeat_age_s], ["stale", "lease-lost", 1800]);
  const r = w.pass(w.T0 + 1_800 * S)[0]!;
  assert.deepEqual([r.outcome, r.agent, r.control, r.epoch], ["appointed", "next", "lead.replace-stale", 3]);
  assert.deepEqual(w.seatRows(), ["1:owner", "2:owner", "3:appointment"]);
  const after = leadState(w.n, w.project, new Date(w.T0 + 1_801 * S), { inspect: w.inspect });
  assert.deepEqual([after.state, after.head?.agent, after.head?.authority], ["live", "next", "mode"]);
});

test("T1031 AC1: a stale heartbeat never replaces a running lead; its MCP exiting is not enough while its session runs; both gone is", t => {
  const w = world(t);
  w.mode("yolo");
  w.staleHead("old-lead");
  w.member("next", { at: w.T0 + 7_100 * S });
  const at = w.T0 + 7_200 * S;
  const held = () => { const r = w.pass(at)[0]!; assert.equal(r.outcome, "held", r.reason); assert.deepEqual(w.seatRows(), ["1:owner"]); };
  held(); // two hours without a heartbeat, but its process is alive
  assert.throws(() => appointLead(w.n, { project: w.project, agent: "next", expectedEpoch: 1, now: new Date(at), inspect: w.inspect }), code("LEAD_HOLDER_NOT_DEAD"));
  // The MCP process exited while its harness session still runs (this test's own process stands in for it).
  w.n.store.db.prepare("INSERT INTO sessions (agent,cli,session_id,pid,pid_start,updated_at) VALUES (?,?,?,?,?,?)")
    .run("old-lead", "claude", "s-old-lead", process.pid, procStart(process.pid), new Date(at).toISOString());
  w.procs.set(HEAD_PID, { alive: false, start: null });
  held();
  assert.throws(() => appointLead(w.n, { project: w.project, agent: "next", expectedEpoch: 1, now: new Date(at), inspect: w.inspect }), code("LEAD_HOLDER_NOT_DEAD"));
  w.n.store.db.prepare("DELETE FROM sessions WHERE agent='old-lead'").run();
  assert.deepEqual([w.pass(at)[0]!.outcome, w.seatRows()], ["appointed", ["1:owner", "2:appointment"]]);
});

test("T594 AC2: strict records once that the owner must approve and appoints nothing; unsigned does the same", t => {
  for (const m of ["strict", null] as const) {
    const w = world(t);
    if (m) w.mode(m);
    w.lead("old-lead", 60 * S);
    w.member("solo", { at: w.T0 + 100 * S });
    const [r] = w.pass(w.T0 + 100 * S);
    assert.deepEqual([r!.outcome, r!.agent, r!.notify], ["approval-needed", "solo", "owner-request"], `${m ?? "unsigned"}`);
    w.pass(w.T0 + 160 * S);
    w.pass(w.T0 + 220 * S);
    assert.deepEqual(w.seatRows(), ["1:owner"], "nothing automatic");
    const a = w.audits("lead.succession");
    assert.deepEqual([a.length, a[0].outcome, a[0].candidate], [1, "approval-needed", "solo@alpha"], "one record per episode, not one a minute");
  }
});

test("T594 AC4: concurrent passes race through the epoch CAS: one appointment, the loser is refused", t => {
  const w = world(t);
  w.mode("balanced");
  w.staleHead("old-lead");
  w.member("amy", { at: w.T0 + 1_790 * S });
  w.member("bob", { at: w.T0 + 1_790 * S });
  w.procs.set(HEAD_PID, { alive: false, start: null }); // T1031: only a holder proven gone is replaced
  const other = w.reopen();
  const at = w.T0 + 1_800 * S;
  // Pass B reads the seat, then pass A commits while B is still deciding (injected at B's first process read).
  let fired = false;
  const racing = (pid: number) => {
    if (!fired) { fired = true; const a = w.pass(at, other)[0]!; assert.equal(a.outcome, "appointed"); }
    return w.inspect(pid);
  };
  const b = w.pass(at, w.n, { inspect: racing })[0]!;
  assert.equal(b.outcome, "lost", b.reason);
  assert.match(b.reason, /epoch/);
  assert.deepEqual(w.seatRows(), ["1:owner", "2:appointment"], "exactly one appointment");
  // The plain primitive refuses a stale expected epoch the same way.
  assert.throws(() => appointLead(w.n, { project: w.project, agent: "bob", expectedEpoch: 1, now: new Date(at), inspect: w.inspect }), code("LEAD_EPOCH_STALE"));
  assert.equal(w.audits("lead.appointed").length, 1);
});

test("T594 AC4: unknown proof is refused: a lead whose liveness is unknown is held, and a candidate without verified liveness is not eligible", t => {
  const w = world(t);
  w.mode("yolo");
  w.staleHead("old-lead", "mcp-old-lead"); // a harness with no native session id: its liveness is unknown at any age
  w.member("next", { at: w.T0 + 3_500 * S });
  const r = w.pass(w.T0 + 3_600 * S)[0]!;
  assert.equal(r.outcome, "held");
  assert.match(r.reason, /stale on unknown evidence; only the owner can replace it/);
  assert.deepEqual(w.seatRows(), ["1:owner"]);
  // A vacancy with only an unverifiable candidate has no one to appoint.
  const v = world(t);
  v.mode("yolo");
  v.lead("old-lead", 60 * S);
  const pid = 930_001;
  v.n.registerAgent("ghost"); noteProject(v.n.store, "ghost", v.project, true);
  v.procs.set(pid, { alive: true, start: "ghost-birth" });
  v.leases().claim("ghost", { pid, start: "ghost-birth", keyFp: fingerprint(generateKeyPair().publicKey), cli: "claude", sessionId: "s-ghost" });
  v.procs.set(pid, { alive: null, start: null });
  const g = v.pass(v.T0 + 100 * S)[0]!;
  assert.deepEqual([g.outcome, g.control], ["held", "lead.fill-vacancy"]);
  assert.deepEqual(v.seatRows(), ["1:owner"]);
});

test("T594 AC4: a name or a heartbeat gains no authority without a mode-authorized appointment", t => {
  const w = world(t);
  w.mode("balanced");
  w.member("real-lead", { at: w.T0 });
  w.lead("real-lead");
  const project = w.project.split("/").pop()!;
  // A live member names itself <project>-lead and heartbeats; another member registers the role "lead".
  w.member(`${project}-lead`, { at: w.T0 + 30 * S, role: "lead" });
  w.member("pretender", { at: w.T0 + 30 * S, role: "lead" });
  const r = w.pass(w.T0 + 60 * S)[0]!;
  assert.deepEqual([r.outcome, r.reason], ["held", "the lead is live"]);
  assert.deepEqual(w.seatRows(), ["1:owner"]);
  assert.equal(isLead(w.n, `${project}-lead`, w.project), false);
  assert.equal(isLead(w.n, "pretender", w.project), false);
  assert.equal(projectReader(w.n, w.office)?.lead?.agent, "real-lead");
  // Mail to lead goes to the office the real lead reads, not to the self-named persona.
  const sent = w.n.send({ from: "pretender", to: ["lead"], subject: "s", body: "b", project: w.project });
  assert.deepEqual(sent.envelope.to, [w.office]);
  // With no signed mode, a vacancy and a heartbeating self-named lead still produce no appointment.
  const u = world(t);
  u.lead("old-lead", 60 * S);
  u.member(`${u.project.split("/").pop()}-lead`, { at: u.T0 + 100 * S, role: "lead" });
  assert.equal(u.pass(u.T0 + 100 * S)[0]!.outcome, "approval-needed");
  assert.deepEqual(u.seatRows(), ["1:owner"]);
});

test("T594 AC4: home collisions: the pass runs only for offices homed here, and appointLead refuses a foreign home", t => {
  const w = world(t);
  w.mode("yolo");
  w.member("solo", { at: w.T0 });
  const abroad = w.checkout("abroad"), key = resolveProject(abroad).key;
  noteProject(w.n.store, "solo", abroad, true);
  w.n.store.db.prepare("INSERT INTO project_mailboxes (key,slot,alias,home_host,source,folder,created_at) VALUES (?,?,?,?,?,?,?)")
    .run(key, slotFor(key), "abroad", "beta", "folder", abroad, new Date(w.T0).toISOString());
  assert.deepEqual(w.pass(w.T0 + 10 * S), [], "no office is homed here, so nothing is filled");
  assert.throws(() => appointLead(w.n, { project: abroad, agent: "solo", expectedEpoch: 0, now: new Date(w.T0 + 10 * S), inspect: w.inspect }), code("LEAD_NOT_HOME"));
  assert.equal(localLeadSeat(w.n.store).read(key), null);
});

// ---- AC3: one stable office ------------------------------------------------------------------------------------------

test("T594 AC3: the root name, <root>-lead, lead and role:lead are one office from every checkout, deduplicated, and follow the head", t => {
  const w = world(t, { cleo: true });
  w.mode("balanced");
  const second = w.checkout("orbit-worktree"); // another checkout of the same CLEO project
  assert.equal(resolveProject(second).key, w.key);
  w.lead("worker", 60 * S); // T892: the lapsed holder is the live member that keeps it
  w.n.registerAgent("first");
  w.member("worker", { at: w.T0 + 100 * S, project: second });
  const all = ["orbit", "orbit-lead", "lead", "role:lead", `orbit@${w.n.host}`];
  const routed = w.n.send({ from: "worker", to: all, subject: "office", body: "once", project: second });
  assert.deepEqual(routed.envelope.to, [w.office], "every spelling is the one office, before signing");
  assert.equal((w.n.store.db.prepare("SELECT count(*) c FROM deliveries WHERE msg_id=?").get(routed.envelope.id) as { c: number }).c, 1, "one copy");
  assert.equal(projectMailboxByKey(w.n.store, w.key)?.slot, w.office);
  // The head changes by succession; the office and its address do not, and the reader is the new head.
  const [r] = w.pass(w.T0 + 100 * S);
  assert.deepEqual([r!.outcome, r!.agent], ["appointed", "worker"]);
  const after = w.n.send({ from: "worker", to: all, subject: "office", body: "again", project: w.project });
  assert.deepEqual(after.envelope.to, [w.office]);
  assert.equal(projectReader(w.n, w.office, new Date(w.T0 + 101 * S))?.lead?.agent, "worker");
});

test("T594 AC3: <root>-lead never silently overwrites an existing mailbox of that name; the T806 reply exemption still holds", t => {
  const w = world(t, { cleo: true });
  w.lead("first");
  w.n.registerAgent("first");
  // No persona of that name: <root>-lead is the office.
  assert.deepEqual(rewriteProjectAliases(w.n, ["orbit-lead"]).to, [w.office]);
  // A persona named orbit-lead exists: it keeps its name and its mail, and the sender is told where the office is.
  w.n.registerAgent("orbit-lead");
  const rw = rewriteProjectAliases(w.n, ["orbit-lead", "orbit"]);
  assert.deepEqual(rw.to, ["orbit-lead", w.office]);
  assert.match(rw.notes[0] ?? "", /orbit-lead is an existing mailbox on alpha, so it receives this; the orbit project office is addressed as orbit or lead/);
  const sent = w.n.send({ from: "other", to: ["orbit-lead"], subject: "personal", body: "to the persona" });
  assert.deepEqual(sent.envelope.to, ["orbit-lead"]);
  assert.equal(w.n.inbox("orbit-lead").length, 1);
  // T806: a reply to a persona named like the project goes back to that persona, not into the office.
  w.n.registerAgent("orbit");
  const asked = w.n.send({ from: "orbit", to: ["other"], subject: "q", body: "question" });
  const reply = w.n.send({ from: "other", to: ["orbit"], subject: "re: q", body: "answer", reply_to: asked.envelope.id });
  assert.deepEqual(reply.envelope.to, [`orbit@${w.n.host}`]);
  // Another project whose folder has the same name gets no alias (no silent overwrite), and its lead tokens reach its own office.
  const otherRoot = realpathSync(mkdtempSync(join(tmpdir(), "mbx-lead-succession-other-")));
  t.after(() => rmSync(otherRoot, { recursive: true, force: true }));
  const twin = join(otherRoot, "orbit"); mkdirSync(twin);
  const twinRec = makeLead({ project: realpathSync(twin), agent: "first", host: w.n.host, ownerPub: w.owner.publicKey });
  storeLead(w.n, twinRec, w.sign(twinRec));
  const twinBox = projectMailboxByKey(w.n.store, resolveProject(realpathSync(twin)).key)!;
  assert.equal(twinBox.alias, null);
  assert.deepEqual(w.n.send({ from: "other", to: ["lead"], subject: "s", body: "b", project: realpathSync(twin) }).envelope.to, [twinBox.slot]);
  assert.notEqual(twinBox.slot, w.office);
});

test("T594: the seat view and candidates come from the T592/T593 state, so another seat backend can feed the same planner", t => {
  const w = world(t);
  w.mode("balanced");
  w.lead("old-lead", 60 * S);
  const s = leadState(w.n, w.project, new Date(w.T0 + 100 * S), { inspect: w.inspect });
  assert.deepEqual(seatViewOf(s), { state: "expired", epoch: 1, evidence: null, heartbeatAgeS: null, headAgent: "old-lead" });
});

test("T892: an owner lead record is reminded once at 7 days and once at 48 h before it lapses; a superseded one never", t => {
  const w = world(t);
  w.lead("keeper", 10 * 86_400 * S); // expires at T0 + 10 days
  const at = (days: number) => new Date(w.T0 + days * 86_400 * S);
  const sent = (days: number) => { const out: string[][] = []; sendLeadReminders(w.n, (r) => out.push([r.record.agent, r.stage]), at(days)); return out; };
  assert.deepEqual(sent(1), [], "more than 7 days left: nothing");
  sendLeadReminders(w.n, () => { throw new Error("db busy"); }, at(4));
  assert.equal(dueLeadReminders(w.n, at(4)).length, 1, "T1117: a reminder whose send failed is still due");
  assert.deepEqual(sent(4), [["keeper", "7d"]], "and the next pass sends it");
  assert.deepEqual(sent(5), [], "the 7-day notice is sent once");
  assert.deepEqual(sent(8.5), [["keeper", "48h"]]);
  assert.deepEqual(sent(9), []);
  assert.deepEqual(sent(11), [], "lapsed: no reminder");
});
