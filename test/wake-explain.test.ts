// T1161: one phone approval covers delivery and waking on this computer, across projects.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { main } from "../src/cli.ts";
import { canonical, fingerprint, generateKeyPair, signData } from "../src/crypto.ts";
import { armNexusPresence, HEARTBEAT_MS, removeNexusLink, writeNexusLink } from "../src/nexus-presence.ts";
import { admittedNexusSender, connectNexusSender, removeNexusSender } from "../src/nexus-sender.ts";
import { MbxNode } from "../src/node.ts";
import { unlockOwnerKey } from "../src/owner.ts";
import { APPROVAL_MAX_TTL_MS, requestHash } from "../src/owner-approval.ts";
import { acceptSigned, makeWakePolicy, MAX_HOP } from "../src/policy.ts";
import { noteProject, registerIdentity } from "../src/registry.ts";
import { RelayCore, startRelayServer } from "../src/relay.ts";
import { dispatchWakes } from "../src/wake.ts";
import { explainWake, formatWakeExplanation } from "../src/wake-explain.ts";
import { API, ENROLMENT, setup } from "./fixtures/nexus-sender.ts";
import { bindWakeLease } from "./helpers/wake-lease.ts";
import { writeCodexQueueStub } from "./helpers/codex-queue.ts";

const host = "nexus-acme", from = "kimi-dev@" + host;
process.env.MBX_NO_DESKTOP = "1";

function useEnv(t: TestContext, values: Record<string, string>) {
  const old = { ...process.env };
  Object.assign(process.env, values);
  t.after(() => { for (const k of Object.keys(values)) if (old[k] === undefined) delete process.env[k]; else process.env[k] = old[k]; });
}

test("T1161: one approval wakes live sessions in two projects without a policy or action authority", async t => {
  const f = setup(t), { node } = f;
  const bin = join(node.home, "codex"), log = join(node.home, "calls");
  writeCodexQueueStub(bin);
  useEnv(t, { MBX_CODEX_BIN: bin, MBX_TEST_WAKE_LOG: log });
  node.syncOwner();
  for (const agent of ["bob", "eve"]) {
    const cwd = join(node.home, agent);
    mkdirSync(cwd);
    registerIdentity(node.store, { name: agent, role: "dev" });
    noteProject(node.store, agent, cwd, true);
    bindWakeLease(node, { agent, cli: "codex", session_id: agent + "-session", pid: process.pid, cwd });
  }
  node.store.db.exec("DELETE FROM policies"); // Remove bindWakeLease's fixture delegation.
  assert.equal((await f.connect()).ok, true);
  const e = await f.mail({ kind: "request", to: ["bob@beta", "eve@beta"], hop: MAX_HOP });
  assert.equal(node.receive(e, host), "accepted");
  for (const agent of ["bob", "eve"]) {
    const row = node.message(e.id, agent)!;
    const d = node.wakeDecision(row, agent), p = node.policyFor(row, agent);
    assert.deepEqual([d.allowed, d.via, p.level, p.classes], [true, "nexus", "ask", []]);
    assert.notEqual(node.authorityFor(row)?.ok, true);
  }
  const sent = await dispatchWakes(node);
  assert.deepEqual(sent.filter(r => r.result.ok).map(r => r.agent).sort(), ["bob", "eve"], JSON.stringify(sent));
  assert.deepEqual(readFileSync(log, "utf8").trim().split("\n").sort(), ["bob-session", "eve-session"]);
  assert.equal(f.uploads.length, 1);
});

test("T1161: rate, depth, sender signature, key changes and owner denies constrain the phone approval", async t => {
  const f = setup(t), { node } = f;
  node.syncOwner();
  useEnv(t, { MBX_SAME_OWNER_WAKE_RATE: "1/3600" });
  assert.equal((await f.connect()).ok, true);
  const deliver = async (sender: string, hop = 0) => {
    const e = await f.mail({ from: sender, kind: "request", hop });
    assert.equal(node.receive(e, host), "accepted");
    return node.message(e.id, "bob")!;
  };
  const first = await deliver(from);
  assert.equal(node.wakeDecision(first, "bob").via, "nexus");
  assert.equal(node.wakeDecision({ ...first, origin: "local" }, "bob").allowed, false);
  const tampered = { ...JSON.parse(first.envelope), subject: "changed" };
  assert.equal(node.wakeDecision({ ...first, envelope: JSON.stringify(tampered) }, "bob").allowed, false);
  const limited = node.wakeDecision(await deliver(from), "bob");
  assert.equal(limited.allowed, false);
  assert.deepEqual(limited.rate, { used: 2, limit: 1, window_s: 3600 });
  const other = await deliver("another@" + host);
  assert.equal(node.wakeDecision(other, "bob").allowed, true);
  const deep = node.wakeDecision(await deliver("relay@" + host, MAX_HOP + 1), "bob");
  assert.equal(deep.allowed, false);
  assert.match(deep.reason, /relay depth/);
  assert.doesNotMatch(deep.reason, /policy/);
  const owner = unlockOwnerKey(node.home, "test-only-passphrase");
  const rec = makeWakePolicy({ agents: ["bob"], hosts: ["beta"], fromAgents: ["kimi-dev"], fromHosts: [host], deny: true, ownerPub: owner.publicKey });
  assert.equal(acceptSigned(node.store.db, { rec, sig: signData(owner.privateKey, canonical(rec)) }, "beta"), null);
  assert.equal(node.wakeDecision(first, "bob").policy, rec.id);
  assert.equal(explainWake(node, "bob", from).if_cloud_delegated?.policy, rec.id);
  f.n.sender = f.named(generateKeyPair().publicKey);
  assert.equal((await f.connect()).ok, true);
  assert.equal(node.wakeDecision(other, "bob").allowed, false, "an old key cannot wake from queued mail");
});

test("T1161: a running daemon asks once after link, remembers a refusal and asks for a changed key", async t => {
  const f = setup(t);
  removeNexusLink(f.node);
  f.n.respond = u => ({ status: "denied", proof: f.p.answer({ id: u.request.id, hash: requestHash(u.request) }, { decision: "deny" }) });
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  armNexusPresence(f.node, f.deps);
  const tick = async (ms: number) => { t.mock.timers.tick(ms); await setImmediate(); };
  await tick(3000);
  assert.deepEqual(f.calls, []);
  writeNexusLink(f.node.home, ENROLMENT, API);
  await tick(5000);
  const { requester, exp, iat } = f.uploads[0]!.request;
  assert.equal(requester.agent, "agentmbx-daemon");
  assert.equal(Date.parse(exp) - Date.parse(iat), APPROVAL_MAX_TTL_MS);
  f.n.respond = f.yes;
  writeNexusLink(f.node.home, ENROLMENT, API, new Date(Date.now() + 1000));
  await tick(HEARTBEAT_MS);
  assert.deepEqual([f.uploads.length, admittedNexusSender(f.node)], [1, null], "another login does not undo a denial");
  const key = generateKeyPair().publicKey;
  f.n.sender = f.named(key);
  await tick(HEARTBEAT_MS);
  await tick(HEARTBEAT_MS);
  assert.deepEqual([f.uploads.length, admittedNexusSender(f.node)], [2, { host, pubkey: key }]);
});

test("after unlink the daemon asks once on the new link, while an explicit off survives relinking", async t => {
  const f = setup(t), { node, uploads } = f;
  assert.ok((await f.connect()).ok);
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
  armNexusPresence(node, f.deps);
  const relink = async () => {
    removeNexusLink(node);
    assert.equal(admittedNexusSender(node), null);
    writeNexusLink(node.home, ENROLMENT, API, new Date(Date.now() + 1000));
    for (let i = 0; i < 2; i++) { t.mock.timers.tick(HEARTBEAT_MS); await setImmediate(); }
  };
  await relink();
  assert.deepEqual([uploads.length, admittedNexusSender(node)], [2, { host, pubkey: f.cloud.publicKey }]);
  assert.equal(uploads[1].request.requester.agent, "agentmbx-daemon");
  removeNexusSender(node);
  await relink();
  assert.deepEqual([uploads.length, admittedNexusSender(node)], [2, null]);
});

async function stopWhileWaiting(f: ReturnType<typeof setup>) {
  await assert.rejects(connectNexusSender(f.node, { agent: "agentmbx-daemon", ttlMs: APPROVAL_MAX_TTL_MS },
    { ...f.deps, sleep: async () => { throw new Error("daemon stopped"); } }), /daemon stopped/);
}

async function approvedWhileStopped(t: TestContext) {
  const f = setup(t);
  f.n.respond = () => ({ status: "pending", proof: null });
  await stopWhileWaiting(f);
  const answer = f.yes(f.uploads[0]!);
  f.n.respond = () => answer;
  return f;
}

for (const status of [404, 400]) {
  test(`T1161: restart after a failed upload retries only a missing request (HTTP ${status})`, async t => {
    const f = setup(t);
    f.n.post = 503;
    await stopWhileWaiting(f);
    assert.equal(f.uploads.length, 0);
    f.n.post = 201;
    f.n.missing = status;
    const restarted = new MbxNode(f.node.home);
    try {
      t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
      armNexusPresence(restarted, f.deps);
      const tick = async (ms: number) => { t.mock.timers.tick(ms); await setImmediate(); };
      await tick(3000);
      assert.equal(f.uploads.length, 0, "the restart only polls");
      assert.equal(restarted.store.db.prepare("SELECT status FROM owner_approvals").get()?.status, status === 404 ? "unsent" : "pending");
      await tick(HEARTBEAT_MS);
      await tick(HEARTBEAT_MS);
      assert.equal(f.uploads.length, status === 404 ? 1 : 0);
      assert.deepEqual(admittedNexusSender(restarted), status === 404 ? { host, pubkey: f.cloud.publicKey } : null);
    } finally { restarted.close(); }
  });
}

for (const change of ["none", "relinked", "off", "expired"]) {
  test(`T1161: restart polls the original phone request once if still valid (change: ${change})`, async t => {
    const f = await approvedWhileStopped(t), upload = f.uploads[0]!;
    assert.match(explainWake(f.node, "bob", from).if_cloud_delegated!.reason, /Check your phone/);
    const relinked = change === "relinked", expired = change === "expired";
    if (relinked) writeNexusLink(f.node.home, ENROLMENT, API, new Date(Date.now() + 1000));
    if (relinked || expired) {
      const oldAnswer = f.n.respond;
      f.n.respond = u => u.request.id === upload.request.id ? oldAnswer(u) : { status: "pending", proof: null };
      f.deps.sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
    }
    if (change === "off") removeNexusSender(f.node);
    if (expired) f.deps.now = () => Date.parse(upload.request.exp);
    const restarted = new MbxNode(f.node.home);
    try {
      t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: Date.now() });
      armNexusPresence(restarted, f.deps);
      t.mock.timers.tick(3000);
      await setImmediate();
      const valid = change === "none";
      assert.equal(f.uploads.length, relinked || expired ? 2 : 1); // expired after a day: asked again (T1176), the late yes is not used
      assert.equal(f.calls.filter(c => c === "GET /v1/host/owner-approvals/" + upload.request.id).length, valid ? 2 : 1);
      assert.deepEqual(admittedNexusSender(restarted), valid ? { host, pubkey: f.cloud.publicKey } : null);
      if (change === "off") assert.doesNotMatch(explainWake(restarted, "bob", from).if_cloud_delegated!.reason, /Check your phone/);
      if (relinked) {
        assert.equal(restarted.store.db.prepare("SELECT status FROM owner_approvals WHERE id=?").get(upload.request.id)?.status, "unsent");
        assert.notEqual(f.uploads[1]!.request.id, upload.request.id);
        f.n.respond = f.yes;
        t.mock.timers.tick(HEARTBEAT_MS);
        await setImmediate();
        assert.deepEqual(admittedNexusSender(restarted), { host, pubkey: f.cloud.publicKey });
        assert.equal(f.uploads.length, 2);
      }
    } finally { restarted.close(); }
  });
}

test("T1161: two pollers can spend the same phone answer only once", async t => {
  const f = await approvedWhileStopped(t), other = new MbxNode(f.node.home);
  try {
    await Promise.all([f.connect(), connectNexusSender(other, {}, f.deps)]);
    assert.equal(f.uploads.length, 1);
    assert.deepEqual(admittedNexusSender(other), { host, pubkey: f.cloud.publicKey });
    assert.equal(other.store.db.prepare("SELECT 1 FROM audit WHERE event='nexus.sender.admitted'").all().length, 1);
  } finally { other.close(); }
});

test("T1161: a second login during a yes leaves the new link free to ask once", async t => {
  const f = setup(t);
  f.n.respond = u => {
    writeNexusLink(f.node.home, ENROLMENT, API, new Date(Date.now() + 1000));
    return f.yes(u);
  };
  assert.equal((await f.connect()).ok, false);
  assert.equal(admittedNexusSender(f.node), null);
  f.n.respond = f.yes;
  assert.equal((await f.connect()).ok, true);
  assert.equal(f.uploads.length, 2);
});

test("T1161: off wins even while a valid phone answer is on its way", async t => {
  const f = setup(t);
  f.n.respond = u => { removeNexusSender(f.node); return f.yes(u); };
  assert.equal((await f.connect()).ok, false);
  assert.equal(admittedNexusSender(f.node), null);
  f.n.sender = f.named(generateKeyPair().publicKey);
  assert.equal((await f.connect()).ok, false);
  assert.equal(f.uploads.length, 1);
});

test("T1161: nexus mail status, ask and off update the relay and doctor wake without suggesting policy", async t => {
  const f = setup(t, "https://api.staging.cleocode.dev", { origin: "https://staging.cleocode.dev", rpId: "staging.cleocode.dev" });
  const { node } = f, core = new RelayCore(), server = await startRelayServer(core, 0, "127.0.0.1");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const relay = "http://127.0.0.1:" + (server.address() as AddressInfo).port, realFetch = fetch;
  useEnv(t, { MBX_HOME: node.home, MBX_RELAY_URL: relay, MBX_NO_UPDATE_CHECK: "1" });
  t.mock.method(globalThis, "fetch", (url: string | URL | Request, init?: RequestInit) =>
    String(url).startsWith(relay + "/") ? realFetch(url, init) : f.deps.fetch!(url, init));
  let output = "";
  t.mock.method(console, "log", (line: string) => { output = line; });
  const cli = async (...args: string[]) => {
    output = "";
    await main(args);
    assert.equal(Number(process.exitCode ?? 0), 0, output);
    assert.doesNotMatch(output, /agentmbx policy|only an owner policy/);
    return output;
  };
  const doctor = () => cli("doctor", "wake", "bob", "--from", from);
  const mail = (action: string) => cli("nexus", "mail", action, "--json").then(s => JSON.parse(s));
  const list = () => core.store.senderList(node.key.publicKey)?.senders;
  assert.match(await doctor(), /phone approval.*agentmbx nexus mail ask/);
  assert.equal((await mail("status")).enabled, false);
  assert.equal(f.calls.length, 0, "status and doctor are read-only");
  f.n.respond = u => ({ status: "denied", proof: f.p.answer({ id: u.request.id, hash: requestHash(u.request) },
    { decision: "deny", client: { origin: "https://staging.cleocode.dev" }, rpId: "staging.cleocode.dev" }) });
  assert.deepEqual(await f.connect(), { ok: false, reason: "denied by the owner" });
  assert.match(await doctor(), /declined.*agentmbx nexus mail ask/);
  f.n.respond = f.yes;
  assert.equal((await mail("ask")).enabled, true);
  assert.equal(f.uploads.length, 2);
  assert.deepEqual(list(), [f.cloud.publicKey]);
  assert.equal((await mail("status")).fingerprint, fingerprint(f.cloud.publicKey));
  const e = await f.mail({ kind: "request" });
  assert.equal(node.receive(e, host), "accepted");
  assert.match(await doctor(), /would wake.*Phone approval/);
  const other = formatWakeExplanation(explainWake(node, "bob", "bot@nexus-other"));
  assert.match(other, /would not wake.*only nexus-acme/);
  assert.doesNotMatch(other, /agentmbx policy/);
  assert.equal((await mail("off")).enabled, false);
  assert.deepEqual(list(), [], "no daemon pass needed");
  assert.match(node.receive(await f.mail(), host), /rejected:.*phone approval.*agentmbx nexus mail ask/);
  assert.equal(node.wakeDecision(node.message(e.id, "bob")!, "bob").allowed, false);
  assert.match(await doctor(), /would not wake.*mail and waking are off/);
});
