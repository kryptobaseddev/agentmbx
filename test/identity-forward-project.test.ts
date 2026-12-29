// T495: a pruned generated mailbox hands its unread mail to its project's mailbox (AC1), and the project's current lead can move mail
// between mailboxes of its own project without the owner's signature (AC2) while every other caller, project, host and state still
// needs it (AC3). The audit row names who allowed each move (AC4).
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, fingerprint, generateKeyPair, signData } from "../src/crypto.ts";
import { createOwnerKey, unlockOwnerKey } from "../src/owner.ts";
import { activityKey } from "../src/identity-availability.ts";
import { IdentityLeases, inspectLeaseProcess } from "../src/identity-leases.ts";
import { applyPrune, applyPrunePlan, readPrunePlan, undoPrune, authorizeLeadForward, isRetired, leadForward, pruneCandidates, reviveMailbox } from "../src/identity-cleanup.ts";
import { makeLead, makeLeadRevocation, revokeLead, storeLead } from "../src/lead-record.ts";
import { MbxNode } from "../src/node.ts";
import { pruneSummary } from "../src/doctor.ts";
import { countOutsideLedger, inLedger } from "../src/project-ledger.ts";
import { allocateProjectMailbox, leadingReaders, projectKeysOf, projectsLedBy } from "../src/project-mailbox.ts";
import { recipientReceipts } from "../src/receipts.ts";
import { noteProject, registerIdentity } from "../src/registry.ts";
import { slotFor } from "../src/project-slot.ts";

const CLEO_A = "071b70b3-551d-44bb-b993-1e84bfa2fe09", CLEO_B = "5c0a8d52-1b3f-4a39-9d6e-0b8f6f1c2a77";
const tmp = (p: string) => mkdtempSync(join(tmpdir(), p));
const DAY = 86_400_000;
const GEN = (c: string) => `orbit-mcp-${c.repeat(16)}`; // a generated name (AUTO_NAME_RE)

/** One host, an owner it trusts, and two CLEO projects: A (the one under test) and B. */
function world(t: TestContext) {
  const n = new MbxNode(tmp("mbx-t495-"), { host: "testhost", bind: "127.0.0.1", port: 0 });
  createOwnerKey(n.home, "test-only-passphrase");
  const owner = unlockOwnerKey(n.home, "test-only-passphrase");
  t.after(() => { try { n.close(); } catch { /* closed by the test */ } rmSync(n.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  const folderOf = (dirName: string, id: string | null) => {
    const dir = join(n.home, dirName);
    mkdirSync(join(dir, ".cleo"), { recursive: true });
    if (id) writeFileSync(join(dir, ".cleo", "project-id"), `# CLEO project id: write once, commit it\n${id}\n`);
    return realpathSync(dir);
  };
  const A = folderOf("alpha", CLEO_A), B = folderOf("beta", CLEO_B);
  const sign = (rec: unknown) => signData(owner.privateKey, canonical(rec));
  const lead = (project: string, agent: string, o: { now?: Date; host?: string } = {}) => {
    const rec = makeLead({ project, agent, host: o.host ?? n.host, ownerPub: owner.publicKey, now: o.now });
    return storeLead(n, rec, sign(rec));
  };
  /** A lease held by a live process, as an open session holds one. */
  const hold = (name: string, sid: string, pid = process.pid) => new IdentityLeases(n.store).claim(name, { pid, start: inspectLeaseProcess(pid).start!, keyFp: fingerprint(generateKeyPair().publicKey), cli: "claude", sessionId: sid });
  const mail = (to: string, subject = "m", from = "boss") => n.send({ from, to: [to], subject, body: subject }).envelope.id;
  /** AgentMBX's own status line, as the lead escalation sends it. */
  const notice = (to: string) => n.send({ from: "mbx", to: [to], kind: "status", subject: "Project alpha: no live lead", body: "notice" }).envelope.id;
  const deliveriesOf = (id: string) => n.store.db.prepare("SELECT agent,state FROM deliveries WHERE msg_id=? ORDER BY agent").all(id).map((r) => ({ ...r })) as { agent: string; state: string }[];
  const audits = (kind: string) => (n.store.db.prepare("SELECT detail FROM audit WHERE event=? ORDER BY rowid").all(kind) as { detail: string }[]).map((r) => JSON.parse(r.detail) as Record<string, unknown>);
  /** Everything a mailbox name appears in; the long inactive period makes it prune-eligible. */
  const age = (name: string, days = 40) => {
    const at = new Date(Date.now() - days * DAY).toISOString();
    n.store.db.prepare("UPDATE deliveries SET updated_at=? WHERE agent=?").run(at, name);
    n.store.db.prepare("UPDATE agents SET last_seen=? WHERE name=?").run(at, name);
    n.store.db.prepare("UPDATE messages SET ts=?, received_at=?").run(at, at);
  };
  const member = (name: string, folder: string) => { n.registerAgent(name); noteProject(n.store, name, folder, true); };
  return { n, owner, A, B, sign, lead, hold, mail, notice, deliveriesOf, audits, age, member };
}

// ── AC1: prune hands unread mail to the project mailbox ──────────────────────────────────────────────────

test("T1163 reviewed prune CLI groups projects, honors edits, and reverses only its still-unread deliveries", t => {
  const w = world(t), { n } = w;
  w.lead(w.A, "office");
  const { mailbox } = allocateProjectMailbox(n, w.A);
  allocateProjectMailbox(n, w.B);
  const worker = "t123-worker", kept = "t321-reviewer", other = GEN("c"), fresh = "t987-worker";
  for (const name of [worker, kept, fresh, "office", "staff"]) w.member(name, w.A);
  w.member(other, w.B);
  const unread = w.mail(worker), read = w.mail(worker), acked = w.mail(worker), shared = w.mail(worker);
  n.store.addDelivery(shared, mailbox.slot);
  n.ack(acked, worker);
  for (const name of [worker, other, kept]) w.age(name);
  const before = n.store.db.prepare("SELECT * FROM audit").all(), file = join(n.home, "plan.json");
  const cli = (...args: string[]) => {
    const r = spawnSync(process.execPath, [join(import.meta.dirname, "../bin/agentmbx.js"), "identity", "prune", ...args], {
      cwd: w.B, timeout: 60_000, encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: n.home, MBX_HOME: n.home, AGENTMBX_DEV: "1", MBX_NO_DESKTOP: "1" },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const preview = cli("--plan", file, "--days", "1");
  assert.match(preview, /alpha .*?\n/);
  assert.match(preview, /retire\tt123-worker\t3 unread/);
  assert.match(preview, /ephemeral\tt987-worker/);
  assert.match(preview, /keep\toffice\t0 unread\tproject lead/);
  const plan: ReturnType<typeof readPrunePlan> = JSON.parse(readFileSync(file, "utf8"));
  assert.deepEqual(plan, JSON.parse(cli("--plan", "--days", "1", "--json")));
  assert.match(preview, /4 keep, 1 ephemeral, 3 retire.*2 unread would move to project mailboxes and 0 AgentMBX notices/);
  assert.ok(preview.includes(`last activity ${plan.projects.flatMap(p => p.rows).find(r => r.name === worker)!.last_activity}`));
  assert.deepEqual(n.store.db.prepare("SELECT * FROM audit").all(), before);
  assert.equal(n.store.get(`alias:${worker}`), undefined);
  const alpha = plan.projects.find(p => p.key === CLEO_A)!;
  assert.ok(plan.projects.find(p => p.key === CLEO_B)!.rows.some(r => r.name === other));
  alpha.rows.find(r => r.name === kept)!.decision = "keep";
  alpha.rows.find(r => r.name === "staff")!.decision = "retire";
  writeFileSync(file, JSON.stringify(plan));
  const applied = JSON.parse(cli("--plan", file, "--apply", "--json"));
  assert.equal(applied.retired, 3);
  assert.equal(applied.ephemeral, 1);
  assert.equal(applied.forwarded, 2);
  assert.deepEqual(applied.skipped, []);
  assert.equal(w.audits("identity.prune").length, 1);
  assert.equal(w.audits("identity.prune")[0].run, applied.run);
  assert.equal(isRetired(n, worker), true);
  assert.equal(isRetired(n, kept), false);
  assert.equal(n.mailboxKind(fresh).lifetime, "ephemeral");
  const office = w.hold("office", "lead-session");
  new IdentityLeases(n.store).withHeld("office", office.token, () => {
    assert.equal(n.read(unread, "office").from_addr, "boss@testhost");
    n.markRead([{ id: read }], "office", { mode: "metadata" });
  });
  assert.deepEqual(w.deliveriesOf(acked), [{ agent: worker, state: "acked" }]);
  assert.deepEqual(w.deliveriesOf(unread), [{ agent: mailbox.slot, state: "delivered" }]);
  const later = w.mail(worker, "after retirement");
  const one = JSON.parse(cli("--undo", applied.run, "--mailbox", worker, "--json"));
  assert.deepEqual(one.restored, [worker]);
  assert.equal(one.returned, 1);
  assert.deepEqual(one.left, [{ name: worker, id: read, reason: "read" }]);
  assert.deepEqual(w.deliveriesOf(read), [{ agent: mailbox.slot, state: "read" }]);
  assert.deepEqual(w.deliveriesOf(later), [{ agent: mailbox.slot, state: "delivered" }]);
  assert.deepEqual(w.deliveriesOf(unread), [{ agent: worker, state: "delivered" }]);
  assert.equal(n.store.deliverySource(unread, worker)?.source, "direct");
  assert.equal(w.deliveriesOf(shared).length, 2);
  assert.equal(n.store.deliverySource(shared, mailbox.slot)?.source, "direct");
  assert.deepEqual(projectKeysOf(n.store, worker), [CLEO_A]);
  assert.equal(n.store.get(`alias:${worker}`), undefined);
  assert.equal(isRetired(n, other), true);
  const all = JSON.parse(cli("--undo", applied.run, "--json"));
  assert.deepEqual(all.restored, [other, "staff", fresh].sort());
  assert.equal(n.mailboxKind(fresh).lifetime, null);
  assert.equal(isRetired(n, other), false);
  assert.deepEqual(undoPrune(n, applied.run).restored, []);
  for (const id of [unread, read, acked, shared, later]) assert.ok(n.message(id));
});

test("T1163 edited plans cannot bypass protection, change the destination or act on stale names", t => {
  const w = world(t), { n } = w;
  const { mailbox } = allocateProjectMailbox(n, w.A);
  const held = "t1-worker", idle = "t2-worker", chosen = "t3-worker", leader = "t4-worker", role = "t5-worker";
  const changed = ["t6-worker", "t7-worker", "t8-worker", "t9-worker"];
  const protectedNames = [held, idle, chosen, leader, role, "owner", "lead", "alpha", "alpha-codex"];
  for (const name of [...protectedNames, ...changed, "t10-worker", "t11-worker", "t12-worker", "t13-worker"]) {
    w.member(name, name === "t10-worker" ? w.B : w.A);
    w.age(name);
  }
  w.lead(w.A, leader);
  const lease = w.hold(held, "held-session");
  const released = w.hold(idle, "idle-session");
  new IdentityLeases(n.store).release(idle, released.token);
  n.bindSession({ agent: idle, cli: "claude", session_id: "idle-session", pid: process.pid });
  n.setMailboxKind(chosen, { lifetime: "persistent" }, { agent: leader });
  n.setMailboxKind(role, { role: "release-review" }, { owner: true });
  noteProject(n.store, "t11-worker", w.B, true);
  n.store.db.prepare("UPDATE agents SET role='lead' WHERE name='t12-worker'").run();
  const plan = readPrunePlan(n.home, 7);
  assert.ok(!JSON.stringify(plan).includes(lease.token));
  const rows = plan.projects.flatMap(p => p.rows);
  for (const name of [...protectedNames, mailbox.slot]) {
    const row = rows.find(r => r.name === name)!;
    assert.equal(row.decision, "keep", name);
    row.decision = "retire";
  }
  assert.equal(rows.find(r => r.name === "t12-worker")!.decision, "retire", "a self-reported role gives no protection");
  assert.match(rows.find(r => r.name === idle)!.reason, /idle/);
  for (const name of ["t10-worker", "t11-worker"]) assert.equal(rows.find(r => r.name === name)!.decision, "retire", name);
  assert.throws(() => applyPrunePlan(n, { ...plan, host: "other" }), /another host/);
  assert.throws(() => applyPrunePlan(n, { ...plan, projects: plan.projects.concat(plan.projects) }), /duplicate/);
  assert.throws(() => applyPrunePlan(n, { ...plan, target: "other" }), /target/);
  assert.deepEqual(w.audits("identity.prune"), []);
  w.hold(changed[0], "late");
  const mail = w.mail(changed[1]);
  w.lead(w.A, changed[2]);
  n.setMailboxKind(changed[3], { lifetime: "persistent" }, { owner: true });
  w.member("t14-worker", w.A); w.age("t14-worker");
  const r = applyPrunePlan(n, plan);
  assert.deepEqual(r.skipped.map(x => x.name).sort(), [...protectedNames, mailbox.slot, ...changed].sort());
  assert.equal(r.retired, 4);
  assert.deepEqual(w.deliveriesOf(mail), [{ agent: changed[1], state: "delivered" }]);
  for (const name of [...protectedNames, mailbox.slot, ...changed, "t14-worker"]) assert.equal(isRetired(n, name), false, name);
  reviveMailbox(n, "t13-worker");
  w.member("t13-worker", w.B);
  assert.deepEqual(undoPrune(n, r.run).skipped, ["t13-worker"]);
  assert.deepEqual(projectKeysOf(n.store, "t13-worker"), [CLEO_B]);
});

test("T1163 reviewed task names use --days and only their own activity, even after a group delivery", t => {
  const w = world(t), { n } = w;
  const { mailbox } = allocateProjectMailbox(n, w.A);
  const tasks = ["cleocode-t15182-worker", "t298-designer", "t040-audio-worker"];
  const ago = new Date(Date.now() - 2 * DAY).toISOString();
  for (const name of tasks) {
    w.member(name, w.A);
    n.store.db.prepare("UPDATE agents SET last_seen=? WHERE name=?").run(ago, name);
  }
  const group = n.send({ from: "boss", to: tasks, subject: "project update", body: "update" }).envelope.id;
  const before = w.deliveriesOf(group);
  const plan = readPrunePlan(n.home, 1);
  const rows = plan.projects.flatMap(p => p.rows).filter(r => tasks.includes(r.name));
  assert.equal(rows.length, tasks.length);
  for (const row of rows) {
    assert.equal(row.last_activity, ago);
    assert.equal(row.decision, "retire", row.name);
    assert.match(row.reason, /no own activity for 1 day/);
  }
  assert.equal(rows.reduce((n, r) => n + r.would_move, 0), 1);
  const applied = applyPrunePlan(n, plan);
  assert.equal(applied.retired, tasks.length);
  assert.equal(applied.forwarded, 1);
  assert.ok(w.deliveriesOf(group).some(d => d.agent === mailbox.slot));
  assert.equal(undoPrune(n, applied.run).returned, 1);
  assert.deepEqual(w.deliveriesOf(group), before);
});

test("T1163 reviewed dates include local sends, sessions and all three lease timestamps", t => {
  const w = world(t), { n } = w, { db } = n.store;
  const recent = Date.now() - DAY, old = recent - 30 * DAY;
  const iso = new Date(recent).toISOString();
  w.member("sender", w.A);
  w.member("reader", w.A);
  n.bindSession({ agent: "reader", cli: "claude", session_id: "reader-session", pid: process.pid });
  db.prepare("UPDATE sessions SET updated_at=? WHERE agent='reader'").run(iso);
  for (const column of ["claimed_at", "heartbeat_at", "released_at"]) {
    const name = column.split("_")[0], lease = w.hold(name, name);
    new IdentityLeases(n.store).release(name, lease.token);
    db.prepare("UPDATE identity_leases SET claimed_at=?, heartbeat_at=?, released_at=? WHERE name=?").run(old, old, old, name);
    db.prepare(`UPDATE identity_leases SET ${column}=? WHERE name=?`).run(recent, name);
  }
  const sent = w.mail("reader", "one", "sender");
  w.mail("reader", "two", "sender");
  w.age("sender");
  w.age("reader");
  db.prepare("UPDATE messages SET ts=? WHERE id=?").run(iso, sent);
  const remote = w.mail("reader");
  db.prepare("UPDATE messages SET from_addr='sender@elsewhere' WHERE id=?").run(remote);
  const rows = readPrunePlan(n.home, 7).projects.flatMap(p => p.rows);
  for (const name of ["sender", "reader", "claimed", "heartbeat", "released"]) {
    const row = rows.find(r => r.name === name)!;
    assert.equal(row.last_activity, iso, name);
    assert.equal(row.decision, "keep", name);
  }
});

test("T1163 registered and unregistered names use at least 14 days, and an undated name with notices only retires", t => {
  const w = world(t), { n } = w;
  for (const name of ["registered", "chosen", "younger", "t12-many-role-words"]) {
    n.registerAgent(name);
    w.age(name, ["registered", "chosen"].includes(name) ? 16 : 12);
  }
  for (const name of ["registered", "empty", "undated"]) registerIdentity(n.store, { name, role: "builder" });
  const id = w.notice("chosen");
  n.store.addDelivery(id, "undated");
  const plan = readPrunePlan(n.home, 1);
  const rows = Object.fromEntries(plan.projects.flatMap(p => p.rows).map(r => [r.name, r]));
  for (const name of ["registered", "chosen"]) {
    assert.equal(rows[name].decision, "retire");
    assert.match(rows[name].reason, /^no own activity for 14 days/);
  }
  assert.equal(rows.empty.last_activity, null);
  assert.equal(rows.empty.decision, "retire");
  assert.equal(rows.undated.last_activity, null);
  assert.equal(rows.undated.decision, "retire", "a notice is not work");
  for (const name of ["younger", "t12-many-role-words"]) {
    assert.equal(rows[name].decision, "keep");
    assert.match(rows[name].reason, /within 14 days/);
  }
  const older = readPrunePlan(n.home, 21).projects.flatMap(p => p.rows).find(r => r.name === "registered")!;
  assert.equal(older.decision, "keep");
  assert.match(older.reason, /within 21 days/);
  rows.younger.decision = "retire";
  rows.chosen.decision = "ephemeral";
  const applied = applyPrunePlan(n, plan);
  assert.deepEqual(applied.skipped, [{ name: "chosen", reason: "cannot hide unread mail" }]);
  for (const name of ["registered", "empty", "undated", "younger"]) assert.equal(isRetired(n, name), true, name);
  assert.equal(n.unreadCount("undated"), 1);
});

test("T1163 stored undo preserves AgentMBX notices and bindings without a safe local ledger destination", t => {
  const w = world(t), { n } = w, { db } = n.store;
  allocateProjectMailbox(n, w.A);
  allocateProjectMailbox(n, w.B);
  db.prepare("UPDATE project_mailboxes SET home_host='elsewhere' WHERE key=?").run(CLEO_B);
  n.registerAgent("unbound");
  w.member("remote", w.B);
  w.member("multiple", w.A);
  noteProject(n.store, "multiple", w.B, true);
  // A stale folder key still finds a local mailbox, but its current CLEO ledger excludes this binding.
  w.member("outside", w.B);
  db.prepare("UPDATE project_mailboxes SET key=?, slot=? WHERE key=?").run(w.A, slotFor(w.A), CLEO_A);
  db.prepare("UPDATE identity_projects SET project_key=? WHERE name='outside'").run(w.A);
  const names = ["unbound", "remote", "multiple", "outside"];
  for (const name of names) { w.age(name); w.notice(name); }
  assert.equal(countOutsideLedger(n, w.A, "outside"), 1);
  const mail = () => ["deliveries", "delivery_sources", "delivery_archive"].map(table => db.prepare(`SELECT * FROM ${table} ORDER BY msg_id,agent`).all());
  const bindings = () => db.prepare("SELECT * FROM identity_projects ORDER BY name,project").all();
  const before = mail(), projects = bindings();
  const plan = readPrunePlan(n.home, 7);
  for (const name of names) {
    const row = plan.projects.flatMap(p => p.rows).find(r => r.name === name)!;
    assert.equal(row.decision, "retire", name);
    assert.match(row.reason, /1 AgentMBX notices stay with the name/);
    assert.equal(row.would_move, 0);
    row.would_move = row.unread; // The edited preview cannot authorize a move.
  }
  const applied = applyPrunePlan(n, plan);
  assert.equal(applied.retired, names.length);
  assert.equal(applied.forwarded, 0);
  assert.deepEqual(mail(), before);
  for (const name of names) {
    assert.equal(isRetired(n, name), true);
    assert.equal(n.store.get(`alias:${name}`), undefined);
  }
  const undo = undoPrune(n, applied.run);
  assert.deepEqual(undo.restored, names.sort());
  assert.equal(undo.returned, 0);
  assert.deepEqual(mail(), before);
  assert.deepEqual(bindings(), projects);
  for (const name of names) assert.equal(isRetired(n, name), false);
});

test("T1163 a mailbox with unread work no lead would see is kept, also when the file says retire", t => {
  const w = world(t), { n } = w, { db } = n.store;
  const { mailbox } = allocateProjectMailbox(n, w.A);
  const archive = (id: string) => db.prepare("INSERT INTO delivery_archive (msg_id,agent,batch,at) VALUES (?,?,?,?)").run(id, mailbox.slot, "b1", new Date().toISOString());
  const at = (id: string, state: string) => { n.store.addDelivery(id, mailbox.slot); db.prepare("UPDATE deliveries SET state=? WHERE msg_id=? AND agent=?").run(state, id, mailbox.slot); };
  n.registerAgent("unbound");
  for (const name of ["shelved", "handled", "mixed", "late"]) w.member(name, w.A);
  w.mail("unbound");
  const shelved = w.mail("shelved"); at(shelved, "delivered"); archive(shelved);
  for (const state of ["delivered", "read", "acked"]) at(w.mail("handled"), state);
  w.notice("mixed"); const work = w.mail("mixed"), alert = n.send({ from: "mbx", to: ["mixed"], kind: "alert", subject: "a", body: "a" }).envelope.id;
  const late = w.mail("late"); at(late, "delivered");
  for (const name of ["unbound", "shelved", "handled", "mixed", "late"]) w.age(name);
  const plan = readPrunePlan(n.home, 7), rows = Object.fromEntries(plan.projects.flatMap(p => p.rows).map(r => [r.name, r]));
  for (const name of ["unbound", "shelved"]) {
    assert.deepEqual([rows[name].decision, rows[name].reason], ["keep", "1 unread have no project mailbox to go to"]);
    rows[name].decision = "retire";
  }
  assert.deepEqual([rows.handled.decision, rows.handled.would_move, rows.handled.notices], ["retire", 0, 0]);
  assert.match(rows.handled.reason, /3 are there already$/);
  assert.deepEqual([rows.mixed.decision, rows.mixed.unread, rows.mixed.would_move, rows.mixed.notices], ["retire", 3, 2, 1], "an alert is work");
  assert.equal(rows.late.decision, "retire");
  // The office copy of "late" is archived after the scan and before its own transaction.
  db.exec(`CREATE TRIGGER late_archive AFTER INSERT ON audit WHEN NEW.event='identity.prune' BEGIN
    INSERT INTO delivery_archive (msg_id,agent,batch,at) VALUES ('${late}','${mailbox.slot}','b2','2026-01-01T00:00:00.000Z'); END`);
  const applied = applyPrunePlan(n, plan);
  assert.deepEqual(applied.skipped.map(s => s.name).sort(), ["late", "shelved", "unbound"]);
  for (const s of applied.skipped) assert.equal(s.reason, "1 unread have no project mailbox to go to");
  assert.deepEqual([applied.retired, applied.forwarded], [2, 2]);
  for (const id of [work, alert]) assert.deepEqual(w.deliveriesOf(id), [{ agent: mailbox.slot, state: "delivered" }]);
  assert.equal(n.unreadCount("unbound"), 1);
});

test("T1163 the office copy of a group message stays until the last retired name that relies on it is back", t => {
  const w = world(t), { n } = w;
  const { mailbox } = allocateProjectMailbox(n, w.A);
  for (const name of ["t1-worker", "t2-worker"]) w.member(name, w.A);
  const id = n.send({ from: "boss", to: ["t1-worker", "t2-worker"], subject: "m", body: "m" }).envelope.id;
  for (const name of ["t1-worker", "t2-worker"]) w.age(name);
  const before = w.deliveriesOf(id), agents = () => w.deliveriesOf(id).map(d => d.agent);
  const whole = applyPrunePlan(n, readPrunePlan(n.home, 7));
  assert.deepEqual([whole.retired, whole.forwarded], [2, 1]);
  assert.deepEqual(agents(), [mailbox.slot, "t2-worker"].sort());
  // The undo stops after the first name.
  n.store.db.exec("CREATE TRIGGER stop_undo BEFORE INSERT ON audit WHEN NEW.event='identity.prune.undone' AND json_extract(NEW.detail,'$.name')='t2-worker' BEGIN SELECT RAISE(ABORT,'stopped'); END");
  assert.throws(() => undoPrune(n, whole.run), /stopped/);
  n.store.db.exec("DROP TRIGGER stop_undo");
  assert.deepEqual([isRetired(n, "t1-worker"), isRetired(n, "t2-worker")], [false, true]);
  assert.deepEqual(agents(), [mailbox.slot, "t1-worker", "t2-worker"].sort());
  assert.deepEqual(undoPrune(n, whole.run).restored, ["t2-worker"]);
  assert.deepEqual(w.deliveriesOf(id), before);
  const one = applyPrunePlan(n, readPrunePlan(n.home, 7));
  undoPrune(n, one.run, "t1-worker");
  assert.deepEqual(agents(), [mailbox.slot, "t1-worker", "t2-worker"].sort(), "t2-worker is still retired: the lead keeps the copy");
  undoPrune(n, one.run, "t2-worker");
  assert.deepEqual([isRetired(n, "t1-worker"), isRetired(n, "t2-worker")], [false, false]);
  assert.deepEqual(w.deliveriesOf(id), before, "no extra office copy is left");
  // Work the lead has read in the meantime is not taken back.
  const last = applyPrunePlan(n, readPrunePlan(n.home, 7));
  n.store.db.prepare("UPDATE deliveries SET state='read' WHERE msg_id=? AND agent=?").run(id, mailbox.slot);
  undoPrune(n, last.run);
  assert.ok(w.deliveriesOf(id).some(d => d.agent === mailbox.slot && d.state === "read"));
});

test("T1163 a killed run names itself first, is listed, and undo restores exactly the names it had retired", t => {
  const w = world(t), { n } = w;
  const names = ["t1-worker", "t2-worker", "t3-worker", "t4-worker"];
  for (const name of names) { w.member(name, w.A); w.age(name); }
  const file = join(n.home, "plan.json"), preload = join(n.home, "kill.mjs");
  writeFileSync(preload, `import { Store } from ${JSON.stringify(new URL("../src/store.ts", import.meta.url).href)};
let n = 0; const audit = Store.prototype.audit;
Store.prototype.audit = function (event, detail) { if (event === "identity.prune.applied" && ++n === 3) process.kill(process.pid, "SIGKILL"); return audit.call(this, event, detail); };`);
  const cli = (...args: string[]) => spawnSync(process.execPath, ["--import", preload, join(import.meta.dirname, "../bin/agentmbx.js"), "identity", "prune", ...args], {
    cwd: w.B, timeout: 60_000, encoding: "utf8", env: { PATH: process.env.PATH, HOME: n.home, MBX_HOME: n.home, AGENTMBX_DEV: "1", MBX_NO_DESKTOP: "1" } });
  assert.equal(cli("--plan", file).status, 0);
  const killed = cli("--plan", file, "--apply", "--json");
  assert.equal(killed.signal, "SIGKILL");
  const run = killed.stderr.match(/Prune run ([0-9a-f-]{36})/)![1]!;
  assert.deepEqual(names.map(name => isRetired(n, name)), [true, true, false, false]);
  const runs = JSON.parse(cli("--undo", "list", "--json").stdout);
  assert.deepEqual(runs.map((r: { run: string; retired: number; undone: number }) => [r.run, r.retired, r.undone]), [[run, 2, 0]]);
  assert.deepEqual(undoPrune(n, run).restored, names.slice(0, 2));
  assert.deepEqual(names.map(name => isRetired(n, name)), [false, false, false, false]);
});

test("T1011 prune keeps an inactive generated mailbox designated as project lead", (t) => {
  const w = world(t), name = GEN("c");
  w.member(name, w.A);
  w.lead(w.A, name);
  w.age(name);
  const { retire, kept } = pruneCandidates(w.n);
  assert.ok(!retire.some(row => row.name === name));
  assert.match(kept.find(row => row.name === name)?.reason ?? "", /project lead/);
});

test("T1011 appointing a lead after preview blocks retirement and forwarding", (t) => {
  const w = world(t), name = GEN("d");
  allocateProjectMailbox(w.n, w.A);
  w.member(name, w.A);
  const id = w.mail(name, "awaiting lead review");
  w.age(name);
  const before = w.deliveriesOf(id);
  const { retire } = pruneCandidates(w.n);
  assert.deepEqual(retire.map(r => r.name), [name]);
  w.lead(w.A, name);
  assert.throws(() => applyPrune(w.n, retire, "test"), /changed/i);
  assert.equal(isRetired(w.n, name), false);
  assert.deepEqual(w.deliveriesOf(id), before);
});

test("T1010 CLI identity prune: preview, apply and retry preserve mail across processes and projects", (t) => {
  const w = world(t);
  const dead = GEN("a"), recent = GEN("b");
  const { mailbox } = allocateProjectMailbox(w.n, w.A);
  allocateProjectMailbox(w.n, w.B);
  w.member(dead, w.A); w.member(recent, w.B);
  const handled = w.mail(dead, "resolved"); w.n.ack(handled, dead);
  const pending = w.mail(dead, "pending");
  w.age(dead);
  const other = w.mail(recent, "another project");
  const run = (...args: string[]) => {
    const r = spawnSync(process.execPath, [join(import.meta.dirname, "../bin/agentmbx.js"), "identity", "prune", "--json", ...args], {
      cwd: w.B, timeout: 60_000, encoding: "utf8",
      env: { PATH: process.env.PATH, HOME: w.n.home, MBX_HOME: w.n.home, AGENTMBX_DEV: "1", MBX_NO_DESKTOP: "1" },
    });
    assert.equal(r.status, 0, r.stderr);
    return JSON.parse(r.stdout);
  };
  const dry = run();
  assert.equal(dry.applied, false);
  assert.equal(dry.retire.length, 1);
  assert.equal(dry.retire[0].name, dead);
  assert.deepEqual(dry.retire[0].forward, { slot: mailbox.slot, label: "alpha", unread: 1 });
  assert.throws(() => applyPrune(w.n, dry.retire, "test"), /changed/i);
  assert.equal(isRetired(w.n, dead), false);
  assert.deepEqual(w.deliveriesOf(pending), [{ agent: dead, state: "delivered" }]);
  const applied = run("--apply");
  assert.equal(applied.applied, true);
  assert.equal(applied.forwarded, 1);
  assert.deepEqual(applied.retire, dry.retire);
  const retry = run("--apply");
  assert.deepEqual(retry.retire, []);
  assert.equal(retry.forwarded, 0);
  assert.equal(isRetired(w.n, dead), true);
  assert.equal(w.audits("identity.retired").length, 1);
  assert.deepEqual(w.deliveriesOf(handled), [{ agent: dead, state: "acked" }]);
  assert.deepEqual(w.deliveriesOf(other), [{ agent: recent, state: "delivered" }]);
  for (const id of [pending, w.mail(dead, "follow-up")])
    assert.deepEqual(w.deliveriesOf(id), [{ agent: mailbox.slot, state: "delivered" }]);
});

test("T1010 bulk membership matches per-message checks for mixed projects and excludes acknowledged mail", (t) => {
  const w = world(t), dead = GEN("a");
  w.member(dead, w.B);
  w.member("alice", w.A);
  const included = w.mail(dead, "from project member", "alice");
  const outside = w.mail(dead, "unrelated");
  assert.equal(inLedger(w.n, CLEO_A, included), true);
  assert.equal(inLedger(w.n, CLEO_A, outside), false);
  assert.equal(countOutsideLedger(w.n, CLEO_A, dead), 1);
  assert.equal(countOutsideLedger(w.n, CLEO_B, dead), 0);
  w.n.ack(outside, dead);
  assert.equal(countOutsideLedger(w.n, CLEO_A, dead), 0);
});

test("T1010 a delivery after planning cancels retirement of an empty mailbox", (t) => {
  const w = world(t), dead = GEN("a");
  allocateProjectMailbox(w.n, w.A);
  w.member(dead, w.A);
  w.age(dead);
  const plan = pruneCandidates(w.n).retire;
  assert.equal(plan.length, 1);
  const id = w.mail(dead, "new request");
  assert.throws(() => applyPrune(w.n, plan, "test"), /changed/i);
  assert.equal(isRetired(w.n, dead), false);
  assert.deepEqual(w.deliveriesOf(id), [{ agent: dead, state: "delivered" }]);
  assert.equal(w.audits("identity.retired").length, 0);
  assert.deepEqual(projectKeysOf(w.n.store, dead), [CLEO_A]);
});

test("T1010 a new project or session activity keeps an empty mailbox even with unchanged delivery times", (t) => {
  const w = world(t), rebound = GEN("a"), active = GEN("b");
  for (const name of [rebound, active]) { w.member(name, w.A); w.age(name); }
  const plan = pruneCandidates(w.n).retire;
  assert.deepEqual(plan.map(r => r.name), [rebound, active]);
  noteProject(w.n.store, rebound, w.B, true);
  w.n.store.set(activityKey(active), JSON.stringify({ at: Date.now(), shared: true }));
  for (const row of plan) {
    assert.throws(() => applyPrune(w.n, [row], "test"), /changed/i);
    assert.equal(isRetired(w.n, row.name), false);
  }
  assert.deepEqual(projectKeysOf(w.n.store, rebound), [CLEO_A, CLEO_B].sort());
});

test("T1010 a changed project binding or new holder stops an already planned forward", (t) => {
  const w = world(t);
  allocateProjectMailbox(w.n, w.A);
  allocateProjectMailbox(w.n, w.B);
  const rebound = GEN("a"), claimed = GEN("b");
  w.member(rebound, w.A); w.member(claimed, w.A);
  const first = w.mail(rebound), second = w.mail(claimed);
  w.age(rebound); w.age(claimed);
  const plan = pruneCandidates(w.n).retire;
  assert.deepEqual(plan.map(r => r.name), [rebound, claimed]);
  noteProject(w.n.store, rebound, w.B, true);
  w.hold(claimed, "new-session");
  for (const row of plan) {
    assert.throws(() => applyPrune(w.n, [row], "test"), /changed/i);
    assert.equal(isRetired(w.n, row.name), false);
  }
  assert.deepEqual(w.deliveriesOf(first), [{ agent: rebound, state: "delivered" }]);
  assert.deepEqual(w.deliveriesOf(second), [{ agent: claimed, state: "delivered" }]);
  assert.equal(w.audits("identity.forward").length, 0);
});

test("T495 AC1: a pruned generated mailbox's unread mail moves to its project mailbox, the mailbox is retired, and the old name still routes there", (t) => {
  const w = world(t);
  const { mailbox } = allocateProjectMailbox(w.n, w.A);
  const dead = GEN("a"), empty = GEN("b");
  w.member(dead, w.A); w.member(empty, w.A);
  const done = w.mail(dead, "already handled"); w.n.ack(done, dead);
  const unread1 = w.mail(dead, "one"), unread2 = w.mail(dead, "two");
  w.age(dead); w.age(empty); w.age("boss");

  const dry = pruneCandidates(w.n, { days: 7 });
  const row = dry.retire.find((r) => r.name === dead)!;
  assert.deepEqual(row.forward, { slot: mailbox.slot, label: "alpha", unread: 2 });
  assert.match(row.reason, /2 unread message\(s\) go to the project mailbox alpha/);
  assert.equal(dry.retire.find((r) => r.name === empty)!.forward, undefined, "a mailbox with no unread mail retires exactly as before");
  // A dry run moves nothing.
  assert.deepEqual(w.deliveriesOf(unread1), [{ agent: dead, state: "delivered" }]);
  assert.equal(isRetired(w.n, dead), false);

  assert.match(pruneSummary(w.n).label, /^2 generated mailbox\(es\) with no holder and no recent traffic would be retired \(1 with unread mail that goes to its project mailbox\)$/);
  const out = applyPrune(w.n, dry.retire, "test");
  assert.deepEqual(out, { retired: 2, forwarded: 2 });
  assert.deepEqual(w.deliveriesOf(unread1), [{ agent: mailbox.slot, state: "delivered" }], "the SAME message id, now in the project mailbox");
  assert.deepEqual(w.deliveriesOf(unread2), [{ agent: mailbox.slot, state: "delivered" }]);
  assert.deepEqual(w.deliveriesOf(done), [{ agent: dead, state: "acked" }], "acked history stays where it was");
  assert.equal(isRetired(w.n, dead), true); assert.equal(isRetired(w.n, empty), true);
  assert.equal(w.n.unreadCount(dead), 0);
  assert.equal(w.n.store.get(`alias:${dead}`), mailbox.slot, "the dead name routes to its project's mailbox from now on");
  assert.equal(w.n.store.get(`alias:${empty}`), undefined, "nothing to forward, no alias");
  assert.equal(w.n.store.db.prepare("SELECT 1 FROM messages WHERE id=?").get(unread1) !== undefined, true, "messages are never deleted");

  // AC4: the audit row names the authority and the project.
  const fwd = w.audits("identity.forward");
  assert.equal(fwd.length, 1);
  assert.deepEqual({ ...fwd[0], ids: undefined }, { from: dead, to: mailbox.slot, moved: 2, deduplicated: 0, source: "forwarded", authority: "prune", project: CLEO_A, ids: undefined,
    ids_count: 2, ids_sha256: createHash("sha256").update([unread1, unread2].sort().join("\n")).digest("hex") });
  assert.deepEqual([...(fwd[0]!.ids as string[])].sort(), [unread1, unread2].sort());
  assert.equal(w.audits("identity.retired").length, 2);

  // New mail to the old name lands in the project mailbox, not in a revived dead mailbox.
  const sent = w.n.send({ from: "boss", to: [dead], subject: "after the prune", body: "x" });
  assert.deepEqual(w.deliveriesOf(sent.envelope.id), [{ agent: mailbox.slot, state: "delivered" }]);
  // The sender is told where it went, by the project's name and never by the reserved slot name.
  const receipt = recipientReceipts(w.n, sent.envelope.id, sent.targets)[0]!;
  assert.equal(receipt.state, "forwarded");
  assert.match(receipt.detail, new RegExp(`^${dead} was renamed to the project mailbox alpha; `));
  assert.equal(receipt.detail.includes(mailbox.slot), false);
  // Prune is idempotent.
  assert.deepEqual(pruneCandidates(w.n, { days: 7 }).retire, []);
});

test("T495 AC1: a name that a session claims again drops the alias, so the project mailbox does not hijack a revived mailbox", (t) => {
  const w = world(t);
  const { mailbox } = allocateProjectMailbox(w.n, w.A);
  const dead = GEN("c");
  w.member(dead, w.A); w.mail(dead); w.age(dead); w.age("boss");
  applyPrune(w.n, pruneCandidates(w.n, { days: 7 }).retire, "test");
  assert.equal(w.n.store.get(`alias:${dead}`), mailbox.slot);
  assert.equal(w.deliveriesOf(w.mail(dead, "while nobody holds it")).map((d) => d.agent)[0], mailbox.slot);
  // A session explicitly claims the generated name again: binding it drops the alias, and the mailbox is un-retired.
  w.n.bindSession({ agent: dead, cli: "claude", session_id: "s-again", cwd: w.A, pid: process.pid });
  reviveMailbox(w.n, dead);
  assert.equal(w.n.store.get(`alias:${dead}`), undefined);
  const mine = w.mail(dead, "to the revived mailbox");
  assert.deepEqual(w.deliveriesOf(mine), [{ agent: dead, state: "delivered" }], "the revived mailbox gets it, not the project mailbox");
});

test("T495 AC1: unread mail still keeps a mailbox that has no project mailbox to go to, with the reason", (t) => {
  const w = world(t);
  const { mailbox } = allocateProjectMailbox(w.n, w.A);
  allocateProjectMailbox(w.n, w.B); // B has one too, so the several-projects case is about the binding, not the mailbox
  const noBinding = GEN("1"), twoProjects = GEN("2"), noMailbox = GEN("3"), elsewhere = GEN("4");
  w.n.registerAgent(noBinding);
  w.member(twoProjects, w.A); noteProject(w.n.store, twoProjects, w.B, true);
  const C = join(w.n.home, "gamma"); mkdirSync(join(C, ".cleo"), { recursive: true }); writeFileSync(join(C, ".cleo", "project-id"), "# id\n9d1f7a30-6b52-4c0e-8a41-3f2e5d7b9c10\n");
  w.member(noMailbox, realpathSync(C));
  // A project whose mailbox lives on another host: this host cannot hand mail to it.
  const D = join(w.n.home, "delta"); mkdirSync(join(D, ".cleo"), { recursive: true }); writeFileSync(join(D, ".cleo", "project-id"), "# id\n2a4c6e80-1357-4bdf-9a8c-0e2d4f6a8b10\n");
  const keyD = "2a4c6e80-1357-4bdf-9a8c-0e2d4f6a8b10";
  w.n.store.db.prepare("INSERT INTO project_mailboxes (key,slot,alias,home_host,source,folder,created_at) VALUES (?,?,?,?,?,?,?)").run(keyD, slotFor(keyD), "delta", "otherhost", "cleo", realpathSync(D), new Date().toISOString());
  w.member(elsewhere, realpathSync(D));
  for (const name of [noBinding, twoProjects, noMailbox, elsewhere]) { w.mail(name, `for ${name}`); w.age(name); }
  w.age("boss");

  const { retire, kept } = pruneCandidates(w.n, { days: 7 });
  assert.deepEqual(retire, []);
  const why = Object.fromEntries(kept.map((k) => [k.name, k.reason]));
  assert.match(why[noBinding]!, /^1 unread: forward it first \(agentmbx identity forward /);
  assert.match(why[twoProjects]!, /^1 unread: bound to 2 projects: forward it first/);
  assert.match(why[noMailbox]!, /^1 unread: its project has no project mailbox on testhost yet \(agentmbx lead set\), or forward it first/);
  assert.match(why[elsewhere]!, /^1 unread: its project has no project mailbox on testhost yet/);
  assert.deepEqual(applyPrune(w.n, retire, "test"), { retired: 0, forwarded: 0 });
  for (const name of [noBinding, twoProjects, noMailbox, elsewhere]) assert.equal(w.n.unreadCount(name), 1, `${name} keeps its mail`);
  assert.equal(w.n.store.db.prepare("SELECT count(*) n FROM deliveries WHERE agent=?").get(mailbox.slot)!.n, 0);
});

test("T495 AC1: the other prune gates still apply to a mailbox with unread mail: held, recently active, chosen name and registered stay", (t) => {
  const w = world(t);
  allocateProjectMailbox(w.n, w.A);
  const held = GEN("5"), active = GEN("6"), chosen = "orbit-lead", registered = GEN("7");
  for (const name of [held, active, registered]) w.member(name, w.A);
  w.member(chosen, w.A);
  for (const name of [held, active, chosen, registered]) w.mail(name);
  for (const name of [held, chosen, registered]) w.age(name);
  w.age("boss");
  // Held by a live session that has been quiet for 10 days: only the holder gate keeps it.
  w.n.store.db.prepare(`INSERT INTO identity_leases (name,token,holder_pid,holder_start,key_fp,cli,session_id,claimed_at,heartbeat_at,idle_ttl,released_at,release_reason)
    VALUES (?,'t',?, 'live','k','claude','s-held',?,?,?,NULL,NULL)`).run(held, process.pid, Date.now(), Date.now() - 10 * DAY, 40 * DAY);
  // `active` keeps its fresh traffic: it is recent. `registered` has a role.
  registerIdentity(w.n.store, { name: registered, role: "builder" });
  const { retire, kept } = pruneCandidates(w.n, { days: 7, inspect: () => ({ alive: true, start: "live" }) });
  assert.deepEqual(retire, []);
  const why = Object.fromEntries(kept.map((k) => [k.name, k.reason]));
  assert.match(why[held]!, /held by live claude session/); assert.match(why[active]!, /active within 7 days/);
  assert.equal(why[chosen], "chosen name"); assert.equal(why[registered], "registered");
  for (const name of [held, active, chosen, registered]) assert.equal(w.n.unreadCount(name), 1);
});

test("T495: projectKeysOf is a slot's own project, a persona's explicit bindings, and nothing for an unbound name", (t) => {
  const w = world(t);
  const { mailbox } = allocateProjectMailbox(w.n, w.A);
  w.member("p-one", w.A); w.member("p-two", w.A); noteProject(w.n.store, "p-two", w.B, true);
  w.n.registerAgent("loner");
  assert.deepEqual(projectKeysOf(w.n.store, mailbox.slot), [CLEO_A]);
  assert.deepEqual(projectKeysOf(w.n.store, "p-one"), [CLEO_A]);
  assert.deepEqual(projectKeysOf(w.n.store, "p-two"), [CLEO_A, CLEO_B].sort());
  assert.deepEqual(projectKeysOf(w.n.store, "loner"), []);
  // A folder with no CLEO id is its own key.
  const plain = join(w.n.home, "plain"); mkdirSync(plain); const real = realpathSync(plain);
  noteProject(w.n.store, "loner", real, true);
  assert.deepEqual(projectKeysOf(w.n.store, "loner"), [real]);
});

// ── AC2 / AC3: the lead's forward ────────────────────────────────────────────────────────────────────────

/** Project A with a mailbox, its lead alpha-lead (holding a lease), members alpha-w1..w3, and project B with its own lead and member. */
function leadWorld(t: TestContext) {
  const w = world(t);
  const holders: ReturnType<typeof spawn>[] = [];
  t.after(() => { for (const h of holders) h.kill("SIGKILL"); });
  const ls = new IdentityLeases(w.n.store);
  /** A real lease on its own live pid, so `withHeld` can observe a holder. */
  const lease = (name: string, cli = "claude") => {
    const child = spawn("sleep", ["600"], { stdio: "ignore" }); holders.push(child);
    return w.hold(name, `s-${name}`, child.pid!);
  };
  const boxA = allocateProjectMailbox(w.n, w.A).mailbox, boxB = allocateProjectMailbox(w.n, w.B).mailbox;
  for (const name of ["alpha-lead", "alpha-w1", "alpha-w2", "alpha-w3", "beta-lead", "beta-w1"]) w.n.registerAgent(name);
  for (const name of ["alpha-lead", "alpha-w1", "alpha-w2", "alpha-w3"]) noteProject(w.n.store, name, w.A, true);
  for (const name of ["beta-lead", "beta-w1"]) noteProject(w.n.store, name, w.B, true);
  w.n.registerAgent("alpha-both"); noteProject(w.n.store, "alpha-both", w.A, true); noteProject(w.n.store, "alpha-both", w.B, true);
  const leadRec = w.lead(w.A, "alpha-lead"); w.lead(w.B, "beta-lead");
  const tokens = new Map<string, string>();
  const as = <T>(name: string, fn: () => T): T => {
    if (!tokens.has(name)) tokens.set(name, lease(name).token);
    return ls.withHeld(name, tokens.get(name)!, fn);
  };
  const snapshot = () => JSON.stringify([
    w.n.store.db.prepare("SELECT msg_id,agent,state FROM deliveries ORDER BY msg_id,agent").all().map((r) => ({ ...r })),
    w.n.store.db.prepare("SELECT k,v FROM kv WHERE k LIKE 'alias:%' ORDER BY k").all().map((r) => ({ ...r })),
  ]);
  return { ...w, boxA, boxB, ls, lease, as, leadRec, snapshot };
}

test("T495 AC2: the project's current lead moves mail persona to persona, persona to project mailbox and project mailbox to persona, with no owner signature", (t) => {
  const w = leadWorld(t);
  const m1 = w.mail("alpha-w1", "one"), m2 = w.mail("alpha-w1", "two"), done = w.mail("alpha-w1", "done"); w.n.ack(done, "alpha-w1");
  const proj = w.mail("alpha", "project mail"); // hits the slot through the bare-name rewrite
  assert.deepEqual(w.deliveriesOf(proj), [{ agent: w.boxA.slot, state: "delivered" }]);

  // persona -> persona
  const r1 = w.as("alpha-lead", () => leadForward(w.n, "alpha-lead", "alpha-w1", "alpha-w2"));
  assert.deepEqual({ ...r1, ids: undefined }, { ok: true, moved: 2, ids: undefined, deduplicated: 0, project: CLEO_A, label: "alpha" });
  assert.deepEqual(w.deliveriesOf(m1), [{ agent: "alpha-w2", state: "delivered" }], "the SAME message id, re-delivered");
  assert.deepEqual(w.deliveriesOf(done), [{ agent: "alpha-w1", state: "acked" }], "acked history stays");
  assert.equal(w.n.store.get("alias:alpha-w1"), "alpha-w2");
  assert.equal(w.n.store.db.prepare("SELECT count(*) n FROM messages WHERE id IN (?,?)").get(m1, m2)!.n, 2, "no forward envelope and no new message");

  // persona -> project mailbox (the alias follows)
  const m3 = w.mail("alpha-w3", "three");
  const r2 = w.as("alpha-lead", () => leadForward(w.n, "alpha-lead", "alpha-w3", w.boxA.slot));
  assert.equal(r2.ok, true);
  assert.deepEqual(w.deliveriesOf(m3), [{ agent: w.boxA.slot, state: "delivered" }]);
  assert.equal(w.n.store.get("alias:alpha-w3"), w.boxA.slot);

  // project mailbox -> persona: NO alias, future project mail keeps going to the project mailbox
  const r3 = w.as("alpha-lead", () => leadForward(w.n, "alpha-lead", w.boxA.slot, "alpha-w1"));
  assert.equal(r3.ok && r3.moved, 2, "the project mail and the one just moved in");
  assert.equal(w.n.store.get(`alias:${w.boxA.slot}`), undefined);
  assert.deepEqual(w.deliveriesOf(proj), [{ agent: "alpha-w1", state: "delivered" }]);
  assert.deepEqual(w.deliveriesOf(w.mail("alpha", "later project mail")), [{ agent: w.boxA.slot, state: "delivered" }]);

  // AC4: every move left an audit row naming who allowed it, which lead record, which project and which messages.
  const rows = w.audits("identity.forward");
  assert.equal(rows.length, 3);
  for (const r of rows) {
    assert.equal(r.authority, "lead"); assert.equal(r.lead, "alpha-lead@testhost"); assert.equal(r.project, CLEO_A); assert.equal(r.lead_record, w.leadRec.id);
  }
  assert.deepEqual(rows.map((r) => [r.from, r.to, r.moved]), [["alpha-w1", "alpha-w2", 2], ["alpha-w3", w.boxA.slot, 1], [w.boxA.slot, "alpha-w1", 2]]);
  assert.deepEqual([...(rows[0]!.ids as string[])].sort(), [m1, m2].sort());
  assert.equal(w.audits("identity.forward_refused").length, 0);
  // No owner approval was asked for or consumed.
  assert.equal(w.n.store.db.prepare("SELECT count(*) n FROM kv WHERE k LIKE 'forward-used:%'").get()!.n, 0);
  assert.equal(w.audits("identity.forward").some((r) => "owner_fp" in r || "approval" in r), false);
});

test("T495 AC3: nothing but the current lead's own lease moves mail: every other caller, project, host and state is refused and moves nothing", (t) => {
  const w = leadWorld(t);
  const m1 = w.mail("alpha-w1", "one"), mb = w.mail("beta-w1", "beta one");
  const refuse = (label: string, caller: string, from: string, to: string, why: RegExp, run: <T>(fn: () => T) => T = (fn) => w.as(caller, fn)) => {
    const before = w.snapshot(), audited = w.audits("identity.forward_refused").length;
    const r = run(() => leadForward(w.n, caller, from, to));
    assert.equal(r.ok, false, `${label}: must be refused`);
    assert.match((r as { reason: string }).reason, why, label);
    assert.equal(w.snapshot(), before, `${label}: moved nothing`);
    assert.equal(w.audits("identity.forward_refused").length, audited + 1, `${label}: the refusal is audited`);
    assert.equal(w.audits("identity.forward").length, 0, `${label}: and no move is recorded`);
  };

  // A role label is not a lead record; an ordinary member and a persona of another project are not the lead either.
  registerIdentity(w.n.store, { name: "alpha-decoy", role: "lead" }); w.n.registerAgent("alpha-decoy", { role: "lead" }); noteProject(w.n.store, "alpha-decoy", w.A, true);
  refuse("role-label decoy", "alpha-decoy", "alpha-w1", "alpha-w2", /not the current lead of any project/);
  refuse("an ordinary member", "alpha-w2", "alpha-w1", "alpha-lead", /not the current lead of any project/);
  // The lead of project B moves nothing of project A's, and nothing between A and B.
  refuse("the lead of another project", "beta-lead", "alpha-w1", "alpha-w2", /not both mailboxes of one project that beta-lead leads/);
  refuse("both projects at once", "alpha-lead", "alpha-w1", "beta-w1", /not both mailboxes of one project/);
  refuse("a target outside the project", "alpha-lead", "alpha-w1", "beta-lead", /not both mailboxes of one project/);
  refuse("a source outside the project", "alpha-lead", "beta-w1", "alpha-w2", /not both mailboxes of one project/);
  // A persona that also works for another project, as source or as target, stays owner-only.
  refuse("a multi-project source", "alpha-lead", "alpha-both", "alpha-w2", /not both mailboxes of one project/);
  refuse("a multi-project target", "alpha-lead", "alpha-w1", "alpha-both", /not both mailboxes of one project/);
  // A name with no binding at all, and one that is not a mailbox.
  w.n.registerAgent("alpha-unbound");
  refuse("an unbound persona", "alpha-lead", "alpha-unbound", "alpha-w2", /not both mailboxes of one project/);
  noteProject(w.n.store, "alpha-ghost", w.A, true); // bound to the project but never a mailbox on this host
  refuse("a target that is not a mailbox here", "alpha-lead", "alpha-w3", "alpha-ghost", /alpha-ghost is not a mailbox on testhost/);
  refuse("the same mailbox twice", "alpha-lead", "alpha-w1", "alpha-w1", /two different mailboxes/);
  refuse("slot to another slot", "alpha-lead", w.boxA.slot, w.boxB.slot, /another project mailbox/);
  refuse("slot of another project", "alpha-lead", "alpha-w1", w.boxB.slot, /not both mailboxes of one project/);
  // A live session holds the source: its own session should rename itself.
  const holder = spawn("sleep", ["600"], { stdio: "ignore" }); t.after(() => holder.kill("SIGKILL"));
  w.hold("alpha-w1", "s-w1", holder.pid!);
  refuse("a live-held source", "alpha-lead", "alpha-w1", "alpha-w2", /alpha-w1 is held by live claude session/);
  // Outside the caller's own lease: a plain call, a read-only lease, and another persona's lease.
  const bare = w.snapshot(), bareAudits = w.audits("identity.forward_refused").length;
  const noLease = leadForward(w.n, "alpha-lead", "alpha-w3", "alpha-w1");
  assert.equal(noLease.ok, false); assert.match((noLease as { reason: string }).reason, /not running inside the caller's own session lease/);
  assert.equal(w.snapshot(), bare); assert.equal(w.audits("identity.forward_refused").length, bareAudits + 1);
  const leadToken = w.as("alpha-lead", () => w.n.store.db.prepare("SELECT token FROM identity_leases WHERE name=?").get("alpha-lead")!.token as string);
  const readOnly = w.ls.withHeldRead("alpha-lead", leadToken, () => authorizeLeadForward(w.n, "alpha-lead", "alpha-w3", "alpha-w1"));
  assert.equal(readOnly.ok, false, "a read-only scope is not a write scope"); assert.match((readOnly as { reason: string }).reason, /not running inside the caller's own session lease/);
  assert.equal(w.ls.withHeld("alpha-lead", leadToken, () => authorizeLeadForward(w.n, "alpha-lead", "alpha-w3", "alpha-w1").ok), true, "the same check passes in the write scope");
  const borrowed = w.as("alpha-w2", () => leadForward(w.n, "alpha-lead", "alpha-w3", "alpha-w1"));
  assert.equal(borrowed.ok, false, "another persona's lease does not speak for the lead"); assert.match((borrowed as { reason: string }).reason, /not running inside the caller's own session lease/);
  assert.deepEqual(w.deliveriesOf(m1), [{ agent: "alpha-w1", state: "delivered" }]); assert.deepEqual(w.deliveriesOf(mb), [{ agent: "beta-w1", state: "delivered" }]);
});

test("T495 AC3: an expired, revoked, replaced or other-host lead record is not a lead, and the fence holds between the check and the move", (t) => {
  const w = leadWorld(t);
  w.mail("alpha-w1", "one");
  const attempt = () => w.as("alpha-lead", () => leadForward(w.n, "alpha-lead", "alpha-w1", "alpha-w2"));
  const ok = (): boolean => attempt().ok;
  const reset = () => { w.n.store.db.prepare("UPDATE deliveries SET agent='alpha-w1' WHERE agent='alpha-w2'").run(); w.n.store.db.prepare("DELETE FROM kv WHERE k='alias:alpha-w1'").run(); };
  const spent = (label: string, designate: () => void) => { designate(); assert.equal(ok(), false, label); assert.equal(w.deliveriesOf(w.n.store.db.prepare("SELECT id FROM messages").get()!.id as string)[0]?.agent, "alpha-w1", `${label}: moved nothing`); };

  // Replaced: a newer record names someone else, so the previous lead is no longer one.
  const second = w.lead(w.A, "alpha-w2");
  assert.equal(ok(), false, "replaced by another lead");
  assert.deepEqual(projectsLedBy(w.n, "alpha-lead").map((m) => m.key), [], "and the single lookup agrees");
  // T562: a revoked replacement stays the head; the prior designation never silently regains authority.
  const rv2 = makeLeadRevocation(second.id, w.owner.publicKey); revokeLead(w.n, rv2, w.sign(rv2));
  assert.equal(ok(), false, "revoking the replacement leaves no lead instead of reviving the prior designation");
  reset();
  const rv1 = makeLeadRevocation(w.leadRec.id, w.owner.publicKey); revokeLead(w.n, rv1, w.sign(rv1));
  assert.equal(ok(), false, "revoked");
  // Re-designated for the old lead it works again; designated for another host it does not; expired it does not.
  w.lead(w.A, "alpha-lead"); assert.equal(ok(), true, "a fresh record");
  reset();
  spent("designated for another host", () => { const rec = makeLead({ project: w.A, agent: "alpha-lead", host: "elsewhere", ownerPub: w.owner.publicKey, now: new Date(Date.now() + 1000) }); storeLead(w.n, rec, w.sign(rec)); });
  spent("expired", () => { const rec = makeLead({ project: w.A, agent: "alpha-lead", host: "testhost", ownerPub: w.owner.publicKey, now: new Date(Date.now() - 400 * DAY) }); storeLead(w.n, rec, w.sign(rec)); });

  // The fence: authorised a moment ago, replaced before the move. The move re-checks inside its own transaction.
  const w2 = leadWorld(t);
  const id = w2.mail("alpha-w1", "one");
  w2.as("alpha-lead", () => {
    assert.equal(authorizeLeadForward(w2.n, "alpha-lead", "alpha-w1", "alpha-w2").ok, true, "authorised");
    w2.lead(w2.A, "alpha-w2"); // the owner replaces the lead right now
    const r = leadForward(w2.n, "alpha-lead", "alpha-w1", "alpha-w2");
    assert.equal(r.ok, false, "the move did not trust the earlier check");
  });
  assert.deepEqual(w2.deliveriesOf(id), [{ agent: "alpha-w1", state: "delivered" }]);
  assert.equal(leadingReaders(w2.n, "alpha-lead").length, 0);

  // The real race: the owner replaces the lead AFTER leadForward's early look and BEFORE its transaction opens. Single-threaded code cannot
  // interleave that, so the transaction is interposed: the replacement lands in the gap, and the move must notice it inside the transaction.
  const w3 = leadWorld(t);
  const id3 = w3.mail("alpha-w1", "one");
  w3.as("alpha-lead", () => {
    const store = w3.n.store as unknown as { tx: (fn: () => unknown) => unknown };
    const real = store.tx.bind(store);
    store.tx = (fn) => { store.tx = real; w3.lead(w3.A, "alpha-w2"); return real(fn); };
    const r = leadForward(w3.n, "alpha-lead", "alpha-w1", "alpha-w2");
    assert.equal(r.ok, false, "the authority was re-checked inside the transaction, after the replacement");
  });
  assert.deepEqual(w3.deliveriesOf(id3), [{ agent: "alpha-w1", state: "delivered" }], "and nothing moved");
  assert.equal(w3.audits("identity.forward").length, 0);
});
