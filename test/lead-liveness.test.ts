// T593 (T588 S3): lead liveness from the shared native heartbeat (60 s cadence, 600 s stale), on a fake clock with injected
// process evidence. Liveness is an assessment: it never grants authority, and only positive evidence of absence is lease-lost.
import { spawn } from "node:child_process";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, fingerprint, generateKeyPair, signData } from "../src/crypto.ts";
import { activityKey } from "../src/identity-availability.ts";
import { identityGeneration } from "../src/identity-control.ts";
import { IdentityLeases, inspectLeaseProcess, type ProcessEvidence } from "../src/identity-leases.ts";
import { makeLead, storeLead } from "../src/lead-record.ts";
import {
  GLOBAL_SCOPE, LEAD_HEARTBEAT_MS, LEAD_STALE_MS, appointLead, leadProbe, leadSeatLabel, leadState, leadStateBrief, localLeadSeat, makeLeadMode, provenDead, storeLeadMode,
} from "../src/lead-seat.ts";
import { MCP_HEARTBEAT_MS } from "../src/mcp.ts";
import { MbxNode } from "../src/node.ts";
import { projectLeadSignal } from "../src/lead-escalation.ts";
import { _resetProcCache, procSeams, procStart } from "../src/proc.ts";

const S = 1000;
const LEAD_PID = 900_001, NEXT_PID = 900_002, CAND_PID = 900_003;
const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c;

function world(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mbx-lead-liveness-")));
  const n = new MbxNode(join(root, "home"), { host: "alpha", bind: "127.0.0.1", port: 0 });
  const owner = generateKeyPair(), peer = generateKeyPair();
  const opened: MbxNode[] = [n];
  t.after(() => { for (const x of opened) try { x.close(); } catch { /* closed */ } rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  n.addApprovedPeer({ host: "ownerhost", pubkey: peer.publicKey, owner_pubkey: owner.publicKey, addr: "127.0.0.1:1" }, "test");
  n.adoptOwner("ownerhost");
  const project = join(root, "project");
  mkdirSync(project);
  for (const name of ["first-lead", "candidate"]) n.registerAgent(name);
  const sign = (rec: unknown) => signData(owner.privateKey, canonical(rec));
  const rec = makeLeadMode({ mode: "balanced", scope: GLOBAL_SCOPE, gen: 1, ownerPub: owner.publicKey });
  storeLeadMode(n, rec, sign(rec));
  // The fake clock and process table: the only sources of time and process truth in these tests.
  const T0 = Date.now();
  let clock = T0;
  const procs = new Map<number, ProcessEvidence>([[LEAD_PID, { alive: true, start: "lead-birth" }], [CAND_PID, { alive: true, start: "cand-birth" }]]);
  const inspect = (pid: number): ProcessEvidence => procs.get(pid) ?? { alive: null, start: null };
  const leases = () => new IdentityLeases(n.store, { clock: () => clock, inspect });
  const claim = (agent: string, pid: number, cli = "claude", sessionId = `s-${agent}`) =>
    leases().claim(agent, { pid, start: procs.get(pid)!.start!, keyFp: fingerprint(generateKeyPair().publicKey), cli, sessionId });
  const lead = (agent = "first-lead", host = n.host) => { const r = makeLead({ project, agent, host, ownerPub: owner.publicKey, now: new Date(T0) }); return storeLead(n, r, sign(r)); };
  const state = (at: number, node = n) => leadState(node, project, new Date(at), { inspect });
  const reopen = () => { const x = new MbxNode(n.home, { host: "alpha", bind: "127.0.0.1", port: 0 }); opened.push(x); return x; };
  return { n, project, T0, set: (ms: number) => { clock = ms; }, procs, inspect, leases, claim, lead, state, reopen };
}

const verdict = (s: ReturnType<typeof leadState>) => [s.state, s.evidence, s.liveness?.state];

test("T593 AC1/AC2: the cadence is the shared MCP heartbeat and the stale threshold is 600 s", () => {
  assert.equal(LEAD_HEARTBEAT_MS, 60_000);
  assert.equal(LEAD_HEARTBEAT_MS, MCP_HEARTBEAT_MS, "no lead-specific timer: the MCP lease heartbeat is the cadence");
  assert.equal(LEAD_STALE_MS, 600_000);
});

test("T593 AC1/AC2: an active lead names its exact native session and holder generation, without the token", t => {
  const w = world(t);
  w.lead();
  const lease = w.claim("first-lead", LEAD_PID);
  w.n.store.set(activityKey("first-lead"), JSON.stringify({ at: w.T0 + 20 * S, shared: false }));
  const s = w.state(w.T0 + 30 * S);
  assert.deepEqual(verdict(s), ["live", null, "active"]);
  assert.deepEqual(s.liveness?.session, { cli: "claude", session_id: "s-first-lead" });
  assert.equal(s.liveness?.generation, identityGeneration(lease.token));
  assert.deepEqual([s.liveness?.scope, s.liveness?.home, s.liveness?.authoritative, s.liveness?.heartbeat_age_s, s.liveness?.cadence_s, s.liveness?.stale_after_s],
    ["native", "alpha", true, 30, 60, 600]);
  assert.doesNotMatch(JSON.stringify(s), new RegExp(lease.token), "the lease token never leaves");
});

test("T593 AC2: an idle-but-alive lead (fresh heartbeat, no mbx activity) is live, not stale", t => {
  const w = world(t);
  w.lead();
  w.claim("first-lead", LEAD_PID);
  w.n.store.set(activityKey("first-lead"), JSON.stringify({ at: w.T0 - 3_600 * S, shared: false }));
  w.set(w.T0 + 590 * S); w.leases().renew("first-lead", w.n.store.db.prepare("SELECT token FROM identity_leases").get()!.token as string);
  assert.deepEqual(verdict(w.state(w.T0 + 600 * S)), ["live", null, "idle"]);
});

test("T593 AC2/AC4: the 600 s boundary: 599 s is live, 600 s and 601 s are stale, unproven while the holder runs (T1031)", t => {
  const w = world(t);
  w.lead();
  w.claim("first-lead", LEAD_PID); // heartbeat_at = T0
  assert.deepEqual(verdict(w.state(w.T0 + 599 * S)), ["live", null, "idle"]);
  assert.deepEqual(verdict(w.state(w.T0 + 600 * S)), ["stale", "unknown", "stale"]);
  const late = w.state(w.T0 + 601 * S);
  assert.deepEqual(verdict(late), ["stale", "unknown", "stale"]);
  assert.equal(late.liveness?.heartbeat_age_s, 601);
  assert.match(late.reason!, /not heartbeated for 601 s/);
  // T1031: a lease the sweep expired for the missing heartbeat is judged by its process too, not by the expiry.
  w.n.store.db.prepare("UPDATE identity_leases SET released_at=?, release_reason='idle'").run(w.T0 + 601 * S);
  assert.deepEqual(verdict(w.state(w.T0 + 700 * S)), ["stale", "unknown", "stale"]);
  w.procs.set(LEAD_PID, { alive: false, start: null });
  assert.deepEqual(verdict(w.state(w.T0 + 700 * S)), ["stale", "lease-lost", "dead"]);
});

test("T593 AC4: only the shared MCP heartbeat renews; reading liveness and mbx activity never do", t => {
  const w = world(t);
  w.lead();
  const { token } = w.claim("first-lead", LEAD_PID);
  // The MCP heartbeat (IdentityLeases.renew, every 60 s) keeps the lead fresh well past 600 s from its claim.
  for (let at = w.T0 + 60 * S; at <= w.T0 + 1_200 * S; at += 60 * S) { w.set(at); w.leases().renew("first-lead", token); }
  assert.deepEqual(verdict(w.state(w.T0 + 1_200 * S + 599 * S)), ["live", null, "idle"]);
  // Reads are read-only: no lease, heartbeat or kv change, however often they run.
  const snap = () => JSON.stringify([w.n.store.db.prepare("SELECT * FROM identity_leases").all(), w.n.store.db.prepare("SELECT k,v FROM kv ORDER BY k").all()]);
  const before = snap();
  for (let i = 0; i < 5; i++) { w.state(w.T0 + 1_300 * S); leadStateBrief(w.n, w.project); }
  assert.equal(snap(), before);
  // mbx activity alone (a hook, a tool call) is not a heartbeat: the beat stopped at 1200 s, so 1800 s is stale.
  w.n.store.set(activityKey("first-lead"), JSON.stringify({ at: w.T0 + 1_790 * S, shared: false }));
  assert.deepEqual(verdict(w.state(w.T0 + 1_800 * S)), ["stale", "unknown", "stale"]);
});

test("T593 AC2/AC4: a shared MCP renewing a quiet conversation is connector health, unknown, and never replaced", t => {
  const w = world(t);
  w.lead();
  const { token } = w.claim("first-lead", LEAD_PID, "codex", "s-shared-thread");
  w.n.store.set(activityKey("first-lead"), JSON.stringify({ at: w.T0, shared: true }));
  w.set(w.T0 + 660 * S); w.leases().renew("first-lead", token);
  const s = w.state(w.T0 + 700 * S);
  assert.deepEqual(verdict(s), ["stale", "unknown", "unknown"]);
  assert.match(s.reason!, /connector health/);
  w.claim("candidate", CAND_PID);
  assert.throws(() => appointLead(w.n, { project: w.project, agent: "candidate", expectedEpoch: 1, now: new Date(w.T0 + 700 * S), inspect: w.inspect }), code("LEAD_SEAT_UNKNOWN"));
});

test("T593 AC2: released, dead and reused-PID holders are lease-lost; a released lease whose session still runs is unknown", t => {
  const w = world(t);
  w.lead();
  const { token } = w.claim("first-lead", LEAD_PID);
  w.procs.set(LEAD_PID, { alive: false, start: null });
  assert.deepEqual(verdict(w.state(w.T0 + 10 * S)), ["stale", "lease-lost", "dead"]);
  w.procs.set(LEAD_PID, { alive: true, start: "someone-else" });
  assert.deepEqual(verdict(w.state(w.T0 + 10 * S)), ["stale", "lease-lost", "pid-reused"]);
  w.procs.set(LEAD_PID, { alive: null, start: null });
  assert.deepEqual(verdict(w.state(w.T0 + 10 * S)), ["stale", "unknown", "unknown"], "unreadable process evidence is unknown, never dead");
  w.procs.set(LEAD_PID, { alive: true, start: "lead-birth" });
  w.set(w.T0 + 20 * S); assert.ok(w.leases().release("first-lead", token));
  assert.deepEqual(verdict(w.state(w.T0 + 30 * S)), ["stale", "lease-lost", "released"]);
  // T699: the same native session still running (an evicted MCP) is not proof the lead is gone.
  w.n.store.db.prepare("INSERT INTO sessions (agent,cli,session_id,pid,pid_start,updated_at) VALUES (?,?,?,?,?,?)")
    .run("first-lead", "claude", "s-first-lead", process.pid, procStart(process.pid), new Date(w.T0 + 25 * S).toISOString());
  const s = w.state(w.T0 + 30 * S);
  assert.deepEqual([...verdict(s), s.liveness?.session_running], ["stale", "unknown", "released", true]);
  // A lease the sweep expired for its own reason keeps that reason.
  w.n.store.db.prepare("UPDATE identity_leases SET release_reason='pid-reused'").run();
  assert.deepEqual(verdict(w.state(w.T0 + 30 * S)), ["stale", "unknown", "pid-reused"], "T1031: its session still runs");
  w.n.store.db.prepare("DELETE FROM sessions WHERE agent='first-lead'").run();
  assert.deepEqual(verdict(w.state(w.T0 + 30 * S)), ["stale", "lease-lost", "pid-reused"]);
});

test("T1101: the same lead reclaims a killed holder immediately, but silence cannot displace it", async t => {
  const w = world(t);
  w.lead();
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
  t.after(() => { if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); });
  await once(child, "spawn");
  const pid = child.pid!;
  const start = inspectLeaseProcess(pid).start;
  assert.ok(start);
  const leases = new IdentityLeases(w.n.store), name = "first-lead";
  const holder = { cli: "claude", keyFp: fingerprint(generateKeyPair().publicKey), pid, start, sessionId: "before" };
  const old = leases.claim(name, holder);
  const claim = { project: w.project, agent: name, expectedEpoch: 1, claiming: true };
  assert.throws(() => appointLead(w.n, { ...claim, now: new Date(old.heartbeat_at + LEAD_STALE_MS + 1) }), code("LEAD_HOLDER_NOT_DEAD"));

  const exit = once(child, "exit"), began = performance.now();
  assert.ok(child.kill("SIGKILL"));
  await exit;
  // Allow the normal one-second process cache to turn over. Do not age the heartbeat.
  while (inspectLeaseProcess(pid).alive !== false && performance.now() - began < 30_000) await delay(25);
  const next = { ...holder, pid: process.pid, start: inspectLeaseProcess(process.pid).start!, sessionId: "after" };
  const probe = leadProbe(w.n, w.project);
  const result = leases.prepare([name], [next.pid], () => w.n.store.tx(() => {
    const { appointment } = appointLead(w.n, { ...claim, ...probe });
    leases.claim(name, next);
    return appointment;
  }));
  assert.deepEqual([result.epoch, leadState(w.n, w.project).liveness?.session?.session_id], [2, "after"]);
  assert.equal(w.n.store.db.prepare("SELECT count(*) AS n FROM audit WHERE event='lead.appointed' AND json_extract(detail,'$.epoch')=2").get()!.n, 1);
  assert.throws(() => appointLead(w.n, claim), code("LEAD_EPOCH_STALE"));
  assert.throws(() => leases.renew(name, old.token), code("IDENTITY_LEASE_LOST"));
});

test("T1101: only a verified change of birth allows a fresh same-name claim on a reused pid", t => {
  const w = world(t);
  w.lead();
  const name = "first-lead";
  const claim = { project: w.project, agent: name, expectedEpoch: 1, claiming: true, inspect: w.inspect };
  w.procs.set(LEAD_PID, { alive: true, start: "ps-utc:Fri Dec 25 10:00:00 2026" });
  w.claim(name, LEAD_PID);
  w.procs.set(LEAD_PID, { alive: null, start: null });
  assert.throws(() => appointLead(w.n, claim), code("LEAD_SEAT_UNKNOWN"));
  w.procs.set(LEAD_PID, { alive: true, start: null });
  assert.throws(() => appointLead(w.n, claim), code("LEAD_SEAT_UNKNOWN"));
  w.procs.set(LEAD_PID, { alive: true, start: "ps-utc:Fri Dec 25 11:00:00 2026" });
  assert.throws(() => appointLead(w.n, { ...claim, agent: "candidate" }), code("LEAD_HOLDER_NOT_DEAD"));
  assert.equal(appointLead(w.n, claim).appointment.epoch, 2);
});

test("T1101: a missing recorded birth or a surviving harness keeps the fresh seat", t => {
  const w = world(t);
  w.lead();
  const name = "first-lead";
  const claim = { project: w.project, agent: name, expectedEpoch: 1, claiming: true, inspect: w.inspect };
  w.claim(name, LEAD_PID);
  w.procs.set(LEAD_PID, { alive: false, start: null });
  w.n.store.db.prepare("UPDATE identity_leases SET holder_start='' WHERE name=?").run(name);
  assert.throws(() => appointLead(w.n, claim), code("LEAD_HOLDER_NOT_DEAD"));
  w.n.store.db.prepare("UPDATE identity_leases SET holder_start=? WHERE name=?").run("ps-utc:Fri Dec 25 10:00:00 2026", name);
  w.n.store.db.prepare("INSERT INTO sessions (agent,cli,session_id,pid,pid_start,updated_at) VALUES (?,?,?,?,?,?)")
    .run(name, "claude", "s-first-lead", process.pid, procStart(process.pid), new Date().toISOString());
  assert.throws(() => appointLead(w.n, claim), code("LEAD_HOLDER_NOT_DEAD"));
  assert.equal(w.state(w.T0).epoch, 1);
  // The same name leading from another host: nothing here proves that holder gone.
  w.n.store.db.prepare("DELETE FROM sessions WHERE agent=?").run(name);
  w.lead(name, "ownerhost");
  assert.throws(() => appointLead(w.n, { ...claim, expectedEpoch: w.state(w.T0).epoch }), code("LEAD_SEAT_UNKNOWN"));
});

test("T1101: an unreadable process table never proves the lead's harness session ended", t => {
  const w = world(t);
  w.lead();
  w.procs.set(LEAD_PID, { alive: true, start: "ps-utc:Fri Dec 25 10:00:00 2026" });
  w.claim("first-lead", LEAD_PID);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" });
  const seams = { ...procSeams };
  t.after(() => { Object.assign(procSeams, seams); _resetProcCache(); child.kill("SIGKILL"); });
  _resetProcCache();
  w.n.store.db.prepare("INSERT INTO sessions (agent,cli,session_id,pid,pid_start,updated_at) VALUES (?,?,?,?,?,?)")
    .run("first-lead", "claude", "s-first-lead", child.pid!, procStart(child.pid!), new Date().toISOString());
  w.procs.set(LEAD_PID, { alive: false, start: null }); // only the MCP server died
  const claim = () => appointLead(w.n, { project: w.project, agent: "first-lead", expectedEpoch: 1, claiming: true, inspect: w.inspect });
  assert.throws(claim, code("LEAD_HOLDER_NOT_DEAD"));
  _resetProcCache();
  procSeams.platform = "darwin"; // Linux reads /proc, never ps
  procSeams.ps = () => { throw new Error("ETIMEDOUT"); };
  assert.equal(w.state(w.T0 + 5 * S).liveness?.session_running, undefined);
  assert.equal(provenDead(w.state(w.T0 + 700 * S).liveness), false, "nor after 600 s");
  assert.throws(claim, code("LEAD_HOLDER_NOT_DEAD"));
});

for (const fails of [1, 2]) test(`T1104: a failed process table read among successful ones never reads as an ended session (read ${fails} fails)`, t => {
  const w = world(t);
  w.lead();
  w.procs.set(LEAD_PID, { alive: true, start: "ps-utc:Fri Dec 25 10:00:00 2026" });
  w.claim("first-lead", LEAD_PID);
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 60000)"], { stdio: "ignore" }), seams = { ...procSeams };
  t.after(() => { Object.assign(procSeams, seams); _resetProcCache(); child.kill("SIGKILL"); });
  _resetProcCache();
  const start = "Fri Dec 25 10:00:00 2026";
  w.n.store.db.prepare("INSERT INTO sessions (agent,cli,session_id,pid,pid_start,updated_at) VALUES (?,?,?,?,?,?)")
    .run("first-lead", "claude", "s-first-lead", child.pid!, start, new Date().toISOString());
  w.procs.set(LEAD_PID, { alive: false, start: null }); // only the MCP server died
  _resetProcCache();
  procSeams.platform = "darwin"; // Linux reads /proc, never ps
  let reads = 0, clock = Date.now();
  procSeams.ps = () => { if (++reads === fails) throw new Error("ETIMEDOUT"); return `${child.pid} 1 ${start}\n`; };
  t.mock.method(Date, "now", () => clock += 3000); // the cached table has always expired by the next read
  const running = w.state(w.T0 + 5 * S).liveness?.session_running;
  assert.equal(reads, 1, "one read decides, so no other read can hide its failure");
  assert.equal(running, fails === 1 ? undefined : true);
});

for (const [what, leaseId] of [["a provisional lease id", `mcp-${LEAD_PID}`], ["an id from before /clear", "native-0"]] as const)
  test(`T1101: a live harness session is found when the lease still has ${what}`, t => {
    const w = world(t);
    w.lead();
    w.procs.set(LEAD_PID, { alive: true, start: "ps-utc:Fri Dec 25 10:00:00 2026" });
    w.claim("first-lead", LEAD_PID, "claude", leaseId);
    w.n.bindSession({ agent: "first-lead", cli: "claude", session_id: "native-1", cwd: w.project, pid: process.pid }); // the harness's own hook
    w.procs.set(LEAD_PID, { alive: false, start: null });
    assert.equal(w.state(w.T0 + 5 * S).liveness?.session_running, true);
    const claim = () => appointLead(w.n, { project: w.project, agent: "first-lead", expectedEpoch: 1, claiming: true, inspect: w.inspect });
    assert.throws(claim, code("LEAD_HOLDER_NOT_DEAD"));
    w.n.store.db.prepare("DELETE FROM sessions WHERE agent='first-lead'").run();
    assert.equal(claim().appointment.epoch, 2);
  });

test("T593 AC2: a harness without a native session id is unknown", t => {
  const w = world(t);
  w.lead();
  w.claim("first-lead", LEAD_PID, "claude", `mcp-${LEAD_PID}`);
  assert.deepEqual(verdict(w.state(w.T0 + 10 * S)), ["stale", "unknown", "unknown"]);
});

test("T1036: a retained native binding protects a reconnecting lead only until its last heartbeat goes stale", t => {
  const w = world(t);
  w.lead();
  const { token } = w.claim("first-lead", LEAD_PID);
  const key = "name:claude:s-first-lead";
  w.n.store.set(key, "first-lead");
  w.set(w.T0 + 20 * S);
  assert.ok(w.leases().release("first-lead", token));
  const now = w.T0 + LEAD_STALE_MS - 1;
  const reconnecting = w.state(now, w.reopen());
  assert.deepEqual([...verdict(reconnecting), leadSeatLabel(reconnecting), provenDead(reconnecting.liveness!)],
    ["stale", "unknown", "unknown", "unverified", false]);
  assert.deepEqual(reconnecting.liveness?.unverified, { reason: "reconnecting", last_confirmed: new Date(w.T0).toISOString() });
  assert.deepEqual(verdict(w.state(now + 1)), ["stale", "lease-lost", "released"]);
  w.n.store.set(key, "candidate");
  assert.deepEqual(verdict(w.state(now)), ["stale", "lease-lost", "released"]);
  w.n.store.set(key, "first-lead");
  w.n.store.set("identity-conflict:first-lead", "1");
  assert.deepEqual(verdict(w.state(now)), ["stale", "lease-lost", "released"]);
});

test("T593 AC4: an MCP restart in the same session is a new holder generation; a daemon restart reads the same answer", t => {
  const w = world(t);
  w.lead();
  const first = w.claim("first-lead", LEAD_PID);
  const g1 = w.state(w.T0 + 10 * S).liveness?.generation;
  // The old MCP exits; its replacement in the same native session claims at 70 s.
  w.procs.set(LEAD_PID, { alive: false, start: null });
  w.procs.set(NEXT_PID, { alive: true, start: "next-birth" });
  w.set(w.T0 + 70 * S);
  const second = w.claim("first-lead", NEXT_PID);
  const s = w.state(w.T0 + 80 * S);
  assert.deepEqual(verdict(s), ["live", null, "idle"]);
  assert.equal(s.liveness?.session?.session_id, "s-first-lead");
  assert.notEqual(s.liveness?.generation, g1);
  assert.equal(g1, identityGeneration(first.token));
  assert.equal(s.liveness?.generation, identityGeneration(second.token));
  // Daemon restart: liveness lives in the store, not in a process; a reopened node gives the same verdict and generation.
  const again = w.state(w.T0 + 80 * S, w.reopen());
  assert.deepEqual([...verdict(again), again.liveness?.generation], ["live", null, "idle", s.liveness?.generation]);
});

test("T593 AC3/AC4: a partitioned paired-host lead stays unknown at any age and is never promoted over", t => {
  const w = world(t);
  const rec = w.lead("first-lead", "elsewhere");
  w.claim("candidate", CAND_PID);
  for (const after of [599, 600, 601, 3_600, 20 * 3_600]) {
    const at = w.T0 + after * S;
    const s = w.state(at);
    assert.deepEqual([...verdict(s), s.liveness?.scope, s.liveness?.heartbeat_age_s], ["stale", "unknown", "unknown", "peer", null], `after ${after} s`);
    assert.match(s.reason!, /never stale/);
    // A fresh, verified candidate session each time, so only the head's unknown liveness can refuse.
    w.set(at); w.leases().release("candidate", w.n.store.db.prepare("SELECT token FROM identity_leases WHERE name='candidate'").get()!.token as string);
    w.claim("candidate", CAND_PID);
    assert.throws(() => appointLead(w.n, { project: w.project, agent: "candidate", expectedEpoch: 1, now: new Date(at), inspect: w.inspect }), code("LEAD_SEAT_UNKNOWN"));
  }
  assert.equal(localLeadSeat(w.n.store).read(w.project)?.epoch, 1, "no phantom promotion was written");
  assert.equal(leadState(w.n, w.project).head?.id, rec.id);
});

test("T593 AC3: availability is scoped by the project key and its authoritative home", t => {
  const w = world(t);
  w.lead();
  w.claim("first-lead", LEAD_PID);
  const s = w.state(w.T0 + 10 * S);
  assert.deepEqual([s.liveness?.home, s.liveness?.authoritative], ["alpha", true]);
  assert.equal(w.n.store.db.prepare("UPDATE project_mailboxes SET home_host='beta' WHERE key=?").run(s.key).changes, 1, "the lead's project mailbox is keyed by the stable project key");
  const away = w.state(w.T0 + 10 * S);
  assert.deepEqual([away.liveness?.home, away.liveness?.authoritative, away.state], ["beta", false, "live"]);
  // Stale evidence seen from a non-home host still cannot appoint: only the home serializes the seat.
  w.claim("candidate", CAND_PID);
  assert.throws(() => appointLead(w.n, { project: w.project, agent: "candidate", expectedEpoch: 1, now: new Date(w.T0 + 700 * S), inspect: w.inspect }), code("LEAD_NOT_HOME"));
});

test("T593 AC2/AC4: stale lease-lost evidence allows replacement; a candidate without verified native liveness is refused", t => {
  const w = world(t);
  w.lead();
  w.claim("first-lead", LEAD_PID);
  const at = new Date(w.T0 + 700 * S);
  // The candidate claimed at T0 too and never heartbeated: its own heartbeat is stale, so it is not a verified live session.
  w.claim("candidate", CAND_PID);
  assert.throws(() => appointLead(w.n, { project: w.project, agent: "candidate", expectedEpoch: 1, now: at, inspect: w.inspect }), code("LEAD_CANDIDATE"));
  w.set(at.getTime() - 30 * S); w.leases().renew("candidate", w.n.store.db.prepare("SELECT token FROM identity_leases WHERE name='candidate'").get()!.token as string);
  w.procs.set(CAND_PID, { alive: null, start: null });
  assert.throws(() => appointLead(w.n, { project: w.project, agent: "candidate", expectedEpoch: 1, now: at, inspect: w.inspect }), code("LEAD_CANDIDATE"), "unknown candidate evidence fails closed");
  w.procs.set(CAND_PID, { alive: true, start: "cand-birth" });
  w.procs.set(LEAD_PID, { alive: false, start: null });
  const { appointment } = appointLead(w.n, { project: w.project, agent: "candidate", expectedEpoch: 1, now: at, inspect: w.inspect });
  assert.deepEqual([appointment.epoch, appointment.control, appointment.agent], [2, "lead.replace-stale", "candidate"]);
  // Liveness took no lease: the old lead's lease row is untouched by the appointment.
  assert.equal((w.n.store.db.prepare("SELECT released_at FROM identity_leases WHERE name='first-lead'").get() as { released_at: number | null }).released_at, null);
});

test("T976 AC3: a fresh heartbeat whose liveness cannot be verified is labeled unverified (with its reason and last confirmation), never stale", t => {
  const w = world(t);
  w.lead();
  w.claim("first-lead", LEAD_PID, "claude", `mcp-${LEAD_PID}`); // right after a reconnect: the provisional session id
  const fresh = w.T0 + 29 * S;
  const s = w.state(fresh);
  assert.deepEqual(verdict(s), ["stale", "unknown", "unknown"], "the seat verdict is unchanged: succession still refuses unknown evidence");
  assert.equal(leadSeatLabel(s), "unverified");
  assert.deepEqual(s.liveness?.unverified, { reason: "reconnecting", last_confirmed: new Date(w.T0).toISOString() });
  const sig = projectLeadSignal(w.n, w.project, new Date(fresh), { inspect: w.inspect }, s);
  assert.deepEqual([sig.signal, sig.level], ["unverified", "info"]);
  assert.match(sig.summary, /^LEAD UNVERIFIED \(reconnecting\): first-lead@alpha heartbeated 29 s ago, last confirmed .*; not stale/);
  assert.doesNotMatch(sig.summary, /STALE/);
  // An unreadable holder process with a fresh heartbeat is the same transient state.
  w.n.store.db.prepare("UPDATE identity_leases SET session_id='s-first-lead'").run();
  w.procs.set(LEAD_PID, { alive: null, start: null });
  assert.equal(w.state(fresh).liveness?.unverified?.reason, "process-unverified");
  // Real stale detection is not weakened: 600 s is stale (unproven while its process runs, T1031), and a dead or reused pid says so.
  w.procs.set(LEAD_PID, { alive: true, start: "lead-birth" });
  const old = w.state(w.T0 + 600 * S);
  assert.deepEqual([...verdict(old), leadSeatLabel(old), old.liveness?.unverified], ["stale", "unknown", "stale", "stale", undefined]);
  assert.equal(projectLeadSignal(w.n, w.project, new Date(w.T0 + 600 * S), { inspect: w.inspect }, old).signal, "stale");
  w.procs.set(LEAD_PID, { alive: false, start: null });
  assert.deepEqual([...verdict(w.state(fresh)), leadSeatLabel(w.state(fresh))], ["stale", "lease-lost", "dead", "stale"]);
  w.procs.set(LEAD_PID, { alive: true, start: "someone-else" });
  assert.deepEqual([...verdict(w.state(fresh)), leadSeatLabel(w.state(fresh))], ["stale", "lease-lost", "pid-reused", "stale"]);
  // An mcp- lease past 600 s is not "fresh": no transient label.
  w.n.store.db.prepare("UPDATE identity_leases SET session_id=?").run(`mcp-${LEAD_PID}`);
  assert.equal(w.state(w.T0 + 700 * S).liveness?.unverified, undefined);
});

test("T976 review: a provisional mcp- lease is dead or pid-reused when its process says so, and reconnecting only inside the window", t => {
  const w = world(t);
  w.lead();
  w.claim("first-lead", LEAD_PID, "claude", `mcp-${LEAD_PID}`); // claimed and heartbeated at T0
  const in10 = w.T0 + 10 * S;
  w.procs.set(LEAD_PID, { alive: false, start: null });
  assert.deepEqual([...verdict(w.state(in10)), leadSeatLabel(w.state(in10))], ["stale", "lease-lost", "dead", "stale"]);
  w.procs.set(LEAD_PID, { alive: true, start: "someone-else" });
  assert.deepEqual([...verdict(w.state(in10)), leadSeatLabel(w.state(in10))], ["stale", "lease-lost", "pid-reused", "stale"]);
  w.procs.set(LEAD_PID, { alive: null, start: null });
  assert.equal(w.state(in10).liveness?.unverified?.reason, "reconnecting", "an unreadable holder inside the window is still reconnecting");
  w.procs.set(LEAD_PID, { alive: true, start: "lead-birth" });
  // Past the 60 s window (heartbeat still fresh at 90 s): a harness that never gave a native id is plain unknown, not reconnecting.
  const late = w.state(w.T0 + 90 * S);
  assert.deepEqual([...verdict(late), leadSeatLabel(late), late.liveness?.unverified], ["stale", "unknown", "unknown", "stale", undefined]);
  assert.match(late.reason!, /no native session id/);
  assert.equal(projectLeadSignal(w.n, w.project, new Date(w.T0 + 90 * S), { inspect: w.inspect }, late).signal, "stale");
});

test("T976 review: a shared conversation quiet for 2 h, renewed only by its MCP, stays LEAD STALE at warn", t => {
  const w = world(t);
  w.lead();
  const { token } = w.claim("first-lead", LEAD_PID, "codex", "s-shared-thread");
  w.n.store.set(activityKey("first-lead"), JSON.stringify({ at: w.T0, shared: true }));
  const at = w.T0 + 7_200 * S;
  w.n.store.db.prepare("UPDATE identity_leases SET heartbeat_at=? WHERE token=?").run(at - 30 * S, token); // only the MCP heartbeat renews it
  const s = w.state(at);
  assert.deepEqual([...verdict(s), leadSeatLabel(s), s.liveness?.unverified], ["stale", "unknown", "unknown", "stale", undefined]);
  const sig = projectLeadSignal(w.n, w.project, new Date(at), { inspect: w.inspect }, s);
  assert.deepEqual([sig.signal, sig.level], ["stale", "warn"]);
  assert.match(sig.summary, /^LEAD STALE/);
  assert.equal(leadStateBrief(w.n, w.project, { inspect: w.inspect })?.state, "stale");
});
