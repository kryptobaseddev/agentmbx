// T866: mail from a paired host wakes an idle Codex session on the receiving host, over the real LAN hop and over a
// loopback relay. Both hosts are real daemon processes with their own stores and ports, paired by token like real hosts.
// The receiving host's own daemon dispatches the wake through the Codex queue adapter (MBX_CODEX_BIN, a recording stub).
// The receiving daemon and session then restart, and the new session reads and acks through its MCP tools; the read and
// ack must be recorded on the receiving host and reach the sender's receipts. A wake alone never passes.
import assert from "node:assert/strict";
import { execFile, fork, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { promisify } from "node:util";
import { fingerprint } from "../src/crypto.ts";
import { MbxNode } from "../src/node.ts";
import type { MessageReceipts } from "../src/receipt-query.ts";
import type { SentPage } from "../src/receipts.ts";
import { createOwnerKey } from "../src/owner.ts";
import { RelayCore, startRelayServer } from "../src/relay.ts";
import { writeCodexQueueStub } from "./helpers/codex-queue.ts";

const run = promisify(execFile);
const daemons = new WeakSet<ChildProcess>();
const bin = join(import.meta.dirname, "../bin/agentmbx.js");
const THREAD = "86686686-6866-4866-8866-866866866866";

/** Stop one child this test started (never anything else) and wait for it to exit. Fixtures stop on disconnect, daemons on SIGTERM. */
async function stop(child: ChildProcess | undefined) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, "exit");
  if (child.connected && !daemons.has(child)) child.disconnect(); else child.kill();
  const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
  await exited; clearTimeout(timer);
}

const freePort = () => new Promise<number>((resolve, reject) => {
  const s = createServer().once("error", reject).listen(0, "127.0.0.1", () => { const { port } = s.address() as AddressInfo; s.close(() => resolve(port)); });
});

async function host(t: TestContext, name: string, prepare: (mail: string) => void) {
  const home = mkdtempSync(join(tmpdir(), `mbx-xwake-${name}-`)), mail = join(home, "mail");
  mkdirSync(mail, { mode: 0o700 });
  prepare(mail);
  const codex = join(home, "codex"), wakes = join(home, "wakes");
  writeCodexQueueStub(codex);
  const env = { HOME: home, MBX_HOME: mail, AGENTMBX_DEV: "1", MBX_NO_DESKTOP: "1", MBX_NO_UPDATE_CHECK: "1", MBX_NO_MDNS: "1",
    MBX_IDENTITY_PASSPHRASE: "disposable cross-device fixture only", MBX_CODEX_BIN: codex, MBX_TEST_WAKE_LOG: wakes };
  const children = new Set<ChildProcess>();
  t.after(async () => { for (const c of children) await stop(c); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const fixture = fork(join(import.meta.dirname, "fixtures/pair-host.ts"), [name], { cwd: home, env, execArgv: [] });
  children.add(fixture);
  const endpoint = await new Promise<{ addr: string; fp: string }>((resolve, reject) => {
    fixture.once("message", resolve);
    fixture.once("exit", code => reject(new Error(`${name} exited during startup (${code})`)));
  });
  const cli = async (...args: string[]) => (await run(process.execPath, [bin, ...args], {
    cwd: home, timeout: 20000, env: { ...env, MBX_ADVERTISE: endpoint.addr },
  }).catch(e => { throw new Error(`${args[0]} failed: ${e.stderr || e.code}`); })).stdout.trim();
  let daemon: ChildProcess | undefined;
  /** The real daemon on this host's store. `port` moves its listener away from the address its peer pinned. */
  async function startDaemon(port?: number) {
    await stop(fixture);
    if (port) {
      const cfg = join(mail, "config.json");
      writeFileSync(cfg, JSON.stringify({ ...JSON.parse(readFileSync(cfg, "utf8")), port }));
    }
    const listen = port ? `127.0.0.1:${port}` : endpoint.addr;
    const d = daemon = fork(bin, ["daemon"], { cwd: home, silent: true, env: { ...env, MBX_ADVERTISE: endpoint.addr } });
    children.add(d); daemons.add(d);
    let log = "";
    d.stdout!.on("data", chunk => { log += chunk; });
    d.stderr!.resume();
    await t.waitFor(() => assert.ok(log.includes(`listening on ${listen}`)), { timeout: 15000 });
  }
  const restartDaemon = async () => { await stop(daemon); const port = Number(JSON.parse(readFileSync(join(mail, "config.json"), "utf8")).port); await startDaemon(port); };
  let session: ChildProcess | undefined, seq = 0;
  /** A separate MCP client and server, bound by the provider's per-call conversation metadata. */
  async function startSession(provider: "codex" | "opencode" = "codex", id = THREAD) {
    const s = session = fork(join(import.meta.dirname, "fixtures/paired-session.ts"), [provider, id], { cwd: home, env, execArgv: [] });
    children.add(s);
    await new Promise((resolve, reject) => { s.once("message", resolve); s.once("exit", code => reject(new Error(`session exited (${code})`))); });
  }
  const tool = (name: string, args: Record<string, unknown> = {}) => new Promise<{ isError?: boolean; content: { text: string }[]; structuredContent?: Record<string, unknown> }>((resolve, reject) => {
    const n = ++seq, s = session!;
    const on = (m: { seq: number; result?: never; error?: string }) => { if (m.seq !== n) return; s.off("message", on); if (m.error) reject(new Error(m.error)); else resolve(m.result!); };
    s.on("message", on); s.send({ seq: n, name, args });
  });
  const wakeLog = () => existsSync(wakes) ? readFileSync(wakes, "utf8") : "";
  return { ...endpoint, mail, cli, startDaemon, restartDaemon, startSession, stopSession: () => stop(session), tool, wakeLog };
}

/** Two hosts of one owner, paired by token. Beta holds the owner key; alpha pins its public half, as a second device does. */
async function pairedHosts(t: TestContext) {
  let ownerPub = "";
  const beta = await host(t, "beta", mail => { ownerPub = createOwnerKey(mail, "disposable owner passphrase"); });
  const alpha = await host(t, "alpha", mail => writeFileSync(join(mail, "owner.json"), JSON.stringify({ backend: "keychain", public_key: ownerPub }), { mode: 0o600 }));
  const token = (await alpha.cli("pair")).split("\n").find(l => l.trim().startsWith(`agentmbx join ${alpha.addr} `))?.trim().split(" ").at(-1);
  assert.ok(token);
  assert.match(await beta.cli("join", alpha.addr, token), /paired with alpha/);
  assert.equal(await alpha.cli("peers"), `beta\tapproved\t${beta.addr}\tkey ${beta.fp}\towner ${fingerprint(ownerPub)}`);
  return { alpha, beta };
}

const open = <T>(mail: string, f: (n: MbxNode) => T): T => { const n = new MbxNode(mail); try { return f(n); } finally { n.close(); } };
const delivery = (mail: string, id: string) => open(mail, n => n.store.db.prepare("SELECT state, updated_at FROM deliveries WHERE msg_id=? AND agent='worker'").get(id) as { state: string; updated_at: string } | undefined);

async function wakeReadAck(t: TestContext, path: "lan" | "relay") {
  const { alpha, beta } = await pairedHosts(t);
  let core: RelayCore | undefined;
  if (path === "relay") {
    core = new RelayCore();
    const server = await startRelayServer(core, 0, "127.0.0.1");
    t.after(() => new Promise<void>(resolve => server.close(() => { core!.store.close(); resolve(); })));
    const relay = `http://127.0.0.1:${(server.address() as AddressInfo).port}`, key = fingerprint(core.key.publicKey);
    for (const h of [alpha, beta]) assert.match(await h.cli("relay", "set", relay, "--key", key), /pinned/);
  }
  await alpha.startDaemon();
  // Over the relay, beta listens away from the address alpha pinned, so the LAN hop to beta fails and the relay carries it.
  await beta.startDaemon(path === "relay" ? await freePort() : undefined);
  await beta.startSession();
  const me = await beta.tool("mbx_identity", { action: "register", name: "worker", role: "worker" });
  assert.notEqual(me.isError, true, me.content?.[0]?.text);
  assert.equal(beta.wakeLog(), "", "an idle session, not woken yet");

  const body = `cross-device ${path} request`;
  const { id, receipt_token } = JSON.parse(await alpha.cli("send", "--as", "lead", "--to", "worker@beta", "--kind", "request",
    "--subject", `wake over ${path}`, "-m", body, "--json"));
  assert.ok(id && receipt_token);
  const receipt = async (...wait: string[]) => JSON.parse(await alpha.cli("receipts", id, "--token", receipt_token, ...wait, "--json")).recipients[0];

  const arrived = await t.waitFor(() => { const m = open(beta.mail, n => n.message(id)); assert.ok(m, `the mail reached beta over the ${path}`); return m; },
    { timeout: path === "relay" ? 40000 : 15000, interval: 250 });
  // Beta's own daemon wakes the idle session through the Codex adapter.
  await t.waitFor(() => assert.equal(beta.wakeLog(), `${THREAD}\n`, "beta's daemon woke the session"), { timeout: 15000, interval: 200 });
  assert.deepEqual([arrived?.from_addr, arrived?.origin, arrived?.trust], ["lead@alpha", "alpha", "verified"]);
  const sent = open(alpha.mail, n => n.store.db.prepare("SELECT state FROM relay_sent WHERE msg_id=?").get(id) as { state: string } | undefined);
  if (path === "relay") assert.ok(sent, "the relay carried it"); else assert.equal(sent, undefined, "the LAN hop carried it, not a relay");
  // The adapter writes its wake log before the daemon records the wake (src/wake.ts finish), so wait for the record.
  await t.waitFor(() => assert.equal(delivery(beta.mail, id)?.state, "notified"), { timeout: 15000, interval: 200 });
  const woken = await receipt("--wait", "delivered", "--wait-ms", "15000");
  assert.notEqual(woken.state, "read"); assert.notEqual(woken.state, "acked");

  // Restart the receiving daemon and the session (same Codex thread, new processes); the new session reads and acks.
  await beta.stopSession();
  await beta.restartDaemon();
  await beta.startSession();
  const claimed = await beta.tool("mbx_identity", { action: "claim", name: "worker" });
  assert.notEqual(claimed.isError, true, claimed.content?.[0]?.text);
  assert.equal(delivery(beta.mail, id)?.state, "notified", "a wake alone is not a read");
  const read = await beta.tool("mbx_read", { ids: [id] });
  assert.notEqual(read.isError, true, read.content?.[0]?.text);
  assert.match(JSON.stringify(read.content), new RegExp(body));
  const readRow = delivery(beta.mail, id);
  assert.equal(readRow?.state, "read", "the read is recorded on beta");
  assert.equal((await receipt("--wait", "read", "--wait-ms", "20000")).state, "read");
  const did = `handled the ${path} request`;
  const ack = await beta.tool("mbx_ack", { ids: [id], did });
  assert.notEqual(ack.isError, true, ack.content?.[0]?.text);
  assert.equal(delivery(beta.mail, id)?.state, "acked");
  const final = await receipt("--wait", "acked", "--wait-ms", "20000");
  assert.deepEqual([final.address, final.state, final.did, final.attestation?.verified, final.attestation?.signer], ["worker@beta", "acked", did, true, "host:beta"]);
  assert.equal(beta.wakeLog(), `${THREAD}\n`, "one wake");
}

test("T851: OpenCode wakes a paired Codex worker and a fresh Codex sender recovers the signed ack", async t => {
  const { alpha, beta } = await pairedHosts(t);
  await alpha.startDaemon();
  await beta.startDaemon();
  const bind = async (h: typeof alpha, cli: "opencode" | "codex", sid: string, name: string, action: "register" | "claim") => {
    await h.startSession(cli, sid);
    const result = await h.tool("mbx_identity", { action, name, role: name });
    assert.notEqual(result.isError, true, result.content[0]?.text);
    const who = (await h.tool("mbx_whoami")).structuredContent;
    assert.deepEqual([who?.cli, who?.harness_session, who?.agent], [cli, sid, name]);
  };
  await bind(alpha, "opencode", "ses_lead851", "lead", "register");
  await bind(beta, "codex", THREAD, "worker", "register");
  assert.equal(beta.wakeLog(), "");
  const sent = await alpha.tool("mbx_send", { to: ["worker@beta"], kind: "request", subject: "Review", body: "Check the handoff" });
  assert.notEqual(sent.isError, true, sent.content[0]?.text);
  const id = sent.structuredContent?.id;
  assert.ok(typeof id === "string" && id);
  await t.waitFor(() => assert.equal(beta.wakeLog(), `${THREAD}\n`), { timeout: 15000, interval: 200 });
  await t.waitFor(() => assert.equal(delivery(beta.mail, id)?.state, "notified"), { timeout: 15000, interval: 200 });
  await alpha.stopSession();
  const read = await beta.tool("mbx_read", { ids: [id] });
  assert.notEqual(read.isError, true, read.content[0]?.text);
  assert.match(JSON.stringify(read.content), /Check the handoff/);
  const did = "Checked the handoff";
  const ack = await beta.tool("mbx_ack", { ids: [id], did });
  assert.notEqual(ack.isError, true, ack.content[0]?.text);

  // No prior message ID, receipt token or OpenCode session is supplied to the new client.
  await alpha.restartDaemon();
  await bind(alpha, "codex", "85185185-1851-4851-8851-851851851851", "lead", "claim");
  const page = await alpha.tool("mbx_sent");
  assert.notEqual(page.isError, true, page.content[0]?.text);
  const messages = (page.structuredContent as unknown as SentPage).messages;
  assert.deepEqual(messages.map(m => m.id), [id]);
  await t.waitFor(async () => {
    const result = await alpha.tool("mbx_receipts", { id: messages[0].id });
    assert.notEqual(result.isError, true, result.content[0]?.text);
    const [receipt] = (result.structuredContent as unknown as MessageReceipts).recipients;
    assert.deepEqual([receipt.address, receipt.state, receipt.did, receipt.attestation?.verified, receipt.attestation?.signer],
      ["worker@beta", "acked", did, true, "host:beta"]);
  }, { timeout: 20000, interval: 250 });
  assert.equal(beta.wakeLog(), `${THREAD}\n`, "one wake across sender restart");
});

test("T866: mail over the real LAN hop wakes an idle Codex session; after restarts it is read and acked, and the sender sees both", t => wakeReadAck(t, "lan"));
test("T866: mail over a loopback relay wakes an idle Codex session; after restarts it is read and acked, and the sender sees both", t => wakeReadAck(t, "relay"));
