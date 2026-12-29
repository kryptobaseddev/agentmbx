// T849: exercise the public commands in fresh processes against two independent, disposable hosts.
import assert from "node:assert/strict";
import { execFile, fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fingerprint } from "../src/crypto.ts";
import { MbxNode } from "../src/node.ts";
import { relayDrainOutbox, relayEnrol, relayPull } from "../src/relay-client.ts";
import { RelayCore, startRelayServer } from "../src/relay.ts";

const run = promisify(execFile);
const bin = join(import.meta.dirname, "../bin/agentmbx.js");
type Endpoint = { addr: string; next: string; fp: string; dnsPort: number };

async function host(t: TestContext, name: string, restore?: string) {
  const home = mkdtempSync(join(tmpdir(), "mbx-pair-cli-"));
  const env = { HOME: home, MBX_HOME: join(home, "mail"), AGENTMBX_DEV: "1", MBX_NO_DESKTOP: "1", MBX_NO_UPDATE_CHECK: "1",
    MBX_IDENTITY_PASSPHRASE: "disposable pairing fixture only" };
  // Import into an empty home before the first process can initialize a different host key.
  if (restore) {
    try {
      const { stdout } = await run(process.execPath, [bin, "identity", "import", restore], { cwd: home, env, timeout: 20000 });
      assert.ok(stdout.startsWith(`restored ${name} into `));
    } catch (e) { rmSync(home, { recursive: true, force: true }); throw e; }
  }
  const child = fork(join(import.meta.dirname, "fixtures/pair-host.ts"), [name], { cwd: home, env, execArgv: [] });
  const exited = new Promise<void>(resolve => {
    child.once("exit", () => resolve());
    child.once("error", () => resolve());
  });
  let daemon: ChildProcess | undefined;
  async function stopFixture() {
    if (child.connected) child.disconnect();
    await exited;
  }
  t.after(async () => {
    if (daemon && daemon.exitCode === null && daemon.signalCode === null) {
      const stopped = once(daemon, "exit");
      daemon.kill();
      await stopped;
    }
    await stopFixture();
    rmSync(home, { recursive: true, force: true });
  });
  const endpoint = await new Promise<Endpoint>((resolve, reject) => {
    child.once("message", resolve);
    child.once("error", reject);
    child.once("exit", code => reject(new Error(`${name} exited during startup (${code})`)));
  });
  async function command(args: string[], dnsPort?: number) {
    if (args[0] === "discover") assert.ok(dnsPort, "discovery requires a private UDP target");
    const preload = dnsPort ? ["--import", new URL("./fixtures/pair-discovery.ts", import.meta.url).href] : [];
    const { stdout, stderr } = await run(process.execPath, [...preload, bin, ...args], {
      cwd: home, timeout: 20000, env: { ...env, MBX_ADVERTISE: endpoint.addr, TEST_DNS_PORT: String(dnsPort) },
    }).catch(e => { throw new Error(`${args[0]} failed: ${e.stderr || e.code}`); });
    assert.doesNotMatch(stderr, /no AgentMBX daemon answered/);
    return stdout.trim();
  }
  // Reuse the private host's home and loopback address, replacing the pairing
  // fixture with the actual daemon and its normal retry and receipt ticks.
  async function startDaemon(crashAfterReceive?: "exit-first" | "kill-second") {
    await stopFixture();
    assert.match(endpoint.addr, /^127\.0\.0\.1:\d+$/);
    const d = fork(bin, ["daemon"], {
      cwd: home, silent: true,
      env: { ...env, MBX_ADVERTISE: endpoint.addr, MBX_NO_MDNS: "1", TEST_PAIR_CRASH: crashAfterReceive },
      execArgv: crashAfterReceive ? ["--import", new URL("./fixtures/pair-crash.ts", import.meta.url).href] : [],
    });
    daemon = d;
    let log = "";
    d.stdout!.on("data", chunk => { log += chunk; });
    d.stderr!.resume();
    await t.waitFor(() => assert.ok(log.includes(`listening on ${endpoint.addr}`)), { timeout: 15000 });
    return d;
  }
  return { ...endpoint, stopFixture, startDaemon, mail: env.MBX_HOME, cli: (...args: string[]) => command(args), discover: (remote: Endpoint) => command(["discover"], remote.dnsPort) };
}

async function pairedHosts(t: TestContext) {
  const old = await host(t, "alpha"), peer = await host(t, "beta");
  const token = (await old.cli("pair")).split("\n").find(l => l.trim().startsWith(`agentmbx join ${old.addr} `))?.trim().split(" ").at(-1);
  assert.ok(token);
  await peer.cli("join", old.addr, token);
  return { old, peer };
}

test("T855: host rotate announces the new keys to the paired host and mail still verifies", async t => {
  const { old, peer } = await pairedHosts(t);
  const before = new MbxNode(old.mail);
  const previous = before.key.publicKey, enc = before.encKey.publicKey;
  before.close();
  assert.equal(await peer.cli("peers"), `alpha\tapproved\t${old.addr}\tkey ${old.fp}\towner -`);

  const report = await old.cli("host", "rotate");
  // Check what fresh processes see before a daemon can repair a missed announcement.
  const rotated = new MbxNode(old.mail), recipient = new MbxNode(peer.mail);
  try {
    const next = fingerprint(rotated.key.publicKey);
    assert.notEqual(next, old.fp);
    assert.notEqual(rotated.encKey.publicKey, enc);
    assert.ok(report.includes(`host key rotated: ${old.fp} -> ${next}`));
    assert.match(report, /^  beta: accepted$/m);
    const pin = recipient.approvedPeer("alpha");
    assert.ok(pin);
    assert.equal(pin.pubkey, rotated.key.publicKey);
    assert.equal(pin.enc_pub, rotated.encKey.publicKey);
    assert.deepEqual(JSON.parse(pin.prev_keys!), [previous]);
  } finally { recipient.close(); rotated.close(); }
  await verifyDelivery(t, old, peer);
});

test("T856: an existing peer accepts a replacement host restored by CLI without re-pairing", async t => {
  const { old, peer } = await pairedHosts(t);
  const bundle = join(old.mail, "transfer.json");
  await old.cli("identity", "export", bundle);
  await old.stopFixture();

  const replacement = await host(t, "alpha", bundle);
  assert.notEqual(replacement.mail, old.mail);
  assert.equal(replacement.fp, old.fp);
  assert.equal(await replacement.cli("peers"), `beta\tapproved\t${peer.addr}\tkey ${peer.fp}\towner -`);
  // A port can be reused after shutdown. Authenticate a different endpoint with the original pin.
  const moved = replacement.addr === old.addr ? replacement.next : replacement.addr;
  assert.match(await peer.cli("peers", "addr", "alpha", moved), /key verified/);
  assert.equal(await peer.cli("peers"), `alpha\tapproved\t${moved}\tkey ${old.fp}\towner -`);
  if (moved !== replacement.addr) await peer.cli("peers", "addr", "alpha", replacement.addr);
  await verifyDelivery(t, replacement, peer);
});

type Host = Awaited<ReturnType<typeof host>>;
async function verifyDelivery(t: TestContext, sender: Host, peer: Host) {
  await peer.startDaemon();
  await sender.startDaemon();
  const reader = new MbxNode(peer.mail);
  try {
    reader.registerAgent("worker");
    const { id, receipt_token } = JSON.parse(await sender.cli("send", "--as", "lead", "--to", "worker@beta",
      "--kind", "status", "--subject", "restored", "-m", "continue the review", "--json"));
    assert.ok(id && receipt_token);
    await t.waitFor(() => assert.ok(reader.message(id)), { timeout: 15000 });
    const rows = reader.inbox("worker").filter(row => row.id === id);
    assert.deepEqual(rows.map(r => [r.from_addr, r.body, r.trust]), [["lead@alpha", "continue the review", "verified"]]);
    reader.ack(id, "worker", null, "review resumed");
    const receipt = JSON.parse(await sender.cli("receipts", id, "--token", receipt_token, "--wait", "acked", "--wait-ms", "15000", "--json"));
    assert.equal(receipt.id, id);
    const [r] = receipt.recipients;
    assert.deepEqual([r.address, r.state, r.attestation?.verified, r.attestation?.signer], ["worker@beta", "acked", true, "host:beta"]);
  } finally { reader.close(); }
}

test("T956: a CLI replacement reads encrypted return mail addressed to the original relay identity", async t => {
  const { old, peer } = await pairedHosts(t);
  const core = new RelayCore();
  const server = await startRelayServer(core, 0, "127.0.0.1");
  t.after(() => new Promise<void>(resolve => server.close(() => { core.store.close(); resolve(); })));
  const relay = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const original = new MbxNode(old.mail);
  const recipient = original.key.publicKey;
  try {
    assert.ok(await relayEnrol(original, relay));
    assert.equal(core.getEncAdByKey(recipient)?.enc_pub, original.encKey.publicKey);
  } finally { original.close(); }

  const bundle = join(old.mail, "transfer.json");
  await old.cli("identity", "export", bundle);
  await old.stopFixture();
  const replacement = await host(t, "alpha", bundle);
  await replacement.stopFixture();
  await peer.stopFixture();

  // Seal before the replacement's first relay contact. A freshly generated key
  // must never mask a lost enc.key by advertising itself to the sender first.
  const sender = new MbxNode(peer.mail);
  const body = "resume the held review";
  try {
    const { envelope } = sender.send({ from: "worker", to: ["lead@alpha"], kind: "status", subject: "return", body });
    assert.deepEqual(await relayDrainOutbox(sender, relay), { pushed: 1, failed: 0 });
    const [queued] = core.inspect(recipient);
    assert.equal(queued.envelope.id, envelope.id);
    assert.ok(queued.envelope.enc);
    assert.notEqual(queued.envelope.body, body);

    const reader = new MbxNode(replacement.mail);
    try {
      assert.equal(await relayPull(reader, relay), 1);
      assert.equal(await relayPull(reader, relay), 0);
      assert.equal(core.inspect(recipient).length, 0);
      assert.deepEqual(reader.inbox("lead").map(r => [r.id, r.from_addr, r.body, r.trust]),
        [[envelope.id, "worker@beta", body, "verified"]]);
    } finally { reader.close(); }
  } finally { sender.close(); }
});

test("T850: a direct CLI send survives a receiver crash before the response and settles once", async t => {
  const a = await host(t, "alpha"), b = await host(t, "beta");
  await a.startDaemon();
  const receiver = await b.startDaemon("exit-first");
  const token = (await a.cli("pair")).split("\n").find(l => l.trim().startsWith(`agentmbx join ${a.addr} `))?.trim().split(" ").at(-1);
  assert.ok(token);
  assert.match(await b.cli("join", a.addr, token), /paired with alpha/);
  const registration = new MbxNode(b.mail);
  try { registration.registerAgent("worker"); } finally { registration.close(); }
  const body = "resume the outstanding review";
  const { id, receipt_token } = JSON.parse(await a.cli("send", "--as", "lead", "--to", "worker@beta",
    "--kind", "status", "--subject", "checkpoint", "-m", body, "--json"));
  assert.ok(id && receipt_token);
  await t.waitFor(() => assert.notEqual(receiver.exitCode, null), { timeout: 20000 });
  assert.equal(receiver.exitCode, 86, "receiver exited after committing and before responding");

  // No process had the receiving store open across the crash. Verify the first
  // delivery before retrying, then check the duplicate did not cause rejection.
  const sender = new MbxNode(a.mail), reader = new MbxNode(b.mail);
  try {
    const copies = () => reader.inbox("worker", { all: true }).filter(row => row.id === id);
    assert.deepEqual(copies().map(row => [row.from_addr, row.body, row.trust]), [["lead@alpha", body, "verified"]]);
    const pending = () => sender.store.db.prepare("SELECT attempts FROM outbox WHERE msg_id=? AND host='beta'").get(id);
    await t.waitFor(() => assert.ok(Number(pending()?.attempts) > 0), { timeout: 10000 });
    await b.startDaemon();
    await t.waitFor(() => assert.equal(pending(), undefined), { timeout: 30000 });
    reader.ack(id, "worker", null, "review resumed");
    const receipt = JSON.parse(await a.cli("receipts", id, "--token", receipt_token, "--wait", "acked", "--wait-ms", "15000", "--json"));
    assert.equal(receipt.id, id);
    assert.equal(receipt.recipients.length, 1);
    const [r] = receipt.recipients;
    assert.deepEqual([r.address, r.state, r.did, r.attestation?.verified], ["worker@beta", "acked", "review resumed", true]);
    assert.equal(r.attestation.signer, "host:beta");
    assert.deepEqual(sender.inbox("lead", { all: true }).filter(row => row.kind === "alert"), []);
    await t.waitFor(() => assert.equal(reader.store.db.prepare("SELECT 1 FROM receipt_outbox WHERE msg_id=?").get(id), undefined), { timeout: 10000 });
    assert.deepEqual(copies().map(row => row.state), ["acked"]);
  } finally { sender.close(); reader.close(); }
});

// Direct paired HTTP, with the normal sender retry and signed receipt ticks. No relay or provider.
for (const crash of [false, true]) test(`T1169: five offline messages settle once after ${crash ? "SIGKILL at commit two" : "receiver startup"}`, async t => {
  const { old: a, peer: b } = await pairedHosts(t);
  await b.stopFixture();
  const registration = new MbxNode(b.mail);
  try { registration.registerAgent("worker"); } finally { registration.close(); }
  await a.startDaemon();
  const sender = new MbxNode(a.mail);
  try {
    const sent: { id: string; token: string; body: string }[] = [];
    for (let i = 0; i < 5; i++) {
      const body = `queued review ${i}`;
      const { id, receipt_token } = JSON.parse(await a.cli("send", "--as", "lead", "--to", "worker@beta",
        "--kind", "status", "--subject", body, "-m", body, "--json"));
      assert.ok(id && receipt_token);
      sent.push({ id, token: receipt_token, body });
    }
    const ids = sent.map(m => m.id).sort();
    assert.equal(new Set(ids).size, 5);
    const pending = () => sender.store.db.prepare("SELECT msg_id, attempts FROM outbox WHERE host='beta' ORDER BY msg_id").all();
    await t.waitFor(() => {
      const rows = pending();
      assert.deepEqual(rows.map(r => r.msg_id), ids);
      assert.ok(rows.every(r => Number(r.attempts) > 0));
    }, { timeout: 20000 });

    const receiver = await b.startDaemon(crash ? "kill-second" : undefined);
    if (crash) {
      await t.waitFor(() => assert.equal(receiver.signalCode, "SIGKILL"), { timeout: 30000 });
      // Reopen only after the crash. A live reader must not keep the receiver's store open.
      const disk = new MbxNode(b.mail);
      try { assert.equal(disk.inbox("worker", { all: true }).length, 2); } finally { disk.close(); }
      await b.startDaemon();
    }
    await t.waitFor(() => assert.equal(pending().length, 0), { timeout: 60000 });
    const reader = new MbxNode(b.mail);
    try {
      const inbox = () => reader.inbox("worker", { all: true });
      const rows = inbox();
      assert.deepEqual(rows.map(r => r.id).sort(), ids);
      for (const { id, body } of sent) {
        const row = rows.find(r => r.id === id)!;
        assert.deepEqual([row.from_addr, row.body, row.trust], ["lead@alpha", body, "verified"]);
        reader.ack(id, "worker", null, body);
      }
      for (const { id, body, token } of sent) {
        const receipt = JSON.parse(await a.cli("receipts", id, "--token", token, "--wait", "acked", "--wait-ms", "15000", "--json"));
        assert.equal(receipt.id, id);
        assert.equal(receipt.recipients.length, 1);
        const [r] = receipt.recipients;
        assert.deepEqual([r.address, r.state, r.did, r.attestation?.verified, r.attestation?.signer],
          ["worker@beta", "acked", body, true, "host:beta"]);
      }
      await t.waitFor(() => assert.equal(reader.store.db.prepare("SELECT 1 FROM receipt_outbox LIMIT 1").get(), undefined), { timeout: 10000 });
      const final = inbox();
      assert.deepEqual(final.map(r => r.id).sort(), ids);
      assert.ok(final.every(r => r.state === "acked"));
      assert.deepEqual(sender.inbox("lead", { all: true }).filter(r => r.kind === "alert"), []);
    } finally { reader.close(); }
  } finally { sender.close(); }
});

test("T849: CLI token join, discovery, address change, removal and manual approval on both hosts", async t => {
  const a = await host(t, "alpha"), b = await host(t, "beta");
  const joinLine = (await a.cli("pair")).split("\n").find(l => l.trim().startsWith(`agentmbx join ${a.addr} `));
  const token = joinLine?.trim().split(" ").at(-1);
  assert.ok(token, "pair must print a join command for the advertised address");
  assert.match(await b.cli("join", a.addr, token), /paired with alpha/);
  const approved = async () => {
    assert.equal(await a.cli("peers"), `beta\tapproved\t${b.addr}\tkey ${b.fp}\towner -`);
    assert.equal(await b.cli("peers"), `alpha\tapproved\t${a.addr}\tkey ${a.fp}\towner -`);
  };
  await approved();
  assert.equal(await b.discover(a), `alpha\t${a.addr}\tkey ${a.fp}\tpaired`);
  assert.match(await b.cli("peers", "addr", "alpha", a.next), /key verified/);
  assert.equal(await b.cli("peers"), `alpha\tapproved\t${a.next}\tkey ${a.fp}\towner -`);
  assert.match(await b.cli("peers", "remove", "alpha"), /it removed this host too/);
  assert.equal(await a.cli("peers"), "");
  assert.equal(await b.cli("peers"), "");

  const code = /CODE: (\d{6})\b/.exec(await b.cli("pair", "--compare", a.addr))?.[1];
  assert.ok(code);
  assert.equal(await a.cli("peers"), `beta\tpending\t${b.addr}\tkey ${b.fp}\towner -\tcode ${code}`);
  assert.match(await a.cli("pair", "approve", "beta", code), /paired with beta/);
  assert.equal(await b.cli("peers"), `alpha\tpending\t${a.addr}\tkey ${a.fp}\towner -\tcode ${code}`);
  assert.match(await b.cli("pair", "approve", "alpha", code), /paired with alpha/);
  await approved();
});
