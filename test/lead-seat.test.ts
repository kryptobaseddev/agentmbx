// T592 (T588 S2): owner-signed autonomy modes and the epoch-fenced lead seat.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { canonical, fingerprint, generateKeyPair, signData, ulid, verifyData } from "../src/crypto.ts";
import { IdentityLeases, inspectLeaseProcess } from "../src/identity-leases.ts";
import { activeLead, makeLead, makeLeadRevocation, readLeadGuard, revokeLead, storeLead } from "../src/lead-record.ts";
import {
  GLOBAL_SCOPE, LEAD_CONTROL_CATALOG, LEAD_PROTECTED, appointLead, effectiveMode, leadState, leadStateBrief, localLeadSeat, makeLeadMode,
  modeDecision, storeLeadMode, type EffectiveMode, type LeadMode,
} from "../src/lead-seat.ts";
import { acceptPeerProjects } from "../src/project-directory.ts";
import { projectMailboxByKey } from "../src/project-mailbox.ts";
import { slotFor } from "../src/project-slot.ts";
import { MbxNode } from "../src/node.ts";
import { createOwnerKey, unlockOwnerKey } from "../src/owner.ts";

const H = 3_600_000;

function world(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mbx-lead-seat-")));
  const n = new MbxNode(join(root, "home"), { host: "alpha", bind: "127.0.0.1", port: 0 });
  const owner = generateKeyPair(), peer = generateKeyPair(), stranger = generateKeyPair();
  const opened: MbxNode[] = [n];
  t.after(() => { for (const x of opened) try { x.close(); } catch { /* closed */ } rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  n.addApprovedPeer({ host: "ownerhost", pubkey: peer.publicKey, owner_pubkey: owner.publicKey, addr: "127.0.0.1:1" }, "test");
  n.adoptOwner("ownerhost");
  const project = join(root, "project");
  mkdirSync(project);
  for (const name of ["first-lead", "second-lead", "worker"]) n.registerAgent(name);
  const sign = (rec: unknown, key = owner.privateKey) => signData(key, canonical(rec));
  const mode = (m: LeadMode | "inherit", o: { scope?: string; gen?: number; node?: MbxNode; key?: string } = {}) => {
    const node = o.node ?? n, scope = o.scope ?? GLOBAL_SCOPE;
    const gen = o.gen ?? ((node.store.db.prepare("SELECT MAX(gen) g FROM lead_modes WHERE scope=?").get(scope) as { g: number | null }).g ?? 0) + 1;
    const rec = makeLeadMode({ mode: m, scope, gen, ownerPub: owner.publicKey });
    return storeLeadMode(node, rec, sign(rec, o.key));
  };
  const lead = (agent: string, at = new Date(), ttlMs = 24 * H) => {
    const rec = makeLead({ project, agent, host: n.host, ownerPub: owner.publicKey, now: at, ttlMs });
    return storeLead(n, rec, sign(rec));
  };
  const live = (agent: string) => {
    const key = generateKeyPair();
    new IdentityLeases(n.store).claim(agent, { pid: process.pid, start: inspectLeaseProcess(process.pid).start!, keyFp: fingerprint(key.publicKey), cli: "claude", sessionId: `s-${agent}` });
  };
  const reopen = () => { const x = new MbxNode(n.home, { host: "alpha", bind: "127.0.0.1", port: 0 }); opened.push(x); return x; };
  return { n, owner, stranger, project, sign, mode, lead, live, reopen };
}

const code = (c: string) => (e: unknown) => (e as { code?: string }).code === c;

test("T592 AC1: no signed mode is balanced by default and grants no automatic leadership", t => {
  const w = world(t);
  w.live("first-lead");
  const m = effectiveMode(w.n, w.project);
  assert.deepEqual([m.mode, m.source, m.authorized], ["balanced", "default", false]);
  assert.equal(modeDecision(m, "lead.fill-vacancy").approval, "owner");
  assert.throws(() => appointLead(w.n, { project: w.project, agent: "first-lead", expectedEpoch: 0 }), code("LEAD_MODE_DENIED"));
  assert.equal(leadState(w.n, w.project).state, "none");
  assert.equal(localLeadSeat(w.n.store).read(w.project), null, "a refused appointment writes nothing");
});

test("T592 AC1: one global mode is inherited; a signed project override wins and inherit removes it", t => {
  const w = world(t);
  w.mode("yolo");
  assert.deepEqual(((m) => [m.mode, m.source, m.authorized])(effectiveMode(w.n, w.project)), ["yolo", "global", true]);
  w.mode("strict", { scope: w.project });
  assert.deepEqual(((m) => [m.mode, m.source, m.gen])(effectiveMode(w.n, w.project)), ["strict", "project", 1]);
  assert.equal(effectiveMode(w.n, "/some/other/project").mode, "yolo", "an override is project-local");
  w.live("first-lead");
  assert.throws(() => appointLead(w.n, { project: w.project, agent: "first-lead", expectedEpoch: 0 }), code("LEAD_MODE_DENIED"), "strict needs the owner's approval");
  w.mode("inherit", { scope: w.project });
  assert.deepEqual(((m) => [m.mode, m.source])(effectiveMode(w.n, w.project)), ["yolo", "global"]);
  assert.throws(() => makeLeadMode({ mode: "inherit", scope: GLOBAL_SCOPE, gen: 9, ownerPub: w.owner.publicKey }), /cannot inherit/);
});

test("T592 AC2: every mode uses the same catalog; modes differ only in approval and notification; protected controls never move", t => {
  const w = world(t);
  const decisions = new Map<string, string>();
  for (const m of ["strict", "balanced", "yolo"] as const) {
    const mode: EffectiveMode = { mode: m, source: "global", authorized: true, id: ulid(), gen: 1, scope: GLOBAL_SCOPE, fault: null, order: [] };
    const allowed = LEAD_CONTROL_CATALOG.filter((c) => modeDecision(mode, c).approval === "mode");
    // The catalog is the same list; a mode either delegates all of it (balanced, yolo) or none of it (strict).
    assert.deepEqual(allowed, m === "strict" ? [] : [...LEAD_CONTROL_CATALOG]);
    decisions.set(m, `${modeDecision(mode, "lead.fill-vacancy").approval}/${modeDecision(mode, "lead.fill-vacancy").notify}`);
    for (const p of [...LEAD_PROTECTED, "shell", "policy.set"]) assert.deepEqual(((d) => [d.approval, d.notify])(modeDecision(mode, p)), ["owner", "owner-request"], `${m} ${p}`);
  }
  assert.deepEqual(Object.fromEntries(decisions), { strict: "owner/owner-request", balanced: "mode/digest", yolo: "mode/audit" });
  void w;
});

test("T592 AC3: an automatic appointment attests the signed mode that allowed it, with the host key and no owner signature", t => {
  const w = world(t);
  const m = w.mode("balanced");
  w.live("first-lead");
  const { appointment: a, entry, decision } = appointLead(w.n, { project: w.project, agent: "first-lead", expectedEpoch: 0 });
  assert.deepEqual([a.v, a.type, a.epoch, a.prev, a.control], [2, "lead-appointment", 1, 0, "lead.fill-vacancy"]);
  assert.deepEqual(a.mode, { id: m.id, gen: 1, mode: "balanced", scope: GLOBAL_SCOPE });
  assert.equal(Object.hasOwn(a, "owner_fp"), false, "never labelled as an owner record");
  assert.equal(a.attester_fp, fingerprint(w.n.key.publicKey));
  assert.ok(verifyData(w.n.key.publicKey, canonical(a), entry.sig!));
  assert.ok(!verifyData(w.owner.publicKey, canonical(a), entry.sig!));
  assert.equal(decision.notify, "digest");
  assert.equal(activeLead(w.n, w.project)?.id, a.id);
  const s = leadState(w.n, w.project);
  assert.deepEqual([s.state, s.epoch, s.head?.authority, s.head?.agent], ["live", 1, "mode", "first-lead"]);
  const { heartbeat_age_s, ...brief } = leadStateBrief(w.n, w.project)!;
  assert.deepEqual(brief, { state: "live", evidence: null, liveness: "idle", epoch: 1, mode: "balanced", mode_source: "global", mode_signed: true });
  assert.ok(heartbeat_age_s !== null && heartbeat_age_s >= 0 && heartbeat_age_s < 600);
  const audit = w.n.store.db.prepare("SELECT detail FROM audit WHERE event='lead.appointed'").get() as { detail: string };
  assert.equal(JSON.parse(audit.detail).mode.id, m.id);
  // A live head is not taken over; lease loss makes it stale, and the same catalog then allows a fresh appointment.
  w.live("second-lead");
  assert.throws(() => appointLead(w.n, { project: w.project, agent: "second-lead", expectedEpoch: 1 }), code("LEAD_SEAT_HELD"));
  w.n.store.db.prepare("UPDATE identity_leases SET released_at=? WHERE name='first-lead'").run(Date.now());
  assert.deepEqual(((s) => [s.state, s.evidence])(leadState(w.n, w.project)), ["stale", "lease-lost"]);
  const next = appointLead(w.n, { project: w.project, agent: "second-lead", expectedEpoch: 1 });
  assert.deepEqual([next.appointment.epoch, next.appointment.control], [2, "lead.replace-stale"]);
});

test("T592 AC3/AC4: concurrent head changes have one winner; a writer holding an older epoch is refused", t => {
  const w = world(t);
  w.mode("yolo");
  w.live("first-lead"); w.live("second-lead");
  const other = w.reopen(); // a second connection to the same home authority, as a second process would hold
  const won = appointLead(w.n, { project: w.project, agent: "first-lead", expectedEpoch: 0 });
  assert.throws(() => appointLead(other, { project: w.project, agent: "second-lead", expectedEpoch: 0 }), code("LEAD_EPOCH_STALE"));
  const seat = localLeadSeat(w.n.store);
  assert.throws(() => seat.compareAndSwap(w.project, 0, { kind: "owner", ref: ulid() }), code("LEAD_EPOCH_STALE"));
  assert.equal(seat.read(w.project)?.epoch, 1);
  assert.equal(activeLead(other, w.project)?.id, won.appointment.id);
  // An owner record takes the seat at its current epoch; the earlier holder's epoch is then stale.
  const rec = w.lead("second-lead");
  assert.equal(seat.read(w.project)?.epoch, 2);
  assert.equal(activeLead(w.n, w.project)?.id, rec.id);
  assert.throws(() => seat.compareAndSwap(w.project, 1, { kind: "owner", ref: ulid() }), code("LEAD_EPOCH_STALE"));
});

test("T592 AC3/AC4: concurrent mode changes have one winner; a replayed mode record is refused", t => {
  const w = world(t);
  const other = w.reopen();
  w.mode("balanced", { gen: 1 });
  assert.throws(() => w.mode("yolo", { gen: 1, node: other }), code("LEAD_MODE_STALE"), "the concurrent signer of generation 1 loses");
  const first = w.n.store.db.prepare("SELECT record, sig FROM lead_modes WHERE gen=1").get() as { record: string; sig: string };
  w.mode("strict");
  assert.throws(() => storeLeadMode(w.n, JSON.parse(first.record), first.sig), code("LEAD_MODE_STALE"), "replay of an older generation");
  assert.equal(effectiveMode(w.n, w.project).mode, "strict");
});

test("T592 AC4: invalid signatures never set a mode, appoint a lead or shadow a valid head", t => {
  const w = world(t);
  assert.throws(() => w.mode("yolo", { key: w.stranger.privateKey }), code("LEAD_MODE_SIGNATURE"));
  assert.equal(effectiveMode(w.n, w.project).authorized, false);
  const m = w.mode("balanced");
  w.live("first-lead");
  const { appointment } = appointLead(w.n, { project: w.project, agent: "first-lead", expectedEpoch: 0 });
  // A forged revocation (stranger key) appended to the seat takes nothing away.
  const fake = makeLeadRevocation(appointment.id, w.stranger.publicKey);
  localLeadSeat(w.n.store).compareAndSwap(w.project, 1, { kind: "revoke", ref: fake.id, record: JSON.stringify(fake), sig: w.sign(fake, w.stranger.privateKey) });
  assert.equal(activeLead(w.n, w.project)?.id, appointment.id);
  // A forged appointment (not attested by the home host key) at the next epoch is unverified: it holds the seat, appoints nobody.
  const forged = { ...appointment, id: ulid(), agent: "worker", epoch: 3, prev: 2 };
  localLeadSeat(w.n.store).compareAndSwap(w.project, 2, { kind: "appointment", ref: forged.id, record: JSON.stringify(forged), sig: w.sign(forged, w.stranger.privateKey) });
  assert.equal(activeLead(w.n, w.project), null);
  assert.deepEqual(((s) => [s.state, s.evidence])(leadState(w.n, w.project)), ["stale", "unverified"], "unverified is never vacant");
  w.live("worker");
  assert.throws(() => appointLead(w.n, { project: w.project, agent: "worker", expectedEpoch: 3 }), code("LEAD_SEAT_FAULT"), "a fault is not succession");
  assert.equal(localLeadSeat(w.n.store).read(w.project)?.epoch, 3);
  // A tampered newest mode record is a fault, never a fallback to the older generation.
  w.mode("yolo");
  w.n.store.db.prepare("UPDATE lead_modes SET record=replace(record,'\"yolo\"','\"strict\"') WHERE gen=2").run();
  const e = effectiveMode(w.n, w.project);
  assert.deepEqual([e.mode, e.authorized], ["balanced", false]);
  assert.match(e.fault!, /failed verification/);
  void m;
});

for (const m of ["balanced", "yolo"] as const) test(`T592 AC3: under ${m}, a lead on another host is unseen, not stale, and is never replaced automatically`, t => {
  const w = world(t);
  w.mode(m);
  const rec = makeLead({ project: w.project, agent: "first-lead", host: "elsewhere", ownerPub: w.owner.publicKey });
  storeLead(w.n, rec, w.sign(rec));
  const s = leadState(w.n, w.project);
  assert.deepEqual([s.state, s.evidence, s.epoch, s.head?.host], ["stale", "unknown", 1, "elsewhere"]);
  assert.equal(leadStateBrief(w.n, w.project)?.evidence, "unknown");
  w.live("second-lead");
  assert.throws(() => appointLead(w.n, { project: w.project, agent: "second-lead", expectedEpoch: 1 }), code("LEAD_SEAT_UNKNOWN"));
  assert.throws(() => appointLead(w.n, { project: w.project, agent: "second-lead", expectedEpoch: 0 }), code("LEAD_EPOCH_STALE"), "the epoch CAS still applies first");
  assert.equal(localLeadSeat(w.n.store).read(w.project)?.epoch, 1, "nothing was written");
  assert.equal(activeLead(w.n, w.project)?.id, rec.id);
});

test("T592 AC3: a local head whose lease was lost is replaceable at the expected epoch only", t => {
  const w = world(t);
  w.mode("balanced");
  const rec = w.lead("first-lead"); // owner-signed, never claimed a lease here: lease-lost
  assert.deepEqual(((s) => [s.state, s.evidence, s.epoch])(leadState(w.n, w.project)), ["stale", "lease-lost", 1]);
  w.live("second-lead");
  assert.throws(() => appointLead(w.n, { project: w.project, agent: "second-lead", expectedEpoch: 0 }), code("LEAD_EPOCH_STALE"));
  const { appointment } = appointLead(w.n, { project: w.project, agent: "second-lead", expectedEpoch: 1 });
  assert.deepEqual([appointment.epoch, appointment.control], [2, "lead.replace-stale"]);
  assert.notEqual(activeLead(w.n, w.project)?.id, rec.id);
});

test("T592 AC4: a replayed older owner lead record is kept as history but cannot take the seat", t => {
  const w = world(t), now = Date.now();
  const older = makeLead({ project: w.project, agent: "first-lead", host: w.n.host, ownerPub: w.owner.publicKey, now: new Date(now - 1000) });
  const newer = w.lead("second-lead", new Date(now));
  storeLead(w.n, older, w.sign(older));
  assert.equal(activeLead(w.n, w.project)?.id, newer.id);
  assert.equal(localLeadSeat(w.n.store).read(w.project)?.ref, newer.id);
  storeLead(w.n, newer, w.sign(newer)); // storing the current record again is idempotent
  assert.equal(localLeadSeat(w.n.store).read(w.project)?.epoch, 1);
});

test("T592 AC4: legacy v1 records stay valid; migration appoints at epoch 1 and revocation never resurrects them", t => {
  const w = world(t), now = Date.now();
  // Rows written before the seat existed (an older runtime): no lead_seats row, epoch 0.
  for (const [agent, at, ttl] of [["first-lead", now - 2 * H, 24 * H], ["second-lead", now - H, H / 2]] as const) {
    const rec = makeLead({ project: w.project, agent, host: w.n.host, ownerPub: w.owner.publicKey, now: new Date(at), ttlMs: ttl });
    w.n.store.db.prepare("INSERT INTO project_leads (id,project,agent,record,sig,received_at) VALUES (?,?,?,?,?,?)").run(rec.id, rec.project, rec.agent, JSON.stringify(rec), w.sign(rec), new Date(at).toISOString());
  }
  const legacy = leadState(w.n, w.project);
  assert.deepEqual([legacy.state, legacy.epoch, legacy.head?.agent, legacy.head?.kind], ["expired", 0, "second-lead", "legacy"], "the newest authenticated designation, terminal included");
  assert.equal(activeLead(w.n, w.project), null, "an expired head never restores the older still-valid first-lead");
  w.mode("balanced");
  w.live("worker");
  const { appointment } = appointLead(w.n, { project: w.project, agent: "worker", expectedEpoch: 0 });
  assert.equal(appointment.epoch, 1);
  assert.equal(activeLead(w.n, w.project)?.agent, "worker");
  const rev = makeLeadRevocation(appointment.id, w.owner.publicKey);
  revokeLead(w.n, rev, w.sign(rev));
  const s = leadState(w.n, w.project);
  assert.deepEqual([s.state, s.epoch, s.head?.agent], ["revoked", 2, "worker"]);
  assert.equal(activeLead(w.n, w.project), null, "revoking the appointment never falls back to a legacy record");
  // A fresh owner record after that is a new head at the next epoch, as before.
  const rec = w.lead("first-lead");
  assert.deepEqual(((x) => [x.state, x.epoch, x.head?.id])(leadState(w.n, w.project)), ["stale", 3, rec.id]);
});

test("T592 AC4: a rolled-back runtime cannot write lead records behind the seat, and the seat history is append-only", t => {
  const w = world(t);
  w.mode("balanced");
  w.live("first-lead");
  appointLead(w.n, { project: w.project, agent: "first-lead", expectedEpoch: 0 });
  const old = new DatabaseSync(join(w.n.home, "mbx.db")); // an older runtime's connection: it never registers mbx_lead_protocol
  t.after(() => old.close());
  const rec = makeLead({ project: w.project, agent: "second-lead", host: w.n.host, ownerPub: w.owner.publicKey });
  assert.throws(() => old.prepare("INSERT INTO project_leads (id,project,agent,record,sig,received_at) VALUES (?,?,?,?,?,?)")
    .run(rec.id, rec.project, rec.agent, JSON.stringify(rec), w.sign(rec), new Date().toISOString()), /mbx_lead_protocol/);
  assert.throws(() => old.prepare("INSERT INTO lead_modes (scope,gen,id,record,sig,received_at) VALUES ('*',9,'x','{}','x','x')").run(), /mbx_lead_protocol/);
  assert.throws(() => old.prepare("UPDATE project_leads SET revocation='x', revocation_sig='x'").run(), /mbx_lead_protocol/);
  old.prepare("UPDATE project_leads SET project_key=project_key").run(); // the old runtime's best-effort key backfill still runs
  assert.throws(() => w.n.store.db.prepare("UPDATE lead_seats SET epoch=0").run(), /append-only/);
  assert.throws(() => w.n.store.db.prepare("DELETE FROM lead_seats").run(), /append-only/);
  assert.equal(activeLead(w.n, w.project)?.agent, "first-lead");
});

test("T1135: a warm CLI lead read needs no write lock, but an open still repairs missing state", t => {
  const w = world(t), { store, home } = w.n;
  const pass = "lead-read-fixture";
  const pub = createOwnerKey(home, pass);
  store.set("ident:old", "previous");
  store.db.exec("DELETE FROM kv WHERE k='replay:epoch'");
  const node = w.reopen();
  const epoch = node.store.get("replay:epoch");
  assert.ok(epoch);
  assert.equal(node.store.get("ident:old"), undefined);
  assert.deepEqual(store.db.prepare("SELECT pub FROM principals WHERE role='owner'").all().map(r => r.pub), [pub]);
  w.live("first-lead");
  const rec = makeLead({ project: w.project, agent: "first-lead", host: node.host, ownerPub: pub });
  storeLead(node, rec, signData(unlockOwnerKey(home, pass).privateKey, canonical(rec)));
  const before = leadState(node, w.project);
  assert.equal(before.head?.agent, "first-lead");
  const result = store.tx(() => spawnSync(process.execPath,
    [join(process.cwd(), "bin/agentmbx.js"), "lead", "state", "--project", w.project, "--json"], {
      encoding: "utf8", timeout: 20_000,
      env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_BUSY_TIMEOUT_MS: "40", MBX_NO_DESKTOP: "1", MBX_NO_UPDATE_CHECK: "1" },
    }));
  assert.equal(result.status, 0, result.stderr || result.stdout);
  const after = JSON.parse(result.stdout);
  assert.deepEqual(after.head, before.head);
  assert.equal(after.epoch, before.epoch);
  assert.equal(store.get("replay:epoch"), epoch);
});

test("T592: lead state and lead mode show are queryable from the CLI", t => {
  const w = world(t);
  w.mode("yolo");
  w.live("first-lead");
  appointLead(w.n, { project: w.project, agent: "first-lead", expectedEpoch: 0 });
  const run = (...args: string[]) => spawnSync(process.execPath, [join(process.cwd(), "bin/agentmbx.js"), "lead", ...args], { encoding: "utf8", timeout: 20_000,
    env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: w.n.home, MBX_NO_DESKTOP: "1", MBX_NO_UPDATE_CHECK: "1" } });
  const s = run("state", "--project", w.project, "--json");
  assert.equal(s.status, 0, s.stderr);
  const state = JSON.parse(s.stdout);
  assert.deepEqual([state.epoch, state.head.agent, state.head.authority, state.mode.mode], [1, "first-lead", "mode", "yolo"]);
  assert.ok(["live", "stale"].includes(state.state), "a CLI process sees the lease from the database");
  assert.ok(Object.hasOwn(state, "evidence"));
  assert.doesNotMatch(s.stdout, /"sig"|privateKey/);
  const m = run("mode", "show", "--project", w.project);
  assert.equal(m.status, 0, m.stderr);
  assert.match(m.stdout, /^yolo \(global, generation 1/);
  const show = run("show", "--project", w.project);
  assert.equal(show.status, 0, show.stderr);
});

test("T1024 AC3: a successor claim takes a proven-gone holder's office at epoch+1 under balanced; strict still needs the owner", t => {
  const w = world(t);
  w.mode("strict");
  w.lead("first-lead"); // owner-signed head at epoch 1
  const DEAD = 2_000_000_000; // a pid the probe reports gone
  const start = inspectLeaseProcess(process.pid).start!;
  new IdentityLeases(w.n.store).claim("first-lead", { pid: process.pid, start, keyFp: fingerprint(generateKeyPair().publicKey), cli: "claude", sessionId: "s-first" });
  w.n.store.db.prepare("UPDATE identity_leases SET holder_pid=?, heartbeat_at=? WHERE name='first-lead'").run(DEAD, Date.now() - 700_000);
  const inspect = (pid: number) => pid === DEAD ? { alive: false, start: null } : inspectLeaseProcess(pid);
  const claim = (expectedEpoch: number) => appointLead(w.n, { project: w.project, agent: "second-lead", expectedEpoch, inspect, claiming: true });
  // Strict is held for the owner (T1024 review): even a proven-gone holder is not replaced without the owner.
  assert.throws(() => claim(1), code("LEAD_MODE_DENIED"));
  w.mode("balanced");
  // A 600 s old heartbeat with a live MCP process is stale, not gone: a successor claim is refused.
  assert.throws(() => appointLead(w.n, { project: w.project, agent: "second-lead", expectedEpoch: 1, claiming: true,
    inspect: (pid) => pid === DEAD ? { alive: true, start } : inspectLeaseProcess(pid) }), code("LEAD_HOLDER_NOT_DEAD"));
  assert.equal(localLeadSeat(w.n.store).read(w.project)?.epoch, 1, "a refusal writes nothing");
  // Proven gone (process gone, heartbeat 700 s old, no session row): taken at epoch 2 with no owner signature.
  const { appointment, entry, decision } = claim(1);
  assert.deepEqual([entry.epoch, appointment.prev, appointment.control, appointment.mode.mode, decision.approval], [2, 1, "lead.replace-stale", "balanced", "mode"]);
  assert.equal(leadState(w.n, w.project).head?.agent, "second-lead");
  // The stale holder, still at epoch 1, is refused.
  assert.throws(() => localLeadSeat(w.n.store).compareAndSwap(w.project, 1, { kind: "owner", ref: ulid() }), code("LEAD_EPOCH_STALE"));
  assert.throws(() => claim(1), code("LEAD_EPOCH_STALE"));
  assert.equal(localLeadSeat(w.n.store).read(w.project)?.epoch, 2);
});

test("guarded owner appointment refuses intervening owner writer and cannot leave an orphan or replay a seat change", t => {
  const w = world(t), now = Date.now();
  const first = w.lead("first-lead", new Date(now - 5000));
  const expected = readLeadGuard(w.n, w.project);
  assert.deepEqual([expected.epoch, expected.ref, expected.state], [1, first.id, "active"]);
  const proposed = makeLead({ project: w.project, agent: "second-lead", host: w.n.host, ownerPub: w.owner.publicKey, now: new Date(now - 1000) });
  // A second SQLite connection commits a valid earlier-signed record while the first approval was outstanding.
  // ULID order alone cannot protect the intervening appointment.
  const intervening = makeLead({ project: w.project, agent: "worker", host: w.n.host, ownerPub: w.owner.publicKey, now: new Date(now - 2000) });
  storeLead(w.reopen(), intervening, w.sign(intervening));
  assert.ok(proposed.id > intervening.id);
  assert.throws(() => storeLead(w.n, proposed, w.sign(proposed), expected.token), code("LEAD_EPOCH_STALE"));
  assert.equal(activeLead(w.n, w.project)?.id, intervening.id);
  assert.equal(w.n.store.db.prepare("SELECT id FROM project_leads WHERE id=?").get(proposed.id), undefined);
  assert.equal(localLeadSeat(w.n.store).read(w.project)?.epoch, 2);
  const next = readLeadGuard(w.n, w.project);
  storeLead(w.n, proposed, w.sign(proposed), next.token);
  assert.equal(activeLead(w.n, w.project)?.id, proposed.id);
  assert.equal(localLeadSeat(w.n.store).read(w.project)?.epoch, 3);
  assert.throws(() => storeLead(w.n, proposed, w.sign(proposed), next.token), code("LEAD_EPOCH_STALE"));
  assert.equal(localLeadSeat(w.n.store).read(w.project)?.epoch, 3);
});

test("guarded owner appointment refuses legacy in-place revocation, expiry and authority generation change", t => {
  const w = world(t), now = Date.now();
  const first = w.lead("first-lead", new Date(now - 2000));
  const expected = readLeadGuard(w.n, w.project);
  const next = makeLead({ project: w.project, agent: "second-lead", host: w.n.host, ownerPub: w.owner.publicKey });
  const rev = makeLeadRevocation(first.id, w.owner.publicKey);
  revokeLead(w.reopen(), rev, w.sign(rev));
  assert.equal(localLeadSeat(w.n.store).read(w.project)?.epoch, expected.epoch);
  assert.throws(() => storeLead(w.n, next, w.sign(next), expected.token), code("LEAD_EPOCH_STALE"));
  const revoked = readLeadGuard(w.n, w.project);
  assert.equal(revoked.state, "revoked");
  w.mode("balanced");
  assert.throws(() => storeLead(w.n, next, w.sign(next), revoked.token), code("LEAD_EPOCH_STALE"));
  const fresh = readLeadGuard(w.n, w.project);
  storeLead(w.n, next, w.sign(next), fresh.token);
  assert.equal(activeLead(w.n, w.project)?.id, next.id);
  const live = readLeadGuard(w.n, w.project);
  assert.notEqual(readLeadGuard(w.n, w.project, new Date(next.exp)).token, live.token);
  const expiredProposal = makeLead({ project: w.project, agent: "worker", host: w.n.host, ownerPub: w.owner.publicKey, now: new Date(now - 1000), ttlMs: 1 });
  assert.throws(() => storeLead(w.n, expiredProposal, w.sign(expiredProposal), live.token), code("LEAD_EXPIRED"));
  assert.equal(localLeadSeat(w.n.store).read(w.project)?.epoch, 2);
});

test("guarded owner appointment checks prior expiry inside writer and refuses stale record IDs", t => {
  const w = world(t);
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2030-01-01T00:00:00Z") });
  const first = w.lead("first-lead", new Date(), 1000);
  const expected = readLeadGuard(w.n, w.project);
  t.mock.timers.tick(999);
  const next = makeLead({ project: w.project, agent: "second-lead", host: w.n.host, ownerPub: w.owner.publicKey });
  t.mock.timers.tick(1);
  assert.throws(() => storeLead(w.n, next, w.sign(next), expected.token), code("LEAD_EPOCH_STALE"));
  assert.equal(readLeadGuard(w.n, w.project).state, "expired");
  const fresh = readLeadGuard(w.n, w.project);
  const older = makeLead({ project: w.project, agent: "worker", host: w.n.host, ownerPub: w.owner.publicKey, now: new Date(Date.now() - 2000) });
  assert.throws(() => storeLead(w.n, older, w.sign(older), fresh.token), code("LEAD_EPOCH_STALE"));
  assert.equal(localLeadSeat(w.n.store).read(w.project)?.ref, first.id);
  assert.equal(w.n.store.db.prepare("SELECT id FROM project_leads WHERE id=?").get(older.id), undefined);
  storeLead(w.n, next, w.sign(next), fresh.token);
  assert.equal(activeLead(w.n, w.project)?.id, next.id);
});

test("guarded owner appointment refuses intervening automatic seat and wrong project/store token", t => {
  const w = world(t);
  w.mode("balanced");
  const expected = readLeadGuard(w.n, w.project);
  assert.equal(expected.state, "none");
  w.live("first-lead");
  const { appointment } = appointLead(w.n, { project: w.project, agent: "first-lead", expectedEpoch: 0 });
  const next = makeLead({ project: w.project, agent: "second-lead", host: w.n.host, ownerPub: w.owner.publicKey });
  assert.throws(() => storeLead(w.n, next, w.sign(next), expected.token), code("LEAD_EPOCH_STALE"));
  assert.equal(activeLead(w.n, w.project)?.id, appointment.id);
  const others = world(t);
  assert.throws(() => storeLead(w.n, next, w.sign(next), readLeadGuard(others.n, others.project).token), code("LEAD_EPOCH_STALE"));
  assert.equal(localLeadSeat(w.n.store).read(w.project)?.epoch, 1);
});

test("guard CLI reads exact local token and stale, epoch-only or grant-combined guarded commands refuse before signing", t => {
  const w = world(t);
  // Synthetic owner key exists only in the fixture. None of these commands may reach the signer.
  createOwnerKey(w.n.home, "lead-guard-test-fixture");
  const run = (...args: string[]) => spawnSync(process.execPath, [join(process.cwd(), "bin/agentmbx.js"), "lead", ...args], { encoding: "utf8", timeout: 20_000,
    env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: w.n.home, MBX_NO_DESKTOP: "1", MBX_NO_UPDATE_CHECK: "1" } });
  const g = run("guard", "--project", w.project, "--json");
  assert.equal(g.status, 0, g.stderr);
  const guard = JSON.parse(g.stdout);
  assert.deepEqual(guard, readLeadGuard(w.n, w.project));
  for (const [args, reason] of [
    [["--expect-seat", "0".repeat(64)], /changed; read a new guard/],
    [["--expected-epoch", "0"], /requires --expect-seat/],
    [["--expect-seat", guard.token, "--classes", "outward-reversible", "--to", "*"], /without additional grants/],
  ] as const) {
    const result = run("set", "second-lead", "--project", w.project, ...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, reason);
    assert.doesNotMatch(result.stderr, /passphrase|Touch ID/i);
  }
  assert.equal(localLeadSeat(w.n.store).read(w.project), null);
});

test("guarded appointment refuses a nonlocal recorded office at read and after approval, leaving unguarded owner behavior unchanged", t => {
  const w = world(t);
  const expected = readLeadGuard(w.n, w.project);
  const signed = makeLead({ project: w.project, agent: "second-lead", host: w.n.host, ownerPub: w.owner.publicKey });
  // Synthetic persisted remote-home row appears on a second writer while approval is outstanding.
  w.reopen().store.db.prepare("INSERT INTO project_mailboxes (key,slot,alias,home_host,source,folder,created_at) VALUES (?,?,?,?,?,?,?)")
    .run(w.project, slotFor(w.project), "project", "other-host", "folder", w.project, new Date().toISOString());
  assert.throws(() => readLeadGuard(w.n, w.project), code("PROJECT_HOME_REMOTE"));
  assert.throws(() => storeLead(w.n, signed, w.sign(signed), expected.token), code("PROJECT_HOME_REMOTE"));
  assert.equal(localLeadSeat(w.n.store).read(w.project), null);
  assert.equal(w.n.store.db.prepare("SELECT id FROM project_leads WHERE id=?").get(signed.id), undefined);
  storeLead(w.n, signed, w.sign(signed));
  assert.equal(localLeadSeat(w.n.store).read(w.project)?.ref, signed.id, "existing unconditional owner behavior is preserved");
  assert.equal(projectMailboxByKey(w.n.store, w.project)?.home_host, "other-host", "no home moves");
});

test("guarded appointment refuses a signed paired home advertisement introduced after the guard, including a conflicting local office", t => {
  for (const hasLocal of [false, true]) {
    const w = world(t);
    const cleoId = "5c1a9d3e-7b2f-4a60-9e11-0a1b2c3d4e5f";
    mkdirSync(join(w.project, ".cleo"));
    writeFileSync(join(w.project, ".cleo", "project-id"), cleoId + "\n");
    const old = hasLocal ? w.lead("first-lead") : undefined;
    const peer = generateKeyPair();
    w.n.addApprovedPeer({ host: "other-host", pubkey: peer.publicKey, owner_pubkey: null, addr: "127.0.0.1:1" }, "fixture");
    const expected = readLeadGuard(w.n, w.project);
    const signed = makeLead({ project: w.project, agent: "second-lead", host: w.n.host, ownerPub: w.owner.publicKey });
    const projects = [{ slot: slotFor(cleoId), key: cleoId, alias: "project", source: "cleo" }];
    assert.equal(acceptPeerProjects(w.reopen(), { host: "other-host", pubkey: peer.publicKey }, { projects,
      projects_sig: signData(peer.privateKey, canonical({ v: 1, host: "other-host", projects })) }).state, "ok");
    const expectedCode = hasLocal ? "PROJECT_HOME_CONFLICT" : "PROJECT_HOME_REMOTE";
    assert.throws(() => readLeadGuard(w.n, w.project), code(expectedCode));
    assert.throws(() => storeLead(w.n, signed, w.sign(signed), expected.token), code(expectedCode));
    assert.equal(localLeadSeat(w.n.store).read(cleoId)?.ref ?? null, old?.id ?? null);
    assert.equal(w.n.store.db.prepare("SELECT id FROM project_leads WHERE id=?").get(signed.id), undefined);
  }
});

test("guarded appointment pins newly allocated local home and refuses legacy folder office after CLEO ID appears", t => {
  const w = world(t);
  const expected = readLeadGuard(w.n, w.project);
  const signed = makeLead({ project: w.project, agent: "second-lead", host: w.n.host, ownerPub: w.owner.publicKey });
  // No seat change: allocate only the office. This changes the exact local home binding.
  w.reopen().store.db.prepare("INSERT INTO project_mailboxes (key,slot,alias,home_host,source,folder,created_at) VALUES (?,?,?,?,?,?,?)")
    .run(w.project, slotFor(w.project), "project", w.n.host, "folder", w.project, new Date().toISOString());
  assert.throws(() => storeLead(w.n, signed, w.sign(signed), expected.token), code("LEAD_EPOCH_STALE"));
  assert.equal(localLeadSeat(w.n.store).read(w.project), null);
  mkdirSync(join(w.project, ".cleo"));
  writeFileSync(join(w.project, ".cleo", "project-id"), "5c1a9d3e-7b2f-4a60-9e11-0a1b2c3d4e5f\n");
  assert.throws(() => readLeadGuard(w.n, w.project), code("PROJECT_HOME_CONFLICT"));
  assert.throws(() => storeLead(w.n, signed, w.sign(signed), expected.token), code("PROJECT_HOME_CONFLICT"));
  assert.equal(localLeadSeat(w.n.store).read(w.project), null);
});

test("guarded appointment refreshes a previously cached positive project identity before the writer", t => {
  const w = world(t);
  const idFile = join(w.project, ".cleo", "project-id");
  mkdirSync(join(w.project, ".cleo"));
  writeFileSync(idFile, "5c1a9d3e-7b2f-4a60-9e11-0a1b2c3d4e5f\n");
  const expected = readLeadGuard(w.n, w.project);
  const signed = makeLead({ project: w.project, agent: "second-lead", host: w.n.host, ownerPub: w.owner.publicKey });
  // A repaired project metadata file changes the key while owner approval is outstanding.
  writeFileSync(idFile, "9f8e7d6c-5b4a-4321-8fed-cba987654321\n");
  assert.throws(() => storeLead(w.n, signed, w.sign(signed), expected.token), code("LEAD_EPOCH_STALE"));
  assert.equal(w.n.store.db.prepare("SELECT id FROM project_leads WHERE id=?").get(signed.id), undefined);
  assert.equal(localLeadSeat(w.n.store).read("5c1a9d3e-7b2f-4a60-9e11-0a1b2c3d4e5f"), null);
  assert.equal(localLeadSeat(w.n.store).read("9f8e7d6c-5b4a-4321-8fed-cba987654321"), null);
});

test("guarded appointment refuses legacy folder seat without an office after CLEO ID adoption", t => {
  const w = world(t);
  // A remote owner designation creates a legacy folder seat, without allocating a local project office.
  const old = makeLead({ project: w.project, agent: "first-lead", host: "other-host", ownerPub: w.owner.publicKey, now: new Date(Date.now() - 1000) });
  storeLead(w.n, old, w.sign(old));
  assert.equal(projectMailboxByKey(w.n.store, w.project), undefined);
  const expected = readLeadGuard(w.n, w.project);
  assert.equal(expected.ref, old.id);
  const signed = makeLead({ project: w.project, agent: "second-lead", host: w.n.host, ownerPub: w.owner.publicKey });
  mkdirSync(join(w.project, ".cleo"));
  const id = "5c1a9d3e-7b2f-4a60-9e11-0a1b2c3d4e5f";
  writeFileSync(join(w.project, ".cleo", "project-id"), id + "\n");
  assert.throws(() => readLeadGuard(w.n, w.project), code("LEAD_SEAT_MOVED"));
  assert.throws(() => storeLead(w.n, signed, w.sign(signed), expected.token), code("LEAD_SEAT_MOVED"));
  assert.equal(w.n.store.db.prepare("SELECT id FROM project_leads WHERE id=?").get(signed.id), undefined);
  assert.equal(localLeadSeat(w.n.store).read(w.project)?.ref, old.id);
  assert.equal(localLeadSeat(w.n.store).read(w.project)?.epoch, 1);
  assert.equal(localLeadSeat(w.n.store).read(id), null);
  assert.equal(projectMailboxByKey(w.n.store, id), undefined);
  assert.equal(projectMailboxByKey(w.n.store, w.project), undefined);
});

test("guarded appointment refuses a root legacy seat when invoked from a subfolder after CLEO ID adoption", t => {
  const w = world(t), sub = join(w.project, "subfolder");
  mkdirSync(sub);
  const old = makeLead({ project: w.project, agent: "first-lead", host: "other-host", ownerPub: w.owner.publicKey, now: new Date(Date.now() - 1000) });
  storeLead(w.n, old, w.sign(old));
  const expected = readLeadGuard(w.n, sub);
  const signed = makeLead({ project: sub, agent: "second-lead", host: w.n.host, ownerPub: w.owner.publicKey });
  mkdirSync(join(w.project, ".cleo"));
  const id = "5c1a9d3e-7b2f-4a60-9e11-0a1b2c3d4e5f";
  writeFileSync(join(w.project, ".cleo", "project-id"), id + "\n");
  assert.throws(() => readLeadGuard(w.n, sub), code("LEAD_SEAT_MOVED"));
  assert.throws(() => storeLead(w.n, signed, w.sign(signed), expected.token), code("LEAD_SEAT_MOVED"));
  assert.equal(localLeadSeat(w.n.store).read(w.project)?.ref, old.id);
  assert.equal(localLeadSeat(w.n.store).read(id), null);
  assert.equal(projectMailboxByKey(w.n.store, id), undefined);
  assert.equal(w.n.store.db.prepare("SELECT id FROM project_leads WHERE id=?").get(signed.id), undefined);
});

test("guard checks inside the actual writer after a rival commits at transaction entry", t => {
  const w = world(t), now = Date.now();
  w.lead("first-lead", new Date(now - 5000));
  const expected = readLeadGuard(w.n, w.project);
  const signed = makeLead({ project: w.project, agent: "second-lead", host: w.n.host, ownerPub: w.owner.publicKey, now: new Date(now - 1000) });
  const rival = makeLead({ project: w.project, agent: "worker", host: w.n.host, ownerPub: w.owner.publicKey, now: new Date(now - 2000) });
  const other = w.reopen(), begin = w.n.store.tx.bind(w.n.store);
  let committed = false;
  w.n.store.tx = <T>(fn: () => T): T => {
    w.n.store.tx = begin;
    storeLead(other, rival, w.sign(rival));
    committed = true;
    return begin(fn);
  };
  assert.throws(() => storeLead(w.n, signed, w.sign(signed), expected.token), code("LEAD_EPOCH_STALE"));
  assert.ok(committed);
  assert.equal(activeLead(w.n, w.project)?.id, rival.id);
  assert.equal(localLeadSeat(w.n.store).read(w.project)?.epoch, 2);
  assert.equal(w.n.store.db.prepare("SELECT id FROM project_leads WHERE id=?").get(signed.id), undefined);
});
