// TBD-RCPT: a sender queries one message's receipts (delivered, read, acked) from the CLI or MCP, each recipient row signed
// by the recipient's host; a lease-free sender gets a per-message receipt token instead of a lease.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { canonical, verifyData } from "../src/crypto.ts";
import { flushOutbox, flushReceipts, startServer } from "../src/http.ts";
import { issueReceiptToken, messageReceipts, revokeReceiptToken, waitForReceipts, type MessageReceipts } from "../src/receipt-query.ts";
import { returnNeverClaimed } from "../src/stranded.ts";

process.env.MBX_NO_DESKTOP = "1";
const CLI = resolve("bin/agentmbx.js");

function fixture(t: { after: (fn: () => void) => void }) {
  const home = mkdtempSync(join(tmpdir(), "mbx-rcptq-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  { const n0 = new MbxNode(home, { host: "alpha" }); n0.registerAgent("drum", { cli: "cli" }); n0.registerAgent("bass", { cli: "cli" }); n0.close(); }
  const env = { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_NO_DESKTOP: "1" };
  const cli = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", env, input: "" });
  return { home, cli };
}
const sendFree = (cli: (...a: string[]) => ReturnType<typeof spawnSync>, to = "drum") => {
  const r = cli("send", "--as", "orca-worker", "--to", to, "--subject", "worker report", "-m", "done", "--json");
  assert.equal(r.status, 0, String(r.stderr));
  return JSON.parse(String(r.stdout)) as { id: string; receipt_token?: string };
};

test("TBD-RCPT AC1 a lease-free send returns a receipt token; receipts --token shows delivered, read and acked with a verified host signature", (t) => {
  const { home, cli } = fixture(t);
  const sent = sendFree(cli, "drum,bass");
  assert.match(sent.receipt_token ?? "", /^rt_[A-Za-z0-9_-]{32}$/);
  const look = () => { const r = cli("receipts", sent.id, "--token", sent.receipt_token!, "--json"); assert.equal(r.status, 0, r.stderr); return JSON.parse(r.stdout) as MessageReceipts; };
  let x = look();
  assert.deepEqual(x.recipients.map((r) => [r.address, r.state]), [["bass@alpha", "delivered"], ["drum@alpha", "delivered"]]);
  assert.deepEqual(x.summary, { total: 2, delivered: 2, read: 0, acked: 0 });
  const n = new MbxNode(home);
  t.after(() => n.close());
  n.setDelivery(sent.id, "drum", "read");
  n.ack(sent.id, "bass", "on it", "fixed and pushed 1a2b3c");
  x = look();
  assert.deepEqual(x.recipients.map((r) => [r.address, r.state, r.did]), [["bass@alpha", "acked", "fixed and pushed 1a2b3c"], ["drum@alpha", "read", null]]);
  assert.deepEqual(x.summary, { total: 2, delivered: 2, read: 2, acked: 1 });
  for (const r of x.recipients) {
    const a = r.attestation!;
    assert.equal(a.signer, "host:alpha");
    assert.equal(a.record.state, r.state);
    assert.ok(verifyData(n.key.publicKey, canonical(a.record), a.sig), "signed by this host's key");
  }
  const text = cli("receipts", sent.id, "--token", sent.receipt_token!);
  assert.match(text.stdout, /2\/2 delivered, 2 read, 1 acked/);
  assert.match(text.stdout, /bass@alpha: acked .*did: fixed and pushed 1a2b3c.*\[signed by host:alpha, self-attested by this host\]/);
  // only the hash is stored
  const kv = n.store.get("receipt-token:" + sent.id)!;
  assert.match(kv, /^[0-9a-f]{64}$/);
  assert.ok(!JSON.stringify(n.store.db.prepare("SELECT * FROM kv").all()).includes(sent.receipt_token!));
});

test("TBD-RCPT AC2 a wrong, foreign or malformed token and an unleased --as get NOT_FOUND (exit 3) and leak nothing", (t) => {
  const { cli } = fixture(t);
  const a = sendFree(cli), b = sendFree(cli);
  for (const [id, token] of [[a.id, b.receipt_token!], [a.id, "rt_" + "x".repeat(32)], [a.id, "nope"], ["01ZZZZZZZZZZZZZZZZZZZZZZZZ", a.receipt_token!]]) {
    const r = cli("receipts", id, "--token", token, "--json");
    assert.equal(r.status, 3, r.stderr);
    assert.equal(r.stdout, "");
    assert.doesNotMatch(r.stderr, /drum/);
  }
  const unleased = cli("receipts", a.id, "--as", "orca-worker", "--json");
  assert.notEqual(unleased.status, 0);
  assert.equal(unleased.stdout, "");
  assert.equal(cli("receipts", a.id, "--token", a.receipt_token!, "--as", "x").status, 2);
});

test("TBD-RCPT AC3 --wait acked exits 7 on timeout and 0 once every recipient acked", (t) => {
  const { home, cli } = fixture(t);
  const s = sendFree(cli);
  const timeout = cli("receipts", s.id, "--token", s.receipt_token!, "--wait", "acked", "--wait-ms", "300", "--json");
  assert.equal(timeout.status, 7, timeout.stderr);
  assert.deepEqual((JSON.parse(timeout.stdout) as { wait: unknown }).wait, { state: "acked", reached: false });
  const delivered = cli("receipts", s.id, "--token", s.receipt_token!, "--wait", "delivered", "--json");
  assert.equal(delivered.status, 0, delivered.stderr);
  const n = new MbxNode(home);
  n.ack(s.id, "drum");
  n.close();
  const done = cli("receipts", s.id, "--token", s.receipt_token!, "--wait", "acked", "--wait-ms", "2000", "--json");
  assert.equal(done.status, 0, done.stderr);
  assert.deepEqual((JSON.parse(done.stdout) as { wait: unknown }).wait, { state: "acked", reached: true });
  assert.equal(cli("receipts", s.id, "--token", s.receipt_token!, "--wait", "seen").status, 2);
});

test("T881 receipts --wait acked accepts free text that starts like a return", (t) => {
  const { home, cli } = fixture(t);
  const n = new MbxNode(home);
  t.after(() => n.close());
  for (const note of ["returned the signed form to legal", "stranded jobs moved", "phantom invoice removed"]) {
    const { id } = n.send({ from: "orca-worker", to: ["drum"], kind: "request", subject: "check", body: "b" }).envelope;
    n.markRead([{ id }], "drum");
    n.ack(id, "drum", note);
    const wait = cli("receipts", id, "--token", issueReceiptToken(n, id), "--wait", "acked", "--wait-ms", "0", "--json");
    assert.equal(wait.status, 0, wait.stdout || wait.stderr);
    const view = JSON.parse(wait.stdout);
    assert.equal(view.wait.reached, true);
    assert.equal(view.recipients[0].truth, "acked");
    assert.deepEqual(view.summary, { total: 1, delivered: 1, read: 1, acked: 1 });
  }
});

test("T881 receipts --wait ignores metadata inspection and administrative returns", (t) => {
  const { home, cli } = fixture(t);
  const mixed = sendFree(cli, "drum,bass");
  const n = new MbxNode(home);
  t.after(() => n.close());
  const lost = n.store.tx(() => {
    const { id } = n.send({ from: "orca-worker", to: ["ghost-box@alpha"], subject: "lost", body: "b" }).envelope;
    return { id, receipt_token: issueReceiptToken(n, id) };
  });
  n.markRead([mixed], "drum", { mode: "metadata" });
  n.ack(mixed.id, "bass");
  n.store.set("stranded-return-since", new Date(0).toISOString());
  assert.deepEqual(returnNeverClaimed(n, Date.now() + 15 * 86_400_000, 14).map(r => r.id), [lost.id]);
  for (const [s, truth, count] of [[mixed, "inspected", 1], [lost, "returned", 0]] as const) {
    const args = ["receipts", s.id, "--token", s.receipt_token!, "--wait-ms", "0"];
    const wait = cli(...args, "--wait", "read", "--json");
    assert.equal(wait.status, 7, wait.stdout);
    const view = JSON.parse(wait.stdout);
    assert.equal(view.wait.reached, false);
    assert.deepEqual(view.summary, { total: count + 1, delivered: count + 1, read: count, acked: count });
    assert.equal(view.recipients.at(-1).truth, truth);
    const ack = cli(...args, "--wait", "acked");
    assert.equal(ack.status, 7, ack.stdout);
    assert.match(ack.stdout, new RegExp("@alpha: " + truth));
  }
});

test("TBD-RCPT AC4 a paired host's signed receipt is shown with its own signature, re-verified; a tampered record is NOT VERIFIED", async (t) => {
  const up = async (host: string) => {
    const home = mkdtempSync(join(tmpdir(), "mbx-rcptq-"));
    const n = new MbxNode(home, { host, bind: "127.0.0.1", port: 0 });
    const s: Server = await startServer(n, 0, "127.0.0.1");
    t.after(async () => { await new Promise<void>((r) => s.close(() => r())); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
    return { n, addr: "127.0.0.1:" + (s.address() as AddressInfo).port };
  };
  const A = await up("alpha"), B = await up("beta");
  A.n.addApprovedPeer({ host: "beta", pubkey: B.n.key.publicKey, owner_pubkey: null, addr: B.addr }, "fixture");
  B.n.addApprovedPeer({ host: "alpha", pubkey: A.n.key.publicKey, owner_pubkey: null, addr: A.addr }, "fixture");
  B.n.registerAgent("worker");
  const id = A.n.send({ from: "boss", to: ["worker@beta"], kind: "task", subject: "fix it", body: "please" }).envelope.id;
  assert.deepEqual(await flushOutbox(A.n), { sent: 1, failed: 0 });
  B.n.markRead([{ id }], "worker", { mode: "metadata" });
  await flushReceipts(B.n);
  const inspect = () => messageReceipts(A.n, id, { sender: "boss" });
  assert.equal(inspect().summary.read, 0);
  B.n.markRead([{ id }], "worker");
  await flushReceipts(B.n);
  assert.equal(inspect().summary.read, 1);
  B.n.ack(id, "worker", "merged", "pushed 9f9f");
  await flushReceipts(B.n);
  let x = messageReceipts(A.n, id, { sender: "boss" });
  const row = x.recipients.find((r) => r.address === "worker@beta")!;
  assert.equal(row.state, "acked");
  assert.deepEqual([row.attestation!.signer, row.attestation!.verified, row.attestation!.record.type], ["host:beta", true, "receipt"]);
  assert.ok(verifyData(B.n.key.publicKey, canonical(row.attestation!.record), row.attestation!.sig));
  A.n.store.db.prepare("UPDATE remote_receipts SET record=replace(record,'pushed 9f9f','pushed nothing') WHERE msg_id=?").run(id);
  x = messageReceipts(A.n, id, { sender: "boss" });
  assert.equal(x.recipients.find((r) => r.address === "worker@beta")!.attestation!.verified, false);
  // T1198: a reply from the paired host is listed once it arrived here.
  assert.deepEqual(x.replies, []);
  const reply = B.n.send({ from: "worker", to: ["boss@alpha"], kind: "reply", subject: "Re: fix it", body: "secret words", reply_to: id, thread: id }).envelope;
  assert.deepEqual(messageReceipts(A.n, id, { sender: "boss" }).replies, []);
  assert.deepEqual(await flushOutbox(B.n), { sent: 1, failed: 0 });
  assert.deepEqual(messageReceipts(A.n, id, { sender: "boss" }).replies, [{ id: reply.id, from: "worker@beta", ts: reply.ts }]);
  assert.throws(() => messageReceipts(A.n, id, { sender: "someone-else" }), /NOT_FOUND|no message/);
});

test("TBD-RCPT AC5 MCP mbx_receipts answers for the leased sender only", async (t) => {
  const { home } = fixture(t);
  const connect = async (agent: string) => {
    const c = new Client({ name: "test", version: "1" });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"],
      env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_AGENT: agent, MBX_CLI: "claude", MBX_NO_DESKTOP: "1" } as Record<string, string> }));
    await c.callTool({ name: "mbx_whoami", arguments: {} });
    t.after(() => c.close());
    return c;
  };
  const boss = await connect("boss");
  const sent = (await boss.callTool({ name: "mbx_send", arguments: { to: ["drum"], kind: "request", subject: "ping", body: "b" } })).structuredContent as { id: string };
  assert.ok(sent?.id, "mbx_send returned an id");
  const n = new MbxNode(home);
  n.markRead([sent], "drum", { mode: "metadata" });
  const peek = await boss.callTool({ name: "mbx_receipts", arguments: { id: sent.id } });
  assert.equal((peek.structuredContent as unknown as MessageReceipts).summary.read, 0);
  assert.match((peek.content as { text: string }[])[0].text, /drum@alpha: inspected/);
  const page = await boss.callTool({ name: "mbx_sent", arguments: {} });
  assert.match((page.content as { text: string }[])[0].text, /drum@alpha: inspected/);
  assert.match(JSON.stringify(page.structuredContent), /"truth":"inspected"/);
  n.markRead([sent], "drum");
  n.markRead([sent], "drum", { mode: "metadata" });
  n.close();
  const got = (await boss.callTool({ name: "mbx_receipts", arguments: { id: sent.id } }));
  const view = got.structuredContent as unknown as MessageReceipts;
  assert.equal(view.summary.read, 1);
  assert.deepEqual(view.recipients.map((r) => [r.address, r.state, r.attestation?.signer]), [["drum@alpha", "read", "host:alpha"]]);
  const other = await connect("snoop");
  const refused = await other.callTool({ name: "mbx_receipts", arguments: { id: sent.id } });
  assert.equal(refused.isError, true);
});

test("review nit 1 a duplicate idempotency send re-issues the receipt token; nit 4 a wildcard id matches nothing", (t) => {
  const { cli } = fixture(t);
  const args = ["send", "--as", "orca-worker", "--to", "drum", "--subject", "s", "-m", "b", "--idempotency-key", "k1", "--json"];
  const first = cli(...args);
  assert.equal(first.status, 0, first.stderr);
  const one = JSON.parse(first.stdout) as { id: string; receipt_token?: string };
  assert.match(one.receipt_token ?? "", /^rt_/);
  const again = cli(...args);
  assert.equal(again.status, 0, again.stderr);
  const dup = JSON.parse(again.stdout) as { id: string; duplicate?: boolean; receipt_token?: string; receipt_token_reissued?: boolean };
  assert.equal(dup.duplicate, true);
  assert.equal(dup.id, one.id);
  assert.match(dup.receipt_token ?? "", /^rt_[A-Za-z0-9_-]{32}$/);
  assert.equal(dup.receipt_token_reissued, true);
  assert.notEqual(dup.receipt_token, one.receipt_token);
  assert.equal(cli("receipts", one.id, "--token", dup.receipt_token!, "--json").status, 0, "the re-issued token works");
  assert.equal(cli("receipts", one.id, "--token", one.receipt_token!, "--json").status, 3, "the earlier token was rotated away");
  for (const wild of ["%", "_", one.id.slice(0, 4) + "%"]) assert.equal(cli("receipts", wild, "--token", dup.receipt_token!, "--json").status, 3, wild);
});

test("T1198 receipts --wait replied ends at the first direct reply, without a lease and without its text", (t) => {
  const { home, cli } = fixture(t);
  const sent = sendFree(cli, "drum,bass"), other = sendFree(cli);
  const n = new MbxNode(home);
  t.after(() => n.close());
  const file = join(home, "token");
  writeFileSync(file, sent.receipt_token! + "\n", { mode: 0o600 });
  const look = () => cli("receipts", sent.id, "--token-file", file, "--wait", "replied", "--wait-ms", "0", "--json");
  const post = (from: string, to: string, reply_to: string) => n.send({ from, to: [to], kind: "reply", subject: "Re: hidden subject", body: "hidden body", reply_to, thread: reply_to }).envelope;
  // no answer: its own follow-up, a notice of AgentMBX itself, a reply to another message
  post("orca-worker", "drum", sent.id);
  post("mbx", "orca-worker", sent.id);
  post("drum", "orca-worker", other.id);
  const none = look();
  assert.equal(none.status, 7, none.stderr);
  assert.match(none.stderr, /no reply within 0 ms/);
  assert.deepEqual(JSON.parse(none.stdout).replies, []);
  const reply = post("drum", "orca-worker", sent.id);
  const got = look();
  assert.equal(got.status, 0, got.stderr);
  const view = JSON.parse(got.stdout);
  assert.deepEqual(view.replies, [{ id: reply.id, from: "drum@alpha", ts: reply.ts }]);
  assert.deepEqual(view.wait, { state: "replied", reached: true });
  assert.doesNotMatch(got.stdout, /hidden/);
  assert.match(cli("receipts", sent.id, "--token-file", file).stdout, new RegExp("reply " + reply.id + " from drum@alpha"));
  assert.equal(cli("receipts", sent.id, "--token-file", file, "--token", sent.receipt_token!).status, 2);
  // the sender was renamed, or has ended and its mail goes to another mailbox: answers still count, its own follow-up does not
  n.addAlias("orca-worker", "late-worker", process.pid);
  const renamed = post("bass", "orca-worker", sent.id), moved = post("drum", "bass", sent.id);
  assert.deepEqual(renamed.to, ["late-worker@alpha"]);
  post("late-worker", "drum", sent.id);
  assert.deepEqual(messageReceipts(n, sent.id, { token: sent.receipt_token! }).replies.map((r) => r.id).sort(), [reply.id, renamed.id, moved.id].sort());
  // another message's token opens nothing
  assert.equal(cli("receipts", sent.id, "--token", other.receipt_token!, "--wait", "replied", "--wait-ms", "0").status, 3);
});

test("T1198 the token is read from stdin with --token-file -", (t) => {
  const { home, cli } = fixture(t);
  const sent = sendFree(cli);
  const r = spawnSync(process.execPath, [CLI, "receipts", sent.id, "--token-file", "-", "--json"],
    { encoding: "utf8", env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_NO_DESKTOP: "1" }, input: sent.receipt_token! + "\n" });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).id, sent.id);
});

test("T1198 a receipt token ends at its time or when revoked, with exit 8, also in the middle of a wait", async (t) => {
  const { home, cli } = fixture(t);
  const send = (...more: string[]) => cli("send", "--as", "orca-worker", "--to", "drum", "--subject", "s", "-m", "b", "--json", ...more);
  for (const bad of ["soon", "0m", "366d"]) assert.equal(send("--receipt-token-ttl", bad).status, 2, bad);
  const keyed = ["--receipt-token-ttl", "1h", "--idempotency-key", "k1"];
  const first = JSON.parse(send(...keyed).stdout) as { id: string; receipt_token: string };
  const n = new MbxNode(home);
  t.after(() => n.close());
  const key = "receipt-token:" + first.id, until = () => Date.parse(/^until=(\S+) /.exec(n.store.get(key)!)![1]!);
  assert.ok(Math.abs(until() - Date.now() - 3_600_000) < 60_000);
  assert.equal(cli("receipts", first.id, "--token", first.receipt_token).status, 0);
  // a repeat without the option keeps the end that was set
  const before = until();
  const again = JSON.parse(send("--idempotency-key", "k1").stdout) as { id: string; receipt_token: string };
  assert.equal(again.id, first.id);
  assert.equal(until(), before);
  assert.equal(cli("receipts", first.id, "--token", first.receipt_token).status, 3, "the earlier token stopped working");
  n.store.set(key, n.store.get(key)!.replace(/^until=\S+/, "until=2020-01-01T00:00:00.000Z"));
  const expired = cli("receipts", first.id, "--token", again.receipt_token, "--wait", "replied", "--wait-ms", "60000");
  assert.equal(expired.status, 8, expired.stderr);
  assert.match(expired.stderr, /RECEIPT_TOKEN_EXPIRED/);
  assert.equal(cli("receipts", first.id, "--token", "rt_" + "x".repeat(32)).status, 3, "a wrong token does not learn that it expired");

  const sent = sendFree(cli);
  assert.throws(() => revokeReceiptToken(n, sent.id, { sender: "drum" }, "drum"), { code: "NOT_FOUND" });
  let polls = 0;
  await assert.rejects(waitForReceipts(() => messageReceipts(n, sent.id, { token: sent.receipt_token! }), "replied", 60_000, () => false, async () => {
    polls++;
    const r = cli("receipts", sent.id, "--token", sent.receipt_token!, "--revoke-token", "--json");
    assert.deepEqual(JSON.parse(r.stdout), { id: sent.id, revoked: true });
  }), { code: "RECEIPT_TOKEN_REVOKED" });
  assert.equal(polls, 1);
  const revoked = cli("receipts", sent.id, "--token", sent.receipt_token!);
  assert.equal(revoked.status, 8);
  assert.match(revoked.stderr, /RECEIPT_TOKEN_REVOKED/);
  assert.equal(revokeReceiptToken(n, sent.id, { owner: true }, "owner"), false, "already ended");
  const mine = sendFree(cli);
  assert.equal(revokeReceiptToken(n, mine.id, { sender: "orca-worker" }, "orca-worker"), true);
  const owned = sendFree(cli);
  assert.equal(revokeReceiptToken(n, owned.id, { owner: true }, "owner"), true);
  assert.equal(cli("receipts", owned.id, "--token", owned.receipt_token!).status, 8);
  // without a lease, a token or a terminal nobody revokes
  assert.notEqual(cli("receipts", first.id, "--revoke-token").status, 0);
});
