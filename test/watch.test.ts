// T033: a session with no external wake API (Kimi Code terminal) wakes itself with a background `agentmbx watch`,
// which exits with a no-body hint when mail that wants it arrives. While it runs the daemon defers to it.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { IdentityLeases, inspectLeaseProcess } from "../src/identity-leases.ts";
import { dispatchWakes, liveWatcher } from "../src/wake.ts";
import { KIMI_WATCHER_REMINDER, selfWatchInstruction, WATCHER_INSTRUCTION } from "../src/mcp.ts";
import { delegateWake } from "./helpers/wake-lease.ts";
import { sendLeased } from "./helpers/leased-send.ts";
import { findIdentityControl, publishIdentityControl } from "../src/identity-control.ts";
import { procStart } from "../src/proc.ts";

const until = async (ok: () => boolean, ms = 10_000) => { for (const end = Date.now() + ms; !ok() && Date.now() < end;) await new Promise(r => setTimeout(r, 50)); return ok(); };

test("agentmbx watch skips status mail, exits with a no-body hint for a request, and the daemon defers meanwhile", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-watch-"));
  const n = new MbxNode(home, { host: "alpha" }), c = new Client({ name: "watch-test", version: "1" });
  t.after(async () => { await c.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const env = { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_CLI: "kimi", MBX_AGENT: "worker", MBX_NO_DESKTOP: "1", MBX_DEBUG: "" } as Record<string, string>;
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"], env }));
  delegateWake(n, "worker");

  const child = spawn(process.execPath, [resolve("bin/agentmbx.js"), "watch"], { env: { ...env, MBX_AGENT: "", MBX_WATCH_INTERVAL_MS: "200" } });
  let out = ""; child.stdout.on("data", d => { out += d; });
  const exited = new Promise<number | null>(r => child.on("exit", r));
  t.after(() => { child.kill(); });
  assert.ok(await until(() => liveWatcher(n, "worker")), "the watcher registers itself");
  assert.match(n.deliveryMode("worker"), /^push \(mbx watcher/);

  const status = sendLeased(n, { from: "boss", to: ["worker"], subject: "fyi", body: "status body", kind: "status" }).envelope;
  assert.ok(await until(() => (n.store.db.prepare("SELECT state FROM deliveries WHERE msg_id=?").get(status.id) as { state: string }).state === "notified"));
  assert.equal(child.exitCode, null, "status never wakes");

  const m = sendLeased(n, { from: "boss", to: ["worker"], subject: "please review", body: "secret body T951", kind: "request" }).envelope;
  assert.deepEqual((await dispatchWakes(n)).filter(r => r.agent === "worker"), [], "the daemon defers to a live watcher");
  assert.equal(await exited, 0);
  assert.match(out, /^\[mbx\] 1 new: /);
  assert.match(out, /request \[T951\]/);
  assert.doesNotMatch(out, /please review/);
  assert.ok(out.includes(m.id) && !out.includes("secret body") && !out.includes(status.id), "ids of wanted mail only, never bodies");
  assert.match(out, /start this watcher again/);
  assert.equal(liveWatcher(n, "worker"), false, "an exited watcher no longer holds wakes back");
  assert.ok(n.store.db.prepare("SELECT 1 FROM audit WHERE event='wake.attempt' AND detail LIKE '%watcher%'").get());
});

test("T438: watch admits only the current conversation, and records that session and the watcher pid", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const home = mkdtempSync(join(tmpdir(), "mbx-watch-admit-"));
  const n = new MbxNode(home, { host: "alpha" }), c = new Client({ name: "watch-admit", version: "1" });
  t.after(async () => { await c.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const env = { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_CLI: "kimi", MBX_AGENT: "worker", MBX_NO_DESKTOP: "1", MBX_DEBUG: "" } as Record<string, string>;
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"], env }));
  delegateWake(n, "worker");
  const prompt = spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "hook", "prompt", "--cli", "kimi"],
    { input: JSON.stringify({ session_id: "conv-current", cwd: process.cwd(), prompt: "hi" }), encoding: "utf8", env });
  assert.equal(prompt.status, 0, prompt.stderr);
  const current = n.sessionsFor("worker").find((s) => s.session_id === "conv-current");
  assert.ok(current, JSON.stringify(n.sessionsFor("worker")));
  n.store.db.prepare("INSERT INTO sessions (agent,cli,session_id,cwd,pid,session_key,channel,updated_at,pid_start) VALUES (?,?,?,?,?,?,?,?,?)")
    .run(current.agent, current.cli, "conv-old", current.cwd, current.pid, current.session_key, current.channel, new Date(Date.now() - 60_000).toISOString(), current.pid_start);
  publishIdentityControl(n.store, { ...findIdentityControl(n.store, "kimi", "conv-current"), session_id: "conv-old" });

  const attempts = () => (n.store.db.prepare("SELECT detail FROM audit WHERE event='wake.attempt'").all() as { detail: string }[])
    .map((r) => JSON.parse(r.detail) as { outcome?: string; session?: string; pid?: number; via?: string; receipt?: string });
  const runWatch = async (session: string) => {
    const child = spawn(process.execPath, [resolve("bin/agentmbx.js"), "watch", "--cli", "kimi", "--session", session],
      { env: { ...env, MBX_AGENT: "", MBX_WATCH_INTERVAL_MS: "200" } });
    let out = "", err = "";
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    t.after(() => { child.kill(); });
    const code = await new Promise<number | null>((r) => child.on("exit", r));
    return { code, pid: child.pid, out, err };
  };
  const send = () => sendLeased(n, { from: "boss", to: ["worker"], subject: "please review", body: "secret body", kind: "request" });

  send();
  const previous = await runWatch("conv-old");
  assert.equal(previous.code, 0, previous.out + previous.err);
  const previousRows = attempts();
  assert.equal(previousRows.some((a) => a.outcome === "admitted"), false);
  assert.ok(previousRows.some((a) => a.via === "watcher" && a.session === "conv-old" && a.pid === previous.pid && a.outcome === "not_submitted"));

  send();
  const admitted = await runWatch("conv-current");
  assert.equal(admitted.code, 0, admitted.out + admitted.err);
  const admittedRows = attempts().filter((a) => a.outcome === "admitted");
  assert.equal(admittedRows.length, 1);
  assert.equal(admittedRows[0].session, "conv-current");
  assert.equal(admittedRows[0].pid, admitted.pid);
  assert.equal(admittedRows[0].via, "watcher");
  assert.equal(admittedRows[0].receipt, "transport");

  n.store.db.prepare("DELETE FROM sessions WHERE cli='kimi' AND session_id='conv-old'").run();
  const holder = (n.store.db.prepare("SELECT holder_pid FROM identity_leases WHERE name='worker'").get() as { holder_pid: number }).holder_pid;
  n.store.db.prepare("UPDATE sessions SET pid=?, pid_start=? WHERE cli='kimi' AND session_id='conv-current'").run(holder, procStart(holder));
  send();
  const elsewhere = await runWatch("conv-current");
  assert.equal(elsewhere.code, 0, elsewhere.out + elsewhere.err);
  assert.equal(attempts().filter((a) => a.outcome === "admitted").length, 1, "a watcher outside the session process tree is not admitted");
  assert.ok(attempts().some((a) => a.outcome === "not_submitted" && a.session === "conv-current" && a.pid === elsewhere.pid));
});

test("T718: a Kimi reply survives the prompt hook's alias-to-session rebind", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const home = mkdtempSync(join(tmpdir(), "mbx-kimi-rebind-send-"));
  const n = new MbxNode(home, { host: "alpha" }), c = new Client({ name: "kimi-rebind-send", version: "1" });
  t.after(async () => { await c.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const env = { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_CLI: "kimi", MBX_AGENT: "worker", MBX_NO_DESKTOP: "1", MBX_DEBUG: "" } as Record<string, string>;
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"], env }));
  assert.equal(((await c.callTool({ name: "mbx_whoami", arguments: {} })).structuredContent as { agent: string }).agent, "worker");
  const request = sendLeased(n, { from: "boss", to: ["worker"], subject: "reply after rebind", body: "continue", kind: "request" }).envelope;
  const prompt = spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "hook", "prompt", "--cli", "kimi"],
    { input: JSON.stringify({ session_id: "session_t718", cwd: process.cwd(), prompt: "continue" }), encoding: "utf8", env });
  assert.equal(prompt.status, 0, prompt.stderr);
  assert.deepEqual(n.sessionsFor("worker").map(s => s.session_id), ["session_t718"]);
  assert.equal(n.store.db.prepare("SELECT session_id FROM identity_leases WHERE name='worker'").get()?.session_id, "session_t718");
  const reply = await c.callTool({ name: "mbx_reply", arguments: { id: request.id, body: "reply after the hook rebind" } });
  assert.notEqual(reply.isError, true, JSON.stringify(reply.content));
});

async function assertT718ConnectorRefused(t: TestContext, cli: "kimi" | "claude", tamper: (n: MbxNode, key: string) => void, assertNoFollow = false) {
  const { spawnSync } = await import("node:child_process");
  const home = mkdtempSync(join(tmpdir(), "mbx-t718-refused-"));
  const n = new MbxNode(home, { host: "alpha" }), c = new Client({ name: "kimi-rebind-refused", version: "1" });
  t.after(async () => { await c.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const env = { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_CLI: cli, MBX_AGENT: "worker", MBX_NO_DESKTOP: "1", MBX_DEBUG: "" } as Record<string, string>;
  const transport = new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"], env, stderr: "pipe" });
  let stderr = "";
  transport.stderr?.on("data", (chunk: Buffer) => { stderr += chunk.toString("utf8"); });
  await c.connect(transport);
  assert.equal(((await c.callTool({ name: "mbx_whoami", arguments: {} })).structuredContent as { agent: string }).agent, "worker");
  const connectorKey = (n.store.db.prepare("SELECT session_key FROM sessions WHERE agent='worker' AND session_key IS NOT NULL LIMIT 1").get() as { session_key: string } | undefined)?.session_key;
  assert.ok(connectorKey);
  const request = sendLeased(n, { from: "boss", to: ["worker"], subject: "reply after rebind", body: "continue", kind: "request" }).envelope;
  if (cli === "kimi") {
    const prompt = spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "hook", "prompt", "--cli", "kimi"],
      { input: JSON.stringify({ session_id: "session_t718", cwd: process.cwd(), prompt: "continue" }), encoding: "utf8", env });
    assert.equal(prompt.status, 0, prompt.stderr);
  }
  tamper(n, connectorKey);
  const bindings = JSON.stringify(n.sessionsFor("worker"));
  const reply = await c.callTool({ name: "mbx_reply", arguments: { id: request.id, body: "must stay refused" } });
  assert.equal(reply.isError, true, JSON.stringify(reply.content));
  assert.equal(JSON.stringify(n.sessionsFor("worker")), bindings, "the refused lookup never rebinds the connector");
  assert.equal(n.store.db.prepare("SELECT count(*) n FROM messages WHERE from_addr='worker@alpha'").get()?.n, 0, "the fenced send writes nothing");
  if (assertNoFollow) assert.doesNotMatch(stderr, /could not follow the provider session/, "the lookup itself refuses before followSession can renew a replaced token");
}

test("T718: a different connector key cannot follow the Kimi lease", async (t) => {
  await assertT718ConnectorRefused(t, "kimi", (n) => {
    n.store.db.prepare("UPDATE sessions SET session_key='t718-different-connector' WHERE agent='worker'").run();
  });
});

test("T718: a replaced lease token cannot follow the Kimi lease", async (t) => {
  await assertT718ConnectorRefused(t, "kimi", (n) => {
    n.store.db.prepare("UPDATE identity_leases SET token='t718-replaced-token' WHERE name='worker'").run();
  }, true);
});

test("T718: the connector-side rebind lookup is Kimi-only", async (t) => {
  await assertT718ConnectorRefused(t, "claude", (n) => {
    n.store.db.prepare("UPDATE sessions SET session_id='session_t718' WHERE agent='worker'").run();
    n.store.db.prepare("UPDATE identity_leases SET session_id='session_t718' WHERE name='worker'").run();
  });
});

test("T435: agentmbx watch exits for unread desktop-notified mail and ignores read mail", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-watch-desktop-"));
  const n = new MbxNode(home, { host: "alpha" }), c = new Client({ name: "watch-desktop", version: "1" });
  t.after(async () => { await c.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const env = { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_CLI: "kimi", MBX_AGENT: "worker", MBX_NO_DESKTOP: "1", MBX_DEBUG: "" } as Record<string, string>;
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"], env }));
  delegateWake(n, "worker");

  const wanted = sendLeased(n, { from: "boss", to: ["worker"], subject: "please review", body: "secret body", kind: "request" }).envelope;
  const read = sendLeased(n, { from: "boss", to: ["worker"], subject: "old", body: "old secret", kind: "request" }).envelope;
  const status = sendLeased(n, { from: "boss", to: ["worker"], subject: "fyi", body: "status body", kind: "status" }).envelope;
  const mark = n.store.db.prepare("UPDATE deliveries SET state=?, note=? WHERE msg_id=? AND agent='worker'");
  mark.run("notified", "desktop", wanted.id);
  mark.run("read", null, read.id);
  mark.run("notified", "desktop", status.id);

  const child = spawn(process.execPath, [resolve("bin/agentmbx.js"), "watch"], { env: { ...env, MBX_AGENT: "", MBX_WATCH_INTERVAL_MS: "200" } });
  let out = ""; child.stdout.on("data", d => { out += d; });
  const exited = new Promise<number | null>(r => child.on("exit", r));
  t.after(() => { child.kill(); });
  assert.equal(await exited, 0);
  assert.match(out, /^\[mbx\] 1 new: /);
  assert.ok(out.includes(wanted.id) && !out.includes("secret body") && !out.includes(read.id) && !out.includes(status.id));
  const notes = n.store.db.prepare("SELECT msg_id, state, note FROM deliveries WHERE agent='worker'").all() as { msg_id: string; state: string; note: string | null }[];
  const row = (id: string) => notes.find((x) => x.msg_id === id);
  assert.equal(row(wanted.id)?.state, "notified");
  assert.equal(row(wanted.id)?.note, null, "reporting clears the desktop note");
  assert.equal(row(status.id)?.note, null, "a non-wanted desktop row is cleared without an exit");
  assert.equal(row(read.id)?.state, "read");

  const again = spawn(process.execPath, [resolve("bin/agentmbx.js"), "watch"], { env: { ...env, MBX_AGENT: "", MBX_WATCH_INTERVAL_MS: "200" } });
  t.after(() => { again.kill(); });
  await new Promise(r => setTimeout(r, 500));
  assert.equal(again.exitCode, null, "re-arming before the mail is read does not exit again");
  again.kill();
});

test("T435: three Kimi Stops with the watcher down produce exactly one exit 2", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const home = mkdtempSync(join(tmpdir(), "mbx-watch-kimi-stop-"));
  const n = new MbxNode(home, { host: "alpha" }), c = new Client({ name: "watch-kimi-stop", version: "1" });
  t.after(async () => { await c.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const env = { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_CLI: "kimi", MBX_AGENT: "worker", MBX_NO_DESKTOP: "1", MBX_DEBUG: "" } as Record<string, string>;
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"], env }));
  const prompt = spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "hook", "prompt", "--cli", "kimi"],
    { input: JSON.stringify({ session_id: "kimi-term-1", cwd: process.cwd(), prompt: "hi" }), encoding: "utf8", env });
  assert.equal(prompt.status, 0, prompt.stderr);
  const stop = (extra: Record<string, unknown> = {}) => spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "hook", "stop", "--cli", "kimi"],
    { input: JSON.stringify({ session_id: "kimi-term-1", cwd: process.cwd(), ...extra }), encoding: "utf8", env });
  const nagKey = "stopnag:kimi:kimi-term-1";
  for (const field of ["stopHookActive", "stop_hook_active"] as const) {
    const continued = stop({ [field]: true });
    assert.equal(continued.status, 0, continued.stderr);
    assert.equal(continued.stderr, "");
    assert.equal(n.store.get(nagKey) ?? null, null, `${field} does not consume the nag`);
  }
  const stops = [stop(), stop(), stop()];
  assert.equal(stops.filter((s) => s.status === 2).length, 1, stops.map((s) => s.status).join(","));
  assert.equal(stops[0].status, 2, stops[0].stderr);
  assert.match(stops[0].stderr, /agentmbx watch/);
  assert.equal(stops[0].stdout, "");
  assert.equal(stops[1].status, 0, stops[1].stderr);
  assert.equal(stops[1].stderr, "");
  assert.equal(stops[2].status, 0, stops[2].stderr);
  n.store.set(nagKey, new Date(Date.now() - 11 * 60_000).toISOString());
  const again = stop();
  assert.equal(again.status, 2, again.stderr);
  assert.match(again.stderr, /agentmbx watch/);
  const token = (n.store.db.prepare("SELECT token FROM identity_leases WHERE name='worker'").get() as { token: string }).token;
  n.store.set("watcher:worker", JSON.stringify({ pid: process.pid, at: Date.now(), token }));
  const live = stop();
  assert.equal(live.status, 0, live.stderr);
  assert.equal(live.stderr, "");
  assert.equal(live.stdout, "");
});

test("T537: a Kimi Stop nag re-arms a down watcher even after 60 wakes today", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const home = mkdtempSync(join(tmpdir(), "mbx-watch-kimi-cap-"));
  const n = new MbxNode(home, { host: "alpha" }), c = new Client({ name: "watch-kimi-cap", version: "1" });
  t.after(async () => { await c.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const env = { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_CLI: "kimi", MBX_AGENT: "worker", MBX_NO_DESKTOP: "1", MBX_DEBUG: "" } as Record<string, string>;
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"], env }));
  const prompt = spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "hook", "prompt", "--cli", "kimi"],
    { input: JSON.stringify({ session_id: "kimi-term-1", cwd: process.cwd(), prompt: "hi" }), encoding: "utf8", env });
  assert.equal(prompt.status, 0, prompt.stderr);
  const insert = n.store.db.prepare("INSERT INTO wakes (agent,thread,at) VALUES (?,?,?)");
  for (let i = 0; i < 60; i++) insert.run("worker", null, new Date().toISOString());
  const continued = spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "hook", "stop", "--cli", "kimi"],
    { input: JSON.stringify({ session_id: "kimi-term-1", cwd: process.cwd() }), encoding: "utf8", env });
  assert.equal(continued.status, 2, continued.stderr);
  assert.match(continued.stderr, /agentmbx watch/);
  assert.ok(n.store.get("stopnag:kimi:kimi-term-1"), "the admitted nag starts the existing 10 minute window");
  assert.equal((n.store.db.prepare("SELECT count(*) n FROM wakes WHERE agent='worker'").get() as { n: number }).n, 61);
});

test("agentmbx watch outside any session lease stops with a reason", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-watch-none-"));
  new MbxNode(home, { host: "alpha" }).close();
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const child = spawn(process.execPath, [resolve("bin/agentmbx.js"), "watch"], { env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_AGENT: "", MBX_WATCH_INTERVAL_MS: "200" } });
  let out = ""; child.stdout.on("data", d => { out += d; });
  assert.equal(await new Promise(r => child.on("exit", r)), 1);
  assert.match(out, /^\[mbx-watch\] stopped: no current identity lease/);
});

test("Kimi sessions get the event-driven watcher instruction; other no-push CLIs keep the cron self-check", () => {
  assert.equal(selfWatchInstruction({ delegated: false, cli: "kimi", env: {} }), WATCHER_INSTRUCTION);
  assert.match(WATCHER_INSTRUCTION, /"agentmbx watch", run_in_background true, disable_timeout true/);
  assert.match(WATCHER_INSTRUCTION, /confirmed running, delete that cron job \(CronDelete\).*watcher replaces it/s, "T348: legacy crons go only once the watcher is confirmed running");
  assert.match(WATCHER_INSTRUCTION, /cannot run background tasks, skip the watcher and keep/, "T348 review: a session without background tasks keeps its cron");
  assert.match(selfWatchInstruction({ delegated: true, cli: "kimi", env: { MBX_SELF_WATCH: "15" } })!, /cron/);
  assert.match(selfWatchInstruction({ delegated: true, cli: "kimi", env: { MBX_SELF_WATCH: "off" } })!, /mbx watcher/);
  assert.equal(selfWatchInstruction({ delegated: false, cli: "grok", env: {} }), null);
});

test("a terminal Kimi prompt carries the watcher instruction until a watcher runs (Kimi drops SessionStart context)", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const home = mkdtempSync(join(tmpdir(), "mbx-watch-hint-"));
  const n = new MbxNode(home, { host: "alpha" }), c = new Client({ name: "watch-hint", version: "1" });
  t.after(async () => { await c.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const env = { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_CLI: "kimi", MBX_AGENT: "worker", MBX_NO_DESKTOP: "1", MBX_DEBUG: "" } as Record<string, string>;
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"], env }));
  const prompt = () => spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "hook", "prompt", "--cli", "kimi"],
    { input: JSON.stringify({ session_id: "kimi-term-1", cwd: process.cwd(), prompt: "hi" }), encoding: "utf8", env }).stdout;
  assert.match(prompt(), /start one now with your shell tool: command "agentmbx watch"/);
  assert.equal(prompt(), "", "the full instruction is not repeated inside 10 minutes");
  n.store.set("kiminag:kimi-term-1:worker", new Date(Date.now() - 11 * 60_000).toISOString());
  assert.equal(prompt().trim(), KIMI_WATCHER_REMINDER, "after the window: the one-line reminder, not the full text");
  n.store.set("watcher:worker", JSON.stringify({ pid: process.pid, at: Date.now() }));
  assert.doesNotMatch(prompt(), /agentmbx watch/, "no nagging while a watcher is live");
});

// T343: liveness comes from the lease row's heartbeat, not a ps spawn per poll. While the holder
// heartbeats, an idle watcher pays zero process evidence after startup; a stale heartbeat pays one
// probe (alive holder → carry on); a dead holder stops the watcher.
const spawnDebug = (env: Record<string, string>, extra: Record<string, string> = {}) => {
  const child = spawn(process.execPath, [resolve("bin/agentmbx.js"), "watch"],
    { env: { ...env, MBX_AGENT: "", MBX_WATCH_INTERVAL_MS: "200", MBX_WATCH_DEBUG: "1", ...extra } });
  let out = "", err = "";
  child.stdout.on("data", d => { out += d; });
  child.stderr.on("data", d => { err += d; });
  return { child, out: () => out, err: () => err, exited: new Promise<number | null>(r => child.on("exit", r)) };
};
const spawnCounts = (err: string) => {
  const m = /probes (\d+) evidence spawns: startup (\d+) total (\d+)/.exec(err);
  return m ? { probes: Number(m[1]), startup: Number(m[2]), total: Number(m[3]) } : null;
};

test("T343: an idle watcher pays zero process evidence; a quiet-but-alive holder pays one rate-limited probe", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-watch-t343-"));
  const n = new MbxNode(home, { host: "alpha" }), c = new Client({ name: "watch-t343", version: "1" });
  t.after(async () => { await c.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const env = { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_CLI: "kimi", MBX_AGENT: "worker", MBX_NO_DESKTOP: "1", MBX_DEBUG: "" } as Record<string, string>;
  const transport = new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"], env });
  await c.connect(transport);
  const w = spawnDebug(env);
  t.after(() => { w.child.kill(); });
  assert.ok(await until(() => liveWatcher(n, "worker")), "the watcher registers");
  n.store.db.prepare("UPDATE identity_leases SET heartbeat_at=? WHERE name='worker'").run(Date.now()); // flake fix: anchor the idle window
  await new Promise(r => setTimeout(r, 3_000)); // ~15 ticks inside one staleness window: nothing to probe
  w.child.kill("SIGTERM");
  assert.equal(await w.exited, 143);
  const idle = spawnCounts(w.err());
  assert.ok(idle && idle.total - idle.startup === 0 && idle.probes === 0,
    `zero evidence work across ~15 ticks on every platform: ${JSON.stringify(idle)}`);

  // A holder that stays quiet past the 60 s staleness window while ALIVE: SIGSTOP freezes it (no
  // heartbeats, but kill(pid,0) and its start time still prove life — a dead holder it is not).
  // ONE rate-limited probe proves it alive; the watcher continues. Real-clock wait.
  assert.ok(transport.pid, "the MCP child has a pid");
  const w2 = spawnDebug(env, { MBX_WATCH_STALE_MS: "60000" }); // the clamp floor: one 60 s window, not the 180 s default
  assert.ok(await until(() => liveWatcher(n, "worker")), "the second watcher registers");
  process.kill(transport.pid!, "SIGSTOP");
  t.after(() => { try { process.kill(transport.pid!, "SIGCONT"); } catch { /* already gone */ } });
  assert.ok(await until(() => /probe live/.test(w2.err()), 75_000), "the probe fired inside the window (polled, not guessed — load-dependent timing)"); // one full staleness window, real clock
  assert.ok(liveWatcher(n, "worker"), "a quiet-but-alive holder does not stop the watcher");
  process.kill(transport.pid!, "SIGCONT");
  w2.child.kill("SIGTERM");
  assert.equal(await w2.exited, 143);
  const stale = spawnCounts(w2.err());
  // Probes are counted at the probe call, not as ps spawns (ubuntu CI: Linux reads /proc and never
  // spawns ps): at least one probe fired, and the rate limit held on every platform.
  assert.ok(stale && stale.probes >= 1, `the quiet holder paid at least one probe: ${JSON.stringify(stale)}`);
  assert.ok(stale && stale.probes <= 3, `probes are rate-limited across the whole quiet stretch: ${JSON.stringify(stale)}`);
});

test("T343: a dead holder stops the watcher with the probe's reason", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-watch-dead-"));
  const n = new MbxNode(home, { host: "alpha" }), c = new Client({ name: "watch-t343-dead", version: "1" });
  t.after(async () => { n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const env = { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_CLI: "kimi", MBX_AGENT: "worker", MBX_NO_DESKTOP: "1", MBX_DEBUG: "" } as Record<string, string>;
  const transport = new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"], env });
  await c.connect(transport);
  const w = spawnDebug(env, { MBX_WATCH_STALE_MS: "60000" }); // the clamp floor: the probe fires after one 60 s window, not 180
  assert.ok(await until(() => liveWatcher(n, "worker")), "the watcher registers");
  assert.ok(transport.pid, "the MCP child has a pid");
  process.kill(transport.pid!, "SIGKILL"); // review major 3: a crash, never the graceful release path
  // real-clock: the probe fires after one staleness window (60 s), then five strikes stop it
  assert.equal(await w.exited, 1);
  assert.match(w.out(), /^\[mbx-watch\] stopped: the holder process for worker is gone/, "the probe's own reason, not a release path");
});

test("T343: a lease that moves to another holder stops the pinned watcher and invalidates liveWatcher", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-watch-takeover-"));
  const n = new MbxNode(home, { host: "alpha" });
  t.after(async () => { n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const envA = { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_CLI: "kimi", MBX_AGENT: "worker", MBX_NO_DESKTOP: "1", MBX_DEBUG: "" } as Record<string, string>;
  const cA = new Client({ name: "watch-takeover-a", version: "1" });
  t.after(async () => { await cA.close().catch(() => {}); });
  await cA.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"], env: envA }));
  const w = spawnDebug(envA);
  assert.ok(await until(() => liveWatcher(n, "worker")), "session A's watcher registers");
  // A releases; B (a different parent process) claims the same name with a NEW token.
  const leases = new IdentityLeases(n.store);
  const row = n.store.db.prepare("SELECT token FROM identity_leases WHERE name='worker'").get() as { token: string };
  leases.release("worker", row.token);
  const cB = new Client({ name: "watch-takeover-b", version: "1" });
  t.after(async () => { await cB.close().catch(() => {}); });
  await cB.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"], env: envA }));
  assert.equal(await w.exited, 1, "the pinned watcher stops when the lease moves");
  assert.match(w.out(), /moved to another holder/, "with the pinning reason");
  assert.equal(liveWatcher(n, "worker"), false, "a token-mismatched watcher record does not count as live");
});

// T653: Hermes saw its own MCP (same pid, birth and session) release and re-claim its lease with a new key after a long idle,
// and every running watcher stopped with "moved to another holder". That re-key is the same session: follow it.
async function rekeyFixture(t: { after: (fn: () => unknown) => unknown }, label: string) {
  const home = mkdtempSync(join(tmpdir(), `mbx-watch-${label}-`));
  const n = new MbxNode(home, { host: "alpha" }), c = new Client({ name: `watch-${label}`, version: "1" });
  t.after(async () => { await c.close().catch(() => {}); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const env = { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_CLI: "kimi", MBX_AGENT: "worker", MBX_NO_DESKTOP: "1", MBX_DEBUG: "" } as Record<string, string>;
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"], env }));
  delegateWake(n, "worker");
  const w = spawnDebug(env);
  t.after(() => { w.child.kill(); });
  assert.ok(await until(() => liveWatcher(n, "worker")), "the watcher registers");
  const leases = new IdentityLeases(n.store);
  const row = n.store.db.prepare("SELECT * FROM identity_leases WHERE name='worker'").get() as
    { token: string; holder_pid: number; holder_start: string; cli: string; session_id: string };
  /** The holder releases and claims again with a new key, as the MCP does on its own; `session` may differ. */
  const rekey = (session = row.session_id, holder = { pid: row.holder_pid, start: row.holder_start }) => {
    leases.release("worker", row.token);
    return leases.claim("worker", { pid: holder.pid, start: holder.start, keyFp: label === "rekey" ? "aaaa-bbbb-cccc-dddd" : label === "rekey-proc" ? "cccc-dddd-eeee-ffff" : "eeee-ffff-aaaa-bbbb", cli: row.cli, sessionId: session });
  };
  return { n, w, row, rekey };
}

test("T653: a watcher follows its own holder re-keying the lease (same pid, birth and session) and still wakes", { timeout: 30_000 }, async (t) => {
  const { n, w, row, rekey } = await rekeyFixture(t, "rekey");
  const fresh = rekey();
  assert.notEqual(fresh.token, row.token, "a new token");
  assert.equal(fresh.holder_pid, row.holder_pid);
  await new Promise(r => setTimeout(r, 2_500)); // more than the 5-strike stop at a 200 ms interval
  assert.equal(w.child.exitCode, null, `the watcher keeps running: ${w.out()}`);
  assert.doesNotMatch(w.out(), /moved to another holder|stopped/);
  assert.ok(await until(() => liveWatcher(n, "worker")), "its record carries the new token, so the daemon still defers to it");
  const m = sendLeased(n, { from: "boss", to: ["worker"], subject: "after the re-key", body: "b", kind: "request" }).envelope;
  assert.equal(await w.exited, 0, w.out());
  assert.match(w.out(), /^\[mbx\] 1 new: /);
  assert.ok(w.out().includes(m.id));
});

test("T653: another process claiming the same session is still a move and stops the watcher", { timeout: 30_000 }, async (t) => {
  const { n, w, rekey } = await rekeyFixture(t, "rekey-proc");
  rekey(undefined, { pid: process.pid, start: inspectLeaseProcess(process.pid).start! });
  assert.equal(await w.exited, 1);
  assert.match(w.out(), /moved to another holder/);
  assert.equal(liveWatcher(n, "worker"), false);
});

test("T653: the same process re-claiming for a different session is still a move and stops the watcher", { timeout: 30_000 }, async (t) => {
  const { n, w, rekey } = await rekeyFixture(t, "rekey-other");
  rekey("another-session");
  assert.equal(await w.exited, 1);
  assert.match(w.out(), /moved to another holder/);
  assert.equal(liveWatcher(n, "worker"), false);
});

// T348 review mediums 1-2 + the session-start gate: the CronDelete cleanup is conditional, and it
// reaches a live-watcher + legacy-cron session through the prompt hook (Kimi drops SessionStart).
test("a live watcher plus a legacy [mbx-watch] cron prompt gets the one-line cleanup; the session-start instruction is gated", async (t) => {
  const { spawnSync } = await import("node:child_process");
  const home = mkdtempSync(join(tmpdir(), "mbx-watch-cleanup-"));
  const n = new MbxNode(home, { host: "alpha" }), c = new Client({ name: "watch-cleanup", version: "1" });
  t.after(async () => { await c.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const env = { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_CLI: "kimi", MBX_AGENT: "worker", MBX_NO_DESKTOP: "1", MBX_DEBUG: "" } as Record<string, string>;
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"], env }));
  const hook = (event: string, prompt?: string) => spawnSync(process.execPath, ["bin/agentmbx.js", "hook", event, "--cli", "kimi"],
    { input: JSON.stringify({ session_id: "kimi-cleanup-1", cwd: process.cwd(), ...(prompt !== undefined ? { prompt } : {}) }), encoding: "utf8", env }).stdout;

  // no watcher yet: a [mbx-watch] prompt gets no cleanup line (the watcher isn't confirmed running)
  assert.doesNotMatch(hook("prompt", "[mbx-watch] Periodic self-check"), /delete this cron job/);

  // a live watcher (token-pinned record, as the real watcher writes it)
  const token = (n.store.db.prepare("SELECT token FROM identity_leases WHERE name='worker'").get() as { token: string }).token;
  n.store.set("watcher:worker", JSON.stringify({ pid: process.pid, at: Date.now(), token }));
  const cleanup = hook("prompt", "[mbx-watch] Periodic self-check for worker@alpha: call mbx_inbox.");
  assert.match(cleanup, /One wake mechanism only.*delete this cron job \(CronDelete\)/s, "the owner-visible case: live watcher + legacy cron prompt");

  // the session-start instruction is gated on no live watcher
  assert.doesNotMatch(hook("session-start"), /agentmbx watch|CronCreate/, "no wake instruction while a watcher is alive");
  // a moved lease invalidates the record (shared #94 fix): the cleanup stops and the instruction returns
  n.store.db.prepare("UPDATE identity_leases SET token='other-token' WHERE name='worker'").run();
  assert.doesNotMatch(hook("prompt", "[mbx-watch] Periodic self-check"), /delete this cron job/, "a token-mismatched record is not a live watcher");
});
