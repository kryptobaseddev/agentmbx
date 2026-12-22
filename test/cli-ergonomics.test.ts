import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { wakeMutedUntil } from "../src/wake.ts";

async function fixture(t: { after: (fn: () => void | Promise<void>) => void }, leased = true) {
  const home = mkdtempSync(join(tmpdir(), "mbx-cli-"));
  const n = new MbxNode(home, { host: "test-host" });
  const client = new Client({ name: "cli-test", version: "1" });
  t.after(async () => { if (leased) await client.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  if (leased) await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"],
    env: { ...process.env, MBX_HOME: home, MBX_AGENT: "reader", MBX_CLI: "claude", AGENTMBX_DEV: "1" } as Record<string, string> }));
  // connect() returns at initialize; the server claims its lease afterwards (runMcp -> configureMcp after `initialized`). A tool
  // call waits for that, so the CLI below never races the claim ("no current identity lease belongs to this caller", T957 CI).
  if (leased) await client.callTool({ name: "mbx_whoami", arguments: {} });
  const cli = (...args: string[]) => spawnSync(process.execPath, [resolve("bin/agentmbx.js"), ...args], {
    encoding: "utf8", input: "", env: { ...process.env, MBX_HOME: home, MBX_AGENT: "", MBX_DEBUG: "", AGENTMBX_DEV: "1" }, timeout: 20_000,
  });
  const send = (subject: string, from = "sender", thread?: string) => n.send({ from, to: ["reader"], subject, body: "body", thread, needs_reply: true, refs: ["src/cli.ts"] }).envelope;
  return { n, cli, send };
}

test("T863 agents reports an unbound mailbox as offline with a reason", async (t) => {
  const { n, cli } = await fixture(t, false);
  n.registerAgent("reader", { role: "reviewer", cli: "codex" });
  const result = cli("agents");
  assert.equal(result.status, 0, result.stderr);
  const fields = result.stdout.trim().split("\t");
  assert.deepEqual(fields.slice(0, 4), ["reader@test-host", "offline", "reviewer", "codex"]);
  assert.ok(fields[6]?.trim(), "give the caller a reason to check before restarting");
});

test("T863 audit distinguishes owner events from wake events, with structured details", async (t) => {
  const { n, cli } = await fixture(t, false);
  n.store.db.prepare("INSERT INTO audit (at,event) VALUES (?,?)").run(new Date(Date.now() - 7_200_000).toISOString(), "owner.old");
  n.store.audit("owner.grant", { agent: "reader" });
  n.store.audit("wake.muted", { agent: "unrelated" });
  const result = cli("audit", "--since", "1h", "--json");
  assert.equal(result.status, 0, result.stderr);
  const rows = JSON.parse(result.stdout);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event, "owner.grant");
  assert.deepEqual(rows[0].detail, { agent: "reader" });
});

test("T863 wake mute and unmute preserve the same unread delivery", async (t) => {
  const { n, cli, send } = await fixture(t, false);
  n.registerAgent("reader");
  const before = Date.now();
  const muted = cli("wake", "mute", "reader", "--minutes", "15");
  assert.equal(muted.status, 0, muted.stderr);
  const until = wakeMutedUntil(n, "reader");
  assert.ok(until && muted.stdout.includes(until));
  assert.ok(Date.parse(until) >= before + 900_000 && Date.parse(until) <= Date.now() + 900_000);
  const message = send("keep unread");
  assert.deepEqual(n.inbox("reader").map(m => m.id), [message.id]);
  const resumed = cli("wake", "unmute", "reader");
  assert.equal(resumed.status, 0, resumed.stderr);
  assert.equal(wakeMutedUntil(n, "reader"), null);
  assert.deepEqual(n.inbox("reader").map(m => m.id), [message.id]);
});

test("T863 notify-test targets the selected mailbox through the desktop adapter", { skip: process.platform === "win32" }, async (t) => {
  const { n } = await fixture(t, false);
  const notifier = join(n.home, "notify-send");
  writeFileSync(notifier, '#!/bin/sh\nprintf "%s\\n" "$@" > "$MBX_HOME/notice"\n', { mode: 0o700 });
  const notify = (disabled: string) => spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "notify-test", "--as", "reader"], {
    encoding: "utf8", timeout: 20_000,
    env: { PATH: n.home, HOME: n.home, MBX_HOME: n.home, MBX_NOTIFIER: notifier, MBX_NO_DESKTOP: disabled, AGENTMBX_DEV: "1" },
  });
  const disabled = notify("1");
  assert.notEqual(disabled.status, 0);
  assert.match(disabled.stderr, /desktop: disabled/);
  const result = notify("");
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /sent via desktop/);
  assert.match(readFileSync(join(n.home, "notice"), "utf8"), /Test notification for reader\./);
});

test("CLI usage errors are one line, with help hints and exit 2", async (t) => {
  const { cli } = await fixture(t);
  for (const args of [["read"], ["thread"], ["ack"], ["send", "--as", "sender", "-m", "body"], ["inbox", "--unknown"], ["bad\ncommand"]]) {
    const r = cli(...args);
    assert.equal(r.status, 2, r.stderr);
    assert.equal(r.stderr.trim().split("\n").length, 1);
    assert.match(r.stderr, /see: agentmbx/);
    assert.doesNotMatch(r.stderr, /at run|at main/);
  }
});

test("CLI command help retains send options and respects option terminators", async (t) => {
  const { cli } = await fixture(t);
  const help = cli("send", "--help");
  assert.equal(help.status, 0);
  assert.match(help.stdout, /--needs-reply/);
  assert.match(help.stdout, /--reply-to/);
  assert.doesNotMatch(help.stdout, /agentmbx daemon/);
  const literal = cli("read", "--as", "reader", "--", "--help");
  assert.equal(literal.status, 3);
  assert.match(literal.stderr, /no message --help/);
});

test("T959 after the fixture's tool-call wait, the first CLI call right after connect always holds the lease", async (t) => {
  // Without the wait the first call races the server's claim and may exit 1 "no current identity lease belongs to this caller"
  // (CI shard 2/4 on 037edea); that refusal depends on scheduling and is not reproducible on demand, so only the wait is pinned.
  for (let i = 0; i < 3; i++) {
    const { cli } = await fixture(t);
    const first = cli("inbox", "--as", "reader", "--json");
    assert.equal(first.status, 0, `round ${i}: ${first.stderr}`);
    assert.doesNotMatch(first.stderr, /no current identity lease/);
  }
});

test("CLI read and ack preserve missing and ambiguous exit codes", async (t) => {
  const { cli, send } = await fixture(t);
  const a = send("a"), b = send("b");
  const prefix = a.id.slice(0, 4);
  assert.ok(b.id.startsWith(prefix));
  assert.equal(cli("read", "missing", "--as", "reader").status, 3);
  assert.equal(cli("read", prefix, "--as", "reader").status, 4);
  assert.equal(cli("ack", prefix, "--as", "reader").status, 4);
});

test("CLI variadic ack handles all ids and reports partial failures", async (t) => {
  const { cli, send, n } = await fixture(t);
  const a = send("a"), b = send("b");
  const r = cli("ack", a.id, "missing", b.id, "--as", "reader");
  assert.equal(r.status, 3);
  assert.match(r.stdout, new RegExp(a.id)); assert.match(r.stdout, new RegExp(b.id));
  assert.equal(n.inbox("reader").length, 0);
});

test("CLI ack supports thread selection and all remaining mail", async (t) => {
  const { cli, send, n } = await fixture(t);
  const a = send("a"); send("reply", "sender", a.thread); const other = send("other");
  assert.equal(cli("ack", "--thread", a.id, "--as", "reader").status, 0);
  assert.deepEqual(n.inbox("reader").map(m => m.id), [other.id]);
  assert.equal(cli("ack", "--all", "--as", "reader").status, 0);
  assert.equal(n.inbox("reader").length, 0);
});

test("CLI inbox JSON retains envelope fields and combines filters", async (t) => {
  const { cli, send, n } = await fixture(t);
  const a = send("a"); send("other", "other");
  n.send({ from: "sender", to: ["reader"], subject: "status", body: "body", needs_reply: false });
  const r = cli("inbox", "--as", "reader", "--json", "--needs-reply", "--from", "sender");
  assert.equal(r.status, 0, r.stderr);
  const rows = JSON.parse(r.stdout);
  assert.equal(rows.length, 1);
  for (const key of ["id", "to", "thread", "reply_to", "needs_reply", "refs"]) assert.deepEqual(rows[0][key], a[key as keyof typeof a]);
});

test("CLI shell senders can send unverified new mail but cannot read or reply as a mailbox", async (t) => {
  const { cli, n } = await fixture(t, false);
  n.registerAgent("receiver"); // T205: sends need an existing recipient
  const sent = cli("send", "--as", "shell-sender", "--to", "receiver", "--subject", "registration", "-m", "hello", "--json");
  assert.equal(sent.status, 0, sent.stderr);
  const id = JSON.parse(sent.stdout).id;
  assert.match(sent.stderr, /unverified-sender/);
  assert.equal(n.agents().find(a => a.name === "shell-sender")?.cli, "cli");
  assert.equal(JSON.parse(n.message(id)!.envelope).meta.sender_verification, "unverified");
  assert.equal(cli("send", "--as", "receiver", "--to", "shell-sender", "--reply-to", id, "-m", "reply").status, 1);
  assert.equal(cli("inbox", "--as", "receiver", "--json").status, 1);
  assert.equal(n.inbox("receiver")[0].state, "delivered");
});

test("an over-long did never fails the acks: CLI and MCP keep 200 characters, mark the cut and warn (council 2026-10-01)", async (t) => {
  const { cli, send, n } = await fixture(t);
  const did = "Point-blank questions answered holding the record: " + "x".repeat(238);
  assert.equal(did.length, 289);
  const ids = Array.from({ length: 6 }, (_, i) => send(`m${i}`).id);
  const r = cli("ack", ...ids, "--as", "reader", "--did", did);
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /did was 289 characters; the audit log kept the first 200, marked truncated/);
  assert.equal(n.inbox("reader").length, 0, "all six acked");
  const rows = (n.store.db.prepare("SELECT detail FROM audit WHERE event='peer_action'").all() as { detail: string }[]).map((x) => JSON.parse(x.detail));
  assert.equal(rows.length, 6);
  for (const row of rows) { assert.equal(row.did, did.slice(0, 200)); assert.equal(row.did_truncated, true); assert.equal(row.did_length, 289); }
  const short = send("short").id;
  assert.equal(cli("ack", short, "--as", "reader", "--did", "Replied with results").stderr, "", "a one-line did needs no warning");
  const last = JSON.parse((n.store.db.prepare("SELECT detail FROM audit WHERE event='peer_action' ORDER BY rowid DESC LIMIT 1").get() as { detail: string }).detail);
  assert.equal(last.did_truncated, undefined, "an untouched line carries no marker");
});
