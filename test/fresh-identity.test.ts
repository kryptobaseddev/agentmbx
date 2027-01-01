// T1187: `agentmbx host fresh-identity` gives a copied computer its own name and keys, whole or not at all, without a word to
// anyone under the shared key; doctor and `host rotate` notice a copy.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { PassThrough } from "node:stream";
import { promisify } from "node:util";
import { fingerprint } from "../src/crypto.ts";
import { doctor } from "../src/doctor.ts";
import { describePlan, freshIdentity, ownerDecides, planFreshIdentity, undoFreshIdentity } from "../src/fresh-identity.ts";
import { computerSeams, copyState, recordComputer, sharedKeyRefusal } from "../src/host-copy.ts";
import { assertIdentityUnchanged, changeSeams, STORE_IN_USE } from "../src/identity-change.ts";
import { IdentityLeases, inspectLeaseProcess } from "../src/identity-leases.ts";
import { MbxNode } from "../src/node.ts";
import { RelayCore, startRelayServer } from "../src/relay.ts";
import { relayOpen, relayPushOutbox, relayReceive } from "../src/relay-v2.ts";
import { installService } from "../src/service.ts";
import { Store } from "../src/store.ts";

process.env.MBX_NO_DESKTOP = "1";
const RELAY = "http://relay.test:7374", exec = promisify(execFile), entry = resolve("bin/agentmbx.js");
const SIGNED_IN = ["cloud.key", "cloud-enrolment.json", "nexus.json"];
const read = (home: string, f: string) => readFileSync(join(home, f), "utf8");
const json = (home: string, f: string) => JSON.parse(read(home, f)) as Record<string, string>;
const count = (n: MbxNode, sql: string) => Number((n.store.db.prepare(sql).get() as { c: number }).c);
const freePort = () => new Promise<number>((done) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as AddressInfo; s.close(() => done(port)); }); });

function temp(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "mbx-fresh-"));
  t.after(() => rmSync(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
  return dir;
}

/** The owner at a terminal who types `answer`. */
function typed(answer: string, tty = { input: true, output: true }) {
  const input = Object.assign(new PassThrough(), { isTTY: tty.input }), output = Object.assign(new PassThrough(), { isTTY: tty.output });
  input.end(answer + "\n");
  return { input, output };
}
const decisions = (home: string) => { const n = new MbxNode(home); try { return (n.store.db.prepare("SELECT json_extract(detail,'$.decision') d FROM audit WHERE event='host.identity_decision' ORDER BY rowid").all() as { d: string }[]).map((r) => r.d); } finally { n.close(); } };

/** A closed home with one of everything that belongs to its identity. */
async function seeded(t: TestContext) {
  const dir = temp(t), home = join(dir, "mail"), n = new MbxNode(home, { host: "alpha", bind: "127.0.0.1", port: await freePort() });
  n.registerAgent("alice"); n.registerAgent("bob");
  n.send({ from: "alice", to: ["bob"], subject: "kept", body: "old mail" });
  n.rotateKeys(); // leaves retired-keys.json and a rotation record that names the key in use
  n.addApprovedPeer({ host: "gamma", pubkey: "x".repeat(44), owner_pubkey: null, addr: "127.0.0.1:1" }, "fixture");
  n.send({ from: "alice", to: ["carol@gamma"], subject: "queued", body: "signed by the old key" });
  const pub = n.key.publicKey;
  for (const k of ["relay-rotations:R", `relay-enrolled-v2:R:${pub}:K:E`, "relay-enc-ad:R", "relay-senders:R", "relay-epoch:R", "relay-acked:R:E", "relay-enrol-backoff:R", "relay-state:R",
    "nexus.mail-sender", "nexus.mail-grant", "sync.link", "relay-key:R", "relay-key-src:R", "nexus.mail-off"]) n.store.set(k, "1");
  n.store.db.exec("INSERT INTO relay_position VALUES ('R','E',7,'2027-01-01T00:00:00Z')");
  n.store.db.exec("INSERT INTO session_exposures VALUES ('alpha','codex','s1','{\"host\":\"alpha\"}')");
  n.close();
  for (const f of SIGNED_IN) writeFileSync(join(home, f), JSON.stringify({ old: f }), { mode: 0o600 });
  mkdirSync(join(home, "agent-leases"), { mode: 0o700 });
  writeFileSync(join(home, "agent-leases", "alice.json"), '{"stopped":"revoked"}', { mode: 0o600 });
  writeFileSync(join(home, "config.json"), JSON.stringify({ ...json(home, "config.json"), relay: RELAY, relay_grant: { file: "/x", relay: RELAY } }), { mode: 0o600 });
  const env = { HOME: dir, MBX_HOME: home, PATH: process.env.PATH!, AGENTMBX_DEV: "1", MBX_NO_MDNS: "1", MBX_NO_DESKTOP: "1", MBX_NO_UPDATE_CHECK: "1" };
  const cli = (args: string[], o: { env?: Record<string, string>; preload?: string } = {}) =>
    exec(process.execPath, [...(o.preload ? ["--import", o.preload] : []), entry, ...args], { cwd: dir, env: { ...env, ...o.env }, timeout: 60_000 })
      .then((r) => ({ ...r, code: 0 as number | null }), (e: { stdout: string; stderr: string; code: number | null }) => e);
  const daemon = async () => {
    const d = spawn(process.execPath, [entry, "daemon"], { cwd: dir, env, stdio: ["ignore", "pipe", "ignore"] }), gone = once(d, "exit");
    const stop = async () => { if (d.exitCode === null && d.signalCode === null) d.kill(); await gone; };
    t.after(stop);
    let out = "";
    d.stdout.on("data", (x) => { out += x; });
    await t.waitFor(() => assert.match(out, / listening on /), { timeout: 20_000 });
    return { stop, running: () => d.exitCode === null && d.signalCode === null };
  };
  return { dir, home, pub, cli, daemon };
}

/** Every file of a home with its content. SQLite's own -wal and -shm files come and go with each reader. */
const snapshot = (home: string) => Object.fromEntries((readdirSync(home, { recursive: true }) as string[]).filter((f) => !/-(wal|shm)$/.test(f) && f !== "identity-change.lock" && statSync(join(home, f)).isFile()).sort()
  .map((f) => [f, createHash("sha256").update(readFileSync(join(home, f))).digest("hex")]));

/** Name, keys, store rows and files all belong to one identity. Returns which. */
function whole(home: string, old: { pub: string; enc: string }): "old" | "new" {
  const n = new MbxNode(home);
  try {
    const was = n.host === "alpha";
    assert.equal(n.key.publicKey === old.pub, was, "the host key belongs to the name");
    assert.equal(n.encKey.publicKey === old.enc, was, "the encryption key belongs to the name");
    assert.deepEqual(n.agents().filter((a) => a.name === "bob").map((a) => a.host), [n.host]);
    for (const f of [...SIGNED_IN, "rotations.json", "retired-keys.json", "agent-leases"]) assert.equal(existsSync(join(home, f)), was, f);
    assert.equal(count(n, "SELECT count(*) c FROM relay_position"), was ? 1 : 0);
    assert.equal(n.inbox("bob", { all: true })[0]?.body, "old mail");
    assert.equal(existsSync(join(home, "identity-change.json")), false, "the change is completed");
    return was ? "old" : "new";
  } finally { n.close(); }
}

test("AC1: without --apply the plan is shown and nothing changes", async (t) => {
  const c = await seeded(t), before = snapshot(c.home);
  const r = await c.cli(["host", "fresh-identity", "--host", "alpha-two"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /alpha -> alpha-two/);
  assert.match(r.stdout, /1 queued outgoing deliveries are not sent/);
  assert.match(r.stdout, /^ {2}[0-9A-Z]{26} to carol@gamma: queued$/m, "the unsent message is named");
  assert.match(r.stdout, /Nothing was changed/);
  assert.deepEqual(snapshot(c.home), before);
  for (const [name, why] of [["alpha", /already called alpha/], ["gamma", /another computer this one knows/], ["Not A Name", /invalid host name/]] as const)
    assert.throws(() => planFreshIdentity(c.home, name), why);
});

test("the plan names at most 20 unsent messages and then counts, and says that receipts are dropped", async (t) => {
  const c = await seeded(t), n = new MbxNode(c.home);
  for (let i = 0; i < 24; i++) n.send({ from: "alice", to: ["carol@gamma"], subject: `more ${i}`, body: "x" });
  n.store.db.exec("INSERT INTO receipt_outbox (msg_id,agent,host,state,at,next_at) VALUES ('m','bob','gamma','read','2027-01-01T00:00:00Z','2027-01-01T00:00:00Z')");
  n.close();
  const lines = describePlan(planFreshIdentity(c.home, "alpha-two"));
  assert.equal(lines.filter((l) => l.includes(" to carol@gamma: ")).length, 20);
  assert.ok(lines.includes("  and 5 more"), lines.join("\n"));
  assert.ok(lines.some((l) => l.startsWith("1 delivery receipts for other computers are dropped")));
});

test("a mailbox nobody could reach before is listed and does not stop --apply; one the change would break does", async (t) => {
  const c = await seeded(t), n = new MbxNode(c.home), before = read(c.home, "host.key");
  n.store.db.exec("INSERT INTO identities (name,role,registered_at) VALUES ('ghost','worker','2027-01-01T00:00:00Z')"); // registered, never used
  n.close();
  const plan = planFreshIdentity(c.home, "alpha-two");
  assert.deepEqual(plan.unreachable, ["ghost"]);
  assert.ok(describePlan(plan).some((l) => /by name already.*ghost/.test(l)));

  const known = MbxNode.prototype.knownLocalName;
  MbxNode.prototype.knownLocalName = function (name) { return !(name === "bob" && this.host === "alpha-two") && known.call(this, name); };
  try { assert.throws(() => freshIdentity(c.home, "alpha-two"), /could not receive mail afterwards: bob\. Nothing was changed/); }
  finally { MbxNode.prototype.knownLocalName = known; }
  assert.equal(read(c.home, "host.key"), before);
  assert.deepEqual(freshIdentity(c.home, "alpha-two").plan.unreachable, ["ghost"]);
});

test("a store file replaced while its opener waited is closed before any write", async (t) => {
  const c = await seeded(t), db = join(c.home, "mbx.db"), other = join(c.dir, "other.db");
  cpSync(db, other);
  // The option is read after SQLite opened the file and before the first statement: where an opener waits for the lock.
  assert.throws(() => new Store(c.home, { get allowIdentityMigration() { if (existsSync(other)) renameSync(other, db); return false; } }), /identity of this computer is being changed/);
  new MbxNode(c.home).close();
});

test("AC2: a running daemon, an idle open store and a live lease each refuse, and nothing is stopped or changed", { timeout: 120_000 }, async (t) => {
  const c = await seeded(t);
  const d = await c.daemon(), keys = [read(c.home, "host.key"), read(c.home, "config.json")];
  const busy = await c.cli(["host", "fresh-identity", "--host", "alpha-two", "--apply"]);
  assert.equal(busy.code, 1);
  assert.match(busy.stderr, /daemon or an agent session has the mailbox store open, and this command never stops them/);
  assert.equal(d.running(), true, "the daemon still runs");
  assert.equal((await fetch(`http://127.0.0.1:${json(c.home, "config.json").port}/v1/status`)).status, 200, "and answers");
  await d.stop();

  const open = new MbxNode(c.home); // what an idle MCP process holds
  assert.throws(() => freshIdentity(c.home, "alpha-two"), { message: STORE_IN_USE });
  const lease = new IdentityLeases(open.store).claim("bob", { pid: process.pid, start: inspectLeaseProcess(process.pid).start!, keyFp: "aaaa-aaaa-aaaa-aaaa", cli: "codex", sessionId: "s" });
  open.close();
  assert.deepEqual(planFreshIdentity(c.home, "alpha-two").live, ["bob"]);
  assert.throws(() => freshIdentity(c.home, "alpha-two"), /agent sessions still hold bob/);
  assert.deepEqual([read(c.home, "host.key"), read(c.home, "config.json")], keys);
  assert.ok(!readdirSync(c.home).some((f) => f.startsWith("identity-backup-")), "a refusal comes before the backup");
  const after = new MbxNode(c.home);
  assert.equal(new IdentityLeases(after.store).release("bob", lease.token), true, "the lease was still held");
  after.close();
  assert.equal(freshIdentity(c.home, "alpha-two").plan.to, "alpha-two", "with the session ended it works");
});

test("AC3: --apply changes name and keys together, sets the old identity aside in a private backup and retires nothing", async (t) => {
  const c = await seeded(t), old = { host: read(c.home, "host.key"), enc: read(c.home, "enc.key") };
  const r = await c.cli(["host", "fresh-identity", "--host", "alpha-two", "--apply"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /pair again with: gamma/);
  const dir = join(c.home, readdirSync(c.home).find((f) => f.startsWith("identity-backup-"))!);
  for (const f of ["", ...readdirSync(dir, { recursive: true }) as string[]]) { const s = statSync(join(dir, f)); assert.equal(s.mode & 0o777, s.isDirectory() ? 0o700 : 0o600, f); }
  assert.equal(read(dir, "host.key"), old.host);
  assert.equal(read(dir, "enc.key"), old.enc);
  for (const f of [...SIGNED_IN, "rotations.json", "retired-keys.json", "mbx.db", "agent-leases/alice.json"]) assert.ok(existsSync(join(dir, f)), `${f} is in the backup`);
  for (const f of [...SIGNED_IN, "rotations.json", "retired-keys.json", "agent-leases"]) assert.equal(existsSync(join(c.home, f)), false, `${f} is set aside`);
  for (const f of ["config.json", "host.key", "enc.key", "mbx.db"]) assert.equal(statSync(join(c.home, f)).mode & 0o777, 0o600, f);

  const n = new MbxNode(c.home);
  t.after(() => n.close());
  assert.equal(n.host, "alpha-two");
  assert.notEqual(n.key.publicKey, c.pub);
  assert.notEqual(read(c.home, "enc.key"), old.enc);
  assert.deepEqual(n.hostKeys("alpha-two"), [n.key.publicKey], "the shared key is no key of this computer any more");
  assert.equal(json(c.home, "config.json").relay, RELAY);
  assert.equal(json(c.home, "config.json").relay_grant, undefined, "a grant is bound to the old key");
  const kv = (n.store.db.prepare("SELECT k FROM kv WHERE k GLOB 'relay-*' OR k GLOB 'nexus.*' OR k GLOB 'sync.*' ORDER BY k").all() as { k: string }[]).map((x) => x.k);
  assert.deepEqual(kv, ["nexus.mail-off", "relay-key-src:R", "relay-key:R"], "only the relay's own key and the owner's no stay");
  for (const table of ["relay_position", "outbox"]) assert.equal(count(n, `SELECT count(*) c FROM ${table}`), 0, table);
  assert.deepEqual({ ...n.store.db.prepare("SELECT host, json_extract(record,'$.host') r FROM session_exposures").get() }, { host: "alpha-two", r: "alpha-two" }, "what a session read from outside is not forgotten");
  assert.deepEqual(n.agents().filter((a) => a.host === "alpha"), []);
  n.send({ from: "alice", to: ["bob"], subject: "new", body: "new mail" });
  assert.deepEqual(n.inbox("bob").map((m) => m.body).sort(), ["new mail", "old mail"], "the mailbox, its old mail and new local mail are there");
  assert.throws(() => assertIdentityUnchanged(c.home, "alpha"), /being changed/, "a process that read the old name does not go on with it");
});

test("AC4: a crash at any step leaves the whole old or the whole new identity", { timeout: 600_000 }, async (t) => {
  const c = await seeded(t), old = { pub: c.pub, enc: json(c.home, "enc.key").publicKey };
  const steps: string[] = [], dry = join(c.dir, "dry");
  cpSync(c.home, dry, { recursive: true });
  changeSeams.step = (s) => { steps.push(s); };
  try { freshIdentity(dry, "alpha-two"); } finally { changeSeams.step = () => {}; }
  assert.ok(steps.length > 20 && steps.indexOf("journal") === 1, steps.join());
  const preload = new URL("./fixtures/identity-crash.ts", import.meta.url).href;
  const undone = join(c.dir, "undone"), undoSteps: string[] = []; // the way back is as safe as the way there
  cpSync(c.home, undone, { recursive: true });
  const saved = basename(freshIdentity(undone, "alpha-two").backup), again = join(c.dir, "dry-undo");
  cpSync(undone, again, { recursive: true });
  changeSeams.step = (s) => { undoSteps.push(s); };
  try { undoFreshIdentity(again, join(again, saved)); } finally { changeSeams.step = () => {}; }
  assert.ok(undoSteps.length > 20 && undoSteps.includes("agent-leases"), undoSteps.join());
  for (const step of undoSteps) {
    const home = join(c.dir, "crash-undo");
    cpSync(undone, home, { recursive: true });
    const r = await c.cli(["host", "fresh-identity", "--undo", join(home, saved), "--apply"], { preload, env: { MBX_HOME: home, TEST_CRASH_STEP: step } });
    assert.notEqual(r.code, 0, `undo ${step} was reached`);
    assert.equal(whole(home, old), step === "prepared" ? "new" : "old", `undo ${step}`);
    assert.equal(copyState(home), step === "prepared" ? null : "restored", `undo ${step}: the shared key is marked`);
    rmSync(home, { recursive: true });
  }
  for (const step of steps) {
    const home = join(c.dir, "crash");
    cpSync(c.home, home, { recursive: true });
    const r = await c.cli(["host", "fresh-identity", "--host", "alpha-two", "--apply"], { preload, env: { MBX_HOME: home, TEST_CRASH_STEP: step } });
    assert.notEqual(r.code, 0, `${step} was reached`);
    assert.equal(whole(home, old), step === "prepared" ? "old" : "new", step);
    rmSync(home, { recursive: true });
  }
});

test("AC4: --undo restores the backup; the daemon then needs the owner's word; an undo can be undone", { timeout: 120_000 }, async (t) => {
  const c = await seeded(t), old = { pub: c.pub, enc: json(c.home, "enc.key").publicKey };
  const { backup } = freshIdentity(c.home, "alpha-two"), fresh = read(c.home, "host.key");
  const shown = await c.cli(["host", "fresh-identity", "--undo", backup]);
  assert.match(shown.stdout, /WARNING: that key is shared with another computer/);
  assert.equal(read(c.home, "host.key"), fresh, "without --apply nothing changes");
  assert.throws(() => undoFreshIdentity(c.home, c.dir), /not a complete backup/);

  const undone = await c.cli(["host", "fresh-identity", "--undo", backup, "--apply"]);
  assert.equal(undone.code, 0, undone.stderr);
  assert.equal(whole(c.home, old), "old");
  const second = join(c.home, readdirSync(c.home).filter((f) => f.startsWith("identity-backup-")).sort().at(-1)!);
  assert.notEqual(second, backup);

  const refused = await c.cli(["daemon"]);
  assert.equal(refused.code, 1);
  assert.match(refused.stderr, /the daemon does not start.*run: agentmbx host fresh-identity --host <new name> --apply.*the owner's decision alone.*--keep-shared-key/);
  assert.throws(() => installService(c.home), /the daemon does not start/);

  // The override is the owner's: no terminal, half a terminal or another answer changes nothing.
  const script = await c.cli(["host", "fresh-identity", "--keep-shared-key"]);
  assert.equal(script.code, 1);
  assert.match(script.stderr, /owner's decision, and it needs the owner at a terminal/);
  for (const tty of [{ input: false, output: true }, { input: true, output: false }]) await assert.rejects(ownerDecides(c.home, "keep", typed("alpha", tty)), /at a terminal/);
  for (const answer of ["", "yes", "alpha-two"]) await assert.rejects(ownerDecides(c.home, "keep", typed(answer)), /not confirmed; nothing was changed/);
  await assert.rejects(ownerDecides(c.home, "same", typed("alpha")), /--same-computer does not apply/);
  assert.ok(sharedKeyRefusal(c.home), "still refused");
  assert.deepEqual(decisions(c.home), []);
  assert.match(await ownerDecides(c.home, "keep", typed("alpha")), /keeps the shared host key/);
  assert.deepEqual(decisions(c.home), ["keep-shared-key"], "the decision is in the audit log");
  await (await c.daemon()).stop();
  const rotate = await c.cli(["host", "rotate"]);
  assert.equal(rotate.code, 1, "the key is still shared, so a rotation would still cut the other computer off");
  const [told] = (await doctor({ home: c.dir, cmd: ["agentmbx"], which: () => null, useClis: false } as never, c.home, { peerTimeoutMs: 200 })).filter((x) => x.id === "copied-identity");
  for (const text of [rotate.stderr, `${told?.label}. ${told?.fix}`]) {
    assert.match(text, /the owner kept it on purpose.*one step ends that: agentmbx host fresh-identity --host <new name> --apply/);
    assert.doesNotMatch(text, /keep-shared-key|same-computer/, "no way back to where the owner already was");
  }

  undoFreshIdentity(c.home, second);
  assert.equal(read(c.home, "host.key"), fresh);
  assert.equal(sharedKeyRefusal(c.home), null, "the computer's own key needs nobody's word");
});

test("AC5: doctor reports a copied identity and is quiet on a normal computer; host rotate refuses on the copy", async (t) => {
  const c = await seeded(t), real = computerSeams.id;
  t.after(() => { computerSeams.id = real; });
  const copied = async () => (await doctor({ home: c.dir, cmd: ["agentmbx"], which: () => null, useClis: false } as never, c.home, { peerTimeoutMs: 200 })).filter((x) => x.id === "copied-identity");
  computerSeams.id = () => "computer-one";
  assert.deepEqual(await copied(), [], "nothing recorded yet");
  recordComputer(c.home);
  assert.ok(!read(c.home, "computer.json").includes("computer-one"), "only a hash is kept");
  assert.deepEqual(await copied(), []);

  computerSeams.id = () => "computer-two";
  recordComputer(c.home); // the daemon's start on the copy does not hide it
  const [check] = await copied();
  assert.equal(check?.level, "warn");
  assert.match(check!.label, /may have been copied from another computer, or the hardware id of this computer changed/);
  assert.match(check!.fix!, /agentmbx host fresh-identity --host <new name> --apply.*after a repair.*--same-computer/);
  const n = new MbxNode(c.home);
  try { assert.throws(() => n.rotateKeys(), /may have been copied.*agentmbx host fresh-identity --host/); assert.equal(json(c.home, "host.key").publicKey, c.pub); } finally { n.close(); }
  computerSeams.id = () => null;
  assert.deepEqual(await copied(), [], "an unreadable computer id is no evidence");

  computerSeams.id = () => "computer-two";
  const repaired = join(c.dir, "repaired");
  cpSync(c.home, repaired, { recursive: true });
  await assert.rejects(ownerDecides(repaired, "same", typed("alpha", { input: false, output: false })), /at a terminal/);
  await assert.rejects(ownerDecides(repaired, "same", typed("no")), /not confirmed/);
  assert.equal(copyState(repaired), "computer-changed");
  await ownerDecides(repaired, "same", typed("alpha"));
  assert.equal(copyState(repaired), null);
  assert.deepEqual(decisions(repaired), ["same-computer"]);
  const m = new MbxNode(repaired);
  try { assert.equal(m.rotateKeys().rec.old_pub, c.pub, "host rotate works again"); } finally { m.close(); }

  freshIdentity(c.home, "alpha-two");
  assert.deepEqual(await copied(), [], "the copy has an identity of its own");
});

test("AC5: the daemon records its computer, and host rotate refuses in the command line too", { timeout: 60_000, skip: existsSync("/etc/machine-id") || process.platform === "darwin" ? false : "no computer id here" }, async (t) => {
  const c = await seeded(t);
  await (await c.daemon()).stop();
  assert.match(json(c.home, "computer.json").computer, /^[0-9a-f]{64}$/);
  writeFileSync(join(c.home, "computer.json"), JSON.stringify({ v: 1, computer: "0".repeat(64) }));
  const r = await c.cli(["host", "rotate"]);
  assert.equal(r.code, 1);
  assert.match(r.stderr, /agentmbx host fresh-identity --host/);
  assert.equal(json(c.home, "host.key").publicKey, c.pub);
});

test("AC6: the copy gets its own identity, the original keeps its relay enrolment and mail, and no relay call names the old key", async (t) => {
  const dir = temp(t), core = new RelayCore(), server = await startRelayServer(core, 0, "127.0.0.1");
  t.after(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => r()); }));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const calls: string[] = [];
  const f: typeof fetch = (input, init) => fetch(String(input).replace(RELAY, url), init);
  const recorded: typeof fetch = (input, init) => { calls.push(decodeURIComponent(String(input)) + JSON.stringify([...new Headers(init?.headers)]) + String(init?.body ?? "")); return f(input, init); };
  const open = async (n: MbxNode, via = f) => { const s = await relayOpen(n, RELAY, via); assert.ok(s, `${n.host} has a relay session`); return s; };
  const pair = (x: MbxNode, y: MbxNode) => {
    x.addApprovedPeer({ host: y.host, pubkey: y.key.publicKey, owner_pubkey: null, addr: "127.0.0.1:1" }, "fixture");
    y.addApprovedPeer({ host: x.host, pubkey: x.key.publicKey, owner_pubkey: null, addr: "127.0.0.1:1" }, "fixture");
  };
  const push = async (n: MbxNode) => { n.store.db.prepare("UPDATE outbox SET attempts=2, next_at=?").run(new Date(Date.now() - 1000).toISOString()); return (await relayPushOutbox(n, await open(n))).accepted; };

  const home = join(dir, "original"), copyHome = join(dir, "copy");
  let original = new MbxNode(home, { host: "alpha" });
  original.registerAgent("bob");
  await open(original); original.rotateKeys(); await open(original);
  original.close();
  cpSync(home, copyHome, { recursive: true }); // the second computer is set up as a copy of the first
  original = new MbxNode(home);
  t.after(() => original.close());
  const key = original.key.publicKey, enrolment = core.store.getEnrolment(key), files = [read(home, "host.key"), read(home, "config.json")];
  assert.equal(enrolment?.host, "alpha");
  assert.throws(() => original.addApprovedPeer({ host: "alpha", pubkey: key, owner_pubkey: null, addr: "127.0.0.1:1" }, "fixture"), /same host key.*one of the two computers is a copy.*fresh-identity/);

  const shared = new MbxNode(copyHome);
  await open(shared, recorded);
  shared.close();
  assert.ok(calls.some((x) => x.includes(key)), "the recorder sees the shared key before the change");
  calls.length = 0;

  freshIdentity(copyHome, "alpha-two");
  const copy = new MbxNode(copyHome);
  t.after(() => copy.close());
  await open(copy, recorded); await open(copy, recorded);
  assert.ok(calls.length > 2);
  for (const x of calls) for (const old of [key, fingerprint(key)]) assert.ok(!x.includes(old), `a relay call names the old key: ${x.slice(0, 200)}`);
  assert.deepEqual(core.store.getEnrolment(key), enrolment, "the original's enrolment is unchanged");
  assert.equal(core.store.getEnrolment(copy.key.publicKey)?.host, "alpha-two");
  assert.deepEqual([read(home, "host.key"), read(home, "config.json")], files);

  const beta = new MbxNode(join(dir, "beta"), { host: "beta" });
  t.after(() => beta.close());
  pair(original, copy); pair(original, beta); pair(copy, beta);
  for (const n of [original, copy, beta]) await open(n);
  beta.send({ from: "carol", to: ["bob@alpha"], subject: "one", body: "for the original" });
  beta.send({ from: "carol", to: ["bob@alpha-two"], subject: "two", body: "for the copy" });
  assert.equal(await push(beta), 2);
  copy.send({ from: "bob", to: ["bob@alpha"], subject: "three", body: "from the copy" });
  assert.equal(await push(copy), 1);
  assert.equal(await relayReceive(copy, await open(copy)), 1);
  assert.equal(await relayReceive(original, await open(original)), 2);
  assert.deepEqual(copy.inbox("bob").map((m) => m.body), ["for the copy"]);
  assert.deepEqual(original.inbox("bob").map((m) => m.body).sort(), ["for the original", "from the copy"]);
});
