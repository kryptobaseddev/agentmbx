import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { sendLeased } from "./helpers/leased-send.ts";
import { promptHookAnswer, startMcpRelay } from "../src/mcp-relay.ts";
import { launcherScript } from "../src/launcher.ts";
import { MbxNode } from "../src/node.ts";
import { Store, SCHEMA_VERSION, defaultBusyTimeoutMs } from "../src/store.ts";
import { identityControlKey } from "../src/identity-control.ts";
import { activityKey } from "../src/identity-availability.ts";
import { humanPromptKey, isHumanPrompt } from "../src/wake.ts";
import { DEFAULT_HOOK_DEADLINE_MS, HOOK_BUSY_TIMEOUT_MS, HOOK_DEADLINE_MS, completeHookOutput, deadlineFor, judgeHookResult, logHookSkip, storeWriteLocked } from "../src/hook-entry.ts";
import { STATE_MAX_AGE_MS, pruneHookState, FAST_SCHEMA_VERSION, activityKeyOf, controlKey, humanPromptKeyOf, isHumanPromptText } from "../src/prompt-hook.ts";
import { storeBusyChecks } from "../src/doctor.ts";

// ---- the pieces the fast path mirrors must not drift -------------------------------------------------------------------------
test("the fast path's mirrored keys and schema version match the real ones", () => {
  assert.equal(FAST_SCHEMA_VERSION, SCHEMA_VERSION);
  assert.equal(controlKey("claude", "sid-1"), identityControlKey("claude", "sid-1"));
  assert.equal(activityKeyOf("builder"), activityKey("builder"));
  assert.equal(humanPromptKeyOf("builder"), humanPromptKey("builder"));
  for (const p of ["hello", "  [mbx] 1 new message(s) for x", "[mbx-watch] tick", "", "   ", undefined, 7, "ok [mbx] later"])
    assert.equal(isHumanPromptText(p), isHumanPrompt(p), JSON.stringify(p));
});

// ---- supervisor policy ---------------------------------------------------------------------------------------------------------
test("supervisor: deadline and busy-store failures are skipped, everything else passes through", () => {
  assert.deepEqual(judgeHookResult({ status: null, signal: "SIGKILL", error: { code: "ETIMEDOUT" }, stderr: "" }), { action: "skip", reason: "deadline" });
  assert.equal(judgeHookResult({ status: 1, signal: null, stderr: "agentmbx: database is locked" }).action, "skip");
  assert.equal(judgeHookResult({ status: 1, signal: null, stderr: "Error: SQLITE_BUSY" }).action, "skip");
  assert.equal(judgeHookResult({ status: 0, signal: null, stderr: "note: database is locked earlier, recovered" }).action, "pass", "a successful hook is never turned into a skip");
  assert.equal(judgeHookResult({ status: 2, signal: null, stderr: "[mbx] continue" }).action, "pass", "Kimi's deliberate exit 2 passes through");
  assert.equal(judgeHookResult({ status: 1, signal: null, stderr: "[mbx] hook: empty stdin" }).action, "pass", "Hermes's deliberate exit 1 passes through");
});
test("hook deadlines and the store wait are short and configurable", () => {
  assert.ok(HOOK_DEADLINE_MS.prompt <= 8000 && DEFAULT_HOOK_DEADLINE_MS <= 8000 && HOOK_BUSY_TIMEOUT_MS <= 200);
  assert.equal(deadlineFor("prompt", {}), HOOK_DEADLINE_MS.prompt);
  assert.equal(deadlineFor("stop", {}), DEFAULT_HOOK_DEADLINE_MS);
  assert.equal(deadlineFor("prompt", { MBX_HOOK_DEADLINE_MS: "123" }), 123);
  assert.equal(defaultBusyTimeoutMs({}), 5000, "everything outside hooks keeps the 5 s wait");
  assert.equal(defaultBusyTimeoutMs({ MBX_BUSY_TIMEOUT_MS: "150" }), 150);
  assert.equal(defaultBusyTimeoutMs({ MBX_BUSY_TIMEOUT_MS: "-1" }), 5000);
  assert.equal(defaultBusyTimeoutMs({ MBX_BUSY_TIMEOUT_MS: "abc" }), 5000);
});

// ---- WAL at creation and migration ---------------------------------------------------------------------------------------------
test("the store is created in WAL mode, and a legacy rollback-journal store is migrated to WAL", t => {
  const fresh = mkdtempSync(join(tmpdir(), "mbx-wal-")), legacy = mkdtempSync(join(tmpdir(), "mbx-wal-legacy-"));
  t.after(() => { rmSync(fresh, { recursive: true, force: true }); rmSync(legacy, { recursive: true, force: true }); });
  const a = new Store(fresh);
  assert.equal(a.db.prepare("PRAGMA journal_mode").get()!.journal_mode, "wal");
  a.close();
  const raw = new DatabaseSync(join(legacy, "mbx.db")); // an old store: default (delete) journal, no schema
  assert.equal(raw.prepare("PRAGMA journal_mode").get()!.journal_mode, "delete"); raw.close();
  const b = new Store(legacy);
  assert.equal(b.db.prepare("PRAGMA journal_mode").get()!.journal_mode, "wal");
  b.close();
  assert.equal(new DatabaseSync(join(legacy, "mbx.db")).prepare("PRAGMA journal_mode").get()!.journal_mode, "wal", "persisted in the file, so every later reader sees WAL");
});

// ---- real hooks against a real bound Claude session ---------------------------------------------------------------------------------
async function session(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "mbx-prompt-hook-"));
  const n = new MbxNode(home, { host: "alpha" });
  const client = new Client({ name: "prompt-hook-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"],
    env: { ...process.env, MBX_HOME: home, MBX_AGENT: "builder", MBX_CLI: "claude", AGENTMBX_DEV: "1" } as Record<string, string> }));
  const holders: ChildProcess[] = [];
  t.after(async () => { for (const h of holders) h.kill(); await client.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const agent = ((await client.callTool({ name: "mbx_whoami", arguments: {} })).structuredContent as { agent: string }).agent;
  const sid = "real-hook-session";
  const run = (event = "prompt", env: Record<string, string> = {}, input: Record<string, unknown> = {}, cli = "claude", session = sid) => {
    const t0 = performance.now();
    const r = spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "hook", event, "--cli", cli], { input: JSON.stringify({ session_id: session, cwd: process.cwd(), prompt: "hello", ...input }),
      encoding: "utf8", timeout: 20_000, env: { ...process.env, MBX_HOME: home, MBX_AGENT: "unrelated", AGENTMBX_DEV: "1", ...env } });
    return { ...r, ms: performance.now() - t0 };
  };
  const send = () => sendLeased(n, { from: "sender", to: [agent], subject: "S", body: "B", kind: "request" }).envelope.id;
  // Another process takes the store's write lock and keeps it until released (or 60 s).
  const hold = async () => {
    const code = "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1]);d.exec('BEGIN IMMEDIATE');console.log('held');process.stdin.on('data',()=>{d.exec('COMMIT');process.exit(0)});setTimeout(()=>process.exit(0),60000);";
    const child = spawn(process.execPath, ["-e", code, join(home, "mbx.db")], { stdio: ["pipe", "pipe", "inherit"] });
    holders.push(child);
    await new Promise<void>(r => child.stdout!.once("data", () => r()));
    return { release: () => new Promise<void>(r => { child.once("close", () => r()); child.stdin!.write("go\n"); }) };
  };
  return { home, n, agent, sid, run, send, hold, skipLog: () => existsSync(join(home, "hook-skips.log")) ? readFileSync(join(home, "hook-skips.log"), "utf8") : "" };
}

test("prompt hook: told once, not again, and told again for new mail (no loss, no repeat)", async t => {
  const { run, send, n, agent } = await session(t);
  send();
  const first = run(); assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /"hookEventName":"UserPromptSubmit"/); assert.match(first.stdout, /1 unread/);
  assert.doesNotMatch(first.stdout, /"S"|\bB\b/, "counts only, never subjects or bodies");
  const again = run(); assert.equal(again.status, 0); assert.equal(again.stdout, "", "the same unread id is named once per session");
  send(); assert.match(run().stdout, /2 unread/, "a new id is named");
  assert.equal(n.newCount(agent), 2);
});

test("T898: the daemon answers the Claude prompt hook as the node hook does, and says full when it cannot", async t => {
  const { run, send, home, sid, n } = await session(t);
  assert.equal(run().status, 0); // the one-time entry through the full hook binds the session
  send();
  const line = (input: object, ppid = process.pid) => `MBXHOOK1 ${ppid} ${Buffer.from(JSON.stringify(input)).toString("base64")}`;
  const ans = promptHookAnswer(home, line({ session_id: sid, cwd: process.cwd(), prompt: "hello" }));
  assert.match(ans, /^ok \S+\n$/);
  const out = Buffer.from(ans.slice(3).trim(), "base64").toString("utf8");
  assert.match(out, /"hookEventName":"UserPromptSubmit"/); assert.match(out, /1 unread/);
  assert.equal(promptHookAnswer(home, line({ session_id: sid, prompt: "again" })), "ok\n", "told once");
  assert.equal(run().stdout, "", "the node hook agrees it was told");
  assert.equal(promptHookAnswer(home, line({ session_id: sid }, 999_999)), "full\n", "another parent is not this session");
  assert.equal(promptHookAnswer(home, line({ session_id: "never-bound" })), "full\n");
  // End to end: the real launcher (sh + nc) asks this home's relay socket; no node starts for an answered prompt.
  const relay = startMcpRelay(n); t.after(() => relay.stop());
  for (let i = 0; i < 50 && !existsSync(join(home, "mcp.sock")); i++) await new Promise(r => setTimeout(r, 20));
  const sh = join(home, "launcher.sh");
  writeFileSync(sh, launcherScript({ node: "/nonexistent/node", entry: "/nonexistent/agentmbx.js" }, "darwin"));
  // async: the relay answers on this process's event loop, which a spawnSync would block
  const viaShell = (input: object) => new Promise<{ status: number | null; stdout: string; stderr: string }>((done) => {
    const c = spawn("sh", [sh, "hook", "prompt", "--cli", "claude"], { env: { ...process.env, MBX_HOME: home } });
    let stdout = "", stderr = "";
    c.stdout!.on("data", (d) => { stdout += d; }); c.stderr!.on("data", (d) => { stderr += d; });
    c.on("close", (status) => done({ status, stdout, stderr }));
    c.stdin!.end(JSON.stringify(input));
  });
  send();
  const shown = await viaShell({ session_id: sid, prompt: "hi" });
  assert.equal(shown.status, 0, shown.stderr); assert.match(shown.stdout, /2 unread/, "answered by the daemon, with no node to fall back to");
  assert.equal((await viaShell({ session_id: sid, prompt: "hi" })).stdout, "", "told once through the shell path too");
  // Evidence, not a gate (machine-dependent): an answered prompt through the daemon vs the node hook, same session, nothing new.
  const timed = async (f: () => unknown) => { const t0 = performance.now(); await f(); return performance.now() - t0; };
  const shellMs: number[] = [], nodeMs: number[] = [];
  for (let i = 0; i < 5; i++) { shellMs.push(await timed(() => viaShell({ session_id: sid, prompt: "t" }))); nodeMs.push(await timed(() => run())); }
  const med = (xs: number[]) => xs.sort((a, b) => a - b)[2].toFixed(0);
  t.diagnostic(`T898 prompt hook, nothing new: daemon via sh+nc median ${med(shellMs)} ms; node hook median ${med(nodeMs)} ms`);
  const fallback = await viaShell({ session_id: "never-bound" });
  assert.equal(fallback.status, 127, "full falls through to the node hook (absent here), proving the same input is handed on");
  for (const bad of ["MBXHOOK1 abc eyJ9", "MBXHOOK1 123", "MBXHOOK1 123 !!!", `MBXHOOK1 123 ${Buffer.from("[1]").toString("base64")}`, "MBXHOOK1 1 2 3"])
    assert.equal(promptHookAnswer(home, bad), "full\n", bad);
});

test("prompt hook with the store write-locked: exit 0 with the notice, fast, and no repeat afterwards", async t => {
  const { run, send, hold, home } = await session(t);
  assert.equal(run().status, 0); // takes the one-time entry (resume notice) through the full hook while the store is free
  send();
  const beforeLock = (() => { const db = new DatabaseSync(join(home, "mbx.db"), { readOnly: true }); try { return (db.prepare("SELECT v FROM kv WHERE k LIKE 'human-prompt:%'").get() as { v: string } | undefined)?.v; } finally { db.close(); } })();
  assert.ok(beforeLock);
  await new Promise(r => setTimeout(r, 20));
  const lock = await hold();
  const during = run(); // the lock is held for the whole call
  assert.equal(during.status, 0, during.stderr);
  assert.match(during.stdout, /1 unread/, "reads need no write lock in WAL mode, so the notice still arrives");
  assert.ok(during.ms < 2500, `took ${during.ms} ms`);
  assert.equal(run().stdout, "", "and it was marked as told");
  // The owner-prompt timestamp is a zero-wait write: it could not land under the lock, and it must not have blocked either.
  const human = () => { const db = new DatabaseSync(join(home, "mbx.db"), { readOnly: true }); try { return (db.prepare("SELECT v FROM kv WHERE k LIKE 'human-prompt:%'").get() as { v: string } | undefined)?.v; } finally { db.close(); } };
  assert.equal(human(), beforeLock, "the owner-prompt timestamp could not be written under the lock, and did not block");
  await lock.release();
  assert.equal(run().status, 0);
  assert.notEqual(human(), beforeLock, "retried on the next prompt once the lock is free");
});

test("prompt hook makes no shared-store writes while deciding (only the two best-effort timestamps)", async t => {
  const { run, send, home } = await session(t);
  assert.equal(run().status, 0);
  const keys = () => { const db = new DatabaseSync(join(home, "mbx.db"), { readOnly: true }); try { return db.prepare("SELECT k FROM kv WHERE k LIKE 'promptseen:%' OR k LIKE 'readseen:%' OR k LIKE 'policy-noticed:%' OR k LIKE 'unanswered-nag:%'").all(); } finally { db.close(); } };
  const before = keys();
  send(); assert.match(run().stdout, /1 unread/);
  assert.deepEqual(keys(), before, "its dedupe memory is a private file, not rows in the shared store");
  assert.ok(existsSync(join(home, "hook-state")));
});

test("a hook that is cut off before it answers marks nothing, so the mail is told on the next prompt", async t => {
  const { run, send, skipLog } = await session(t);
  assert.equal(run().status, 0);
  send();
  const cut = run("prompt", { MBX_HOOK_DEADLINE_MS: "1" }); // killed by the supervisor almost at once
  assert.equal(cut.status, 0, cut.stderr); assert.equal(cut.stdout, "");
  assert.match(skipLog(), /skipped hook prompt --cli claude: deadline/);
  assert.match(run().stdout, /1 unread/, "not lost");
});

test("every hook event exits 0 within a few seconds while the store is write-locked", async t => {
  const { run, send, hold, skipLog } = await session(t);
  assert.equal(run().status, 0); send();
  const lock = await hold();
  for (const event of ["prompt", "post-tool", "session-start", "session-end", "stop"]) {
    for (const cli of ["claude", "codex", "kimi", "opencode", "grok"]) {
      const r = run(event, {}, { reason: "prompt_input_exit" }, cli);
      assert.equal(r.status, 0, `${event}/${cli}: ${r.stderr}`);
      assert.ok(r.ms < 3500, `${event}/${cli} took ${r.ms} ms`);
    }
  }
  await lock.release();
  assert.ok(skipLog() === "" || /skipped hook/.test(skipLog()));
});

test("T1001: a hook facing a write-locked store gives up on the clock without a child, and the next hook delivers what it skipped", async t => {
  const { run, send, hold, skipLog } = await session(t);
  assert.equal(run().status, 0); // binds the session while the store is free
  send();
  const lock = await hold();
  // Slowness injected in the test: the whole hook gets only 1 s. SQLite's own 150 ms busy wait counts requested sleeps, not the clock.
  const skipped = run("post-tool", { MBX_HOOK_DEADLINE_MS: "1000" });
  assert.equal(skipped.status, 0, skipped.stderr); assert.equal(skipped.stdout, "");
  const line = skipLog().match(/skipped hook post-tool --cli claude: store busy after (\d+) ms, store write-locked, no child started/);
  assert.ok(line, skipLog());
  assert.ok(Number(line[1]) >= HOOK_BUSY_TIMEOUT_MS && Number(line[1]) < 1000, `the supervisor waited ${line[1]} ms for the lock`);
  assert.ok(skipped.ms < 3500, `took ${skipped.ms} ms`);
  await lock.release();
  const next = run("post-tool");
  assert.equal(next.status, 0, next.stderr);
  assert.match(next.stdout, /1 unread/, "the notice the skipped hook would have given is delivered by the next hook");
  assert.equal(run("post-tool").stdout, "", "and its told mark was written then");
});

test("T1001: a Claude prompt the worker cannot decide (no worker module) still answers from the child's read-only path under the lock", async t => {
  const { run, send, hold, home } = await session(t);
  assert.equal(run().status, 0); // the one-time entry through the full hook while the store is free
  send();
  // A copy of the checkout without src/prompt-hook-worker.ts: the supervisor's worker branch gives no decision (as a single-file build).
  const copy = mkdtempSync(join(tmpdir(), "mbx-noworker-")); t.after(() => rmSync(copy, { recursive: true, force: true }));
  for (const d of ["bin", "src"]) cpSync(resolve(d), join(copy, d), { recursive: true });
  cpSync(resolve("package.json"), join(copy, "package.json"));
  symlinkSync(resolve("node_modules"), join(copy, "node_modules"));
  rmSync(join(copy, "src", "prompt-hook-worker.ts"));
  const lock = await hold();
  const r = spawnSync(process.execPath, [join(copy, "bin", "agentmbx.js"), "hook", "prompt", "--cli", "claude"], {
    input: JSON.stringify({ session_id: "real-hook-session", cwd: process.cwd(), prompt: "hello" }), encoding: "utf8", timeout: 20_000,
    env: { ...process.env, MBX_HOME: home, MBX_AGENT: "unrelated", AGENTMBX_DEV: "1" } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1 unread/, "the notice arrives under the lock, not a store-busy skip");
  await lock.release();
});

test("storeWriteLocked: false for a free or missing store, true only after its budget on the clock", async t => {
  const { home, hold } = await session(t);
  assert.equal(storeWriteLocked(join(home, "missing"), 50), false);
  assert.equal(storeWriteLocked(home, 50), false);
  const lock = await hold();
  const t0 = performance.now();
  assert.equal(storeWriteLocked(home, 50), true);
  const ms = performance.now() - t0;
  assert.ok(ms >= 50 && ms < 1000, `${ms} ms`);
  await lock.release();
  assert.equal(storeWriteLocked(home, 50), false);
});

test("T1089: a prompt hook that cannot bind its session prints no notice, and MBX_DEBUG names the reason", async t => {
  const { run, send } = await session(t);
  send();
  // A provisional mcp-* id is what an MCP server reports when it read no Claude sessions file (the CLEO harness's
  // fixture wrote $HOME/.claude/sessions while an inherited CLAUDE_CONFIG_DIR pointed elsewhere).
  const quiet = run("prompt", {}, {}, "claude", "mcp-1");
  assert.equal(quiet.status, 0); assert.equal(quiet.stdout, ""); assert.equal(quiet.stderr, "", "no noise without MBX_DEBUG");
  const told = run("prompt", { MBX_DEBUG: "1" }, {}, "claude", "mcp-1");
  assert.equal(told.status, 0); assert.equal(told.stdout, "");
  assert.match(told.stderr, /hook prompt --cli claude: session not bound \(hook requires a valid non-provisional session id\)/);
});

test("the full hook under the 150 ms store wait fails open with a skip line instead of 'database is locked'", async t => {
  const { run, hold, skipLog } = await session(t);
  assert.equal(run().status, 0);
  const lock = await hold();
  // Fast path off: this is the old code path (BEGIN IMMEDIATE on every prompt) under the supervisor.
  const r = run("prompt", { MBX_HOOK_FASTPATH: "0" }, {}, "claude", "another-session");
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, ""); assert.doesNotMatch(r.stderr, /database is locked/);
  assert.ok(r.ms < 3500, `took ${r.ms} ms`);
  await lock.release();
  void skipLog;
});

test("doctor reports 'store busy' with holder hints instead of dying while the store is locked", async t => {
  const { run, home, hold } = await session(t);
  assert.equal(run().status, 0);
  const fakeHome = mkdtempSync(join(tmpdir(), "mbx-doctor-home-")); t.after(() => rmSync(fakeHome, { recursive: true, force: true }));
  const lock = await hold();
  const t0 = performance.now();
  const r = spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "doctor"], { encoding: "utf8", timeout: 60_000,
    env: { ...process.env, MBX_HOME: home, HOME: fakeHome, AGENTMBX_DEV: "1" } });
  const ms = performance.now() - t0;
  assert.match(r.stdout, /store busy: .*mbx\.db is locked/, r.stdout + r.stderr);
  assert.match(r.stdout, /load average/); assert.match(r.stdout, /other agentmbx process|no other agentmbx process/); assert.match(r.stdout, /mbx\.db-wal/);
  assert.doesNotMatch(r.stderr, /at .*store\.ts/, "no stack trace");
  assert.equal(r.status, 1, "a busy store is a failed check, reported");
  assert.ok(ms < 30_000, `took ${ms} ms`);
  await lock.release();
  const ok = spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "doctor"], { encoding: "utf8", timeout: 60_000, env: { ...process.env, MBX_HOME: home, HOME: fakeHome, AGENTMBX_DEV: "1" } });
  assert.doesNotMatch(ok.stdout, /store busy/);
});

test("storeBusyChecks is self-contained (needs no database)", () => {
  const home = mkdtempSync(join(tmpdir(), "mbx-busy-"));
  try {
    mkdirSync(home, { recursive: true }); writeFileSync(join(home, "hook-skips.log"), "2026-01-01T00:00:00.000Z skipped hook prompt --cli claude: deadline\n");
    const checks = storeBusyChecks(home, new Error("database is locked"));
    assert.equal(checks[0].level, "fail"); assert.match(checks[0].label, /store busy/);
    assert.ok(checks.some(c => /skipped hook\(s\) logged/.test(c.label)));
  } finally { rmSync(home, { recursive: true, force: true }); }
});


// ---- review follow-ups (PR #408): N1 and the cheap nits ----------------------------------------------------------------------------
test("completeHookOutput forwards only a whole answer", () => {
  const line = JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext: "x" } }) + "\n";
  assert.equal(completeHookOutput(line), line);
  assert.equal(completeHookOutput(Buffer.from(line)), line);
  assert.equal(completeHookOutput(line.slice(0, -8)), undefined, "a torn write is never forwarded");
  assert.equal(completeHookOutput(line.trimEnd()), undefined, "no trailing newline: not complete");
  assert.equal(completeHookOutput(""), undefined); assert.equal(completeHookOutput(null), undefined);
  // not an answer: a torn object, JSON arrays and scalars (a JSON array used to pass the "object" check), NUL bytes, oversize
  assert.equal(completeHookOutput('{"hookSpecificOutput":{"hookEventName"\n'), undefined);
  assert.equal(completeHookOutput('["a","b"]\n'), undefined); assert.equal(completeHookOutput("[]\n"), undefined); assert.equal(completeHookOutput("5\n"), undefined); assert.equal(completeHookOutput('"x"\n'), undefined); assert.equal(completeHookOutput("null\n"), undefined);
  assert.equal(completeHookOutput(line + '["a"]\n'), undefined);
  assert.equal(completeHookOutput("a\u0000b\n"), undefined);
  assert.equal(completeHookOutput("x".repeat(1024 * 1024 + 1) + "\n"), undefined);
  assert.equal(completeHookOutput("\n\n"), undefined, "no content");
  // plain text (Kimi, OpenCode): whole when it ends in a newline
  const kimi = "[mbx] 2 unread.\n";
  assert.equal(completeHookOutput(kimi), kimi); assert.equal(completeHookOutput(kimi + "[mbx] 1 read, not acked.\n"), kimi + "[mbx] 1 read, not acked.\n");
  assert.equal(completeHookOutput(kimi.trimEnd()), undefined, "plain text without its newline may be torn");
  assert.equal(completeHookOutput(line + kimi), line + kimi, "JSON and plain lines can mix");
});

test("N1: a child that printed its notice and then stalls is killed, but the notice is still delivered (never lost)", async t => {
  const { run, send, skipLog } = await session(t);
  assert.equal(run().status, 0); // one-time entry through the full hook
  send();
  // The fast path prints the notice, then stalls for 8 s before it can mark it: the supervisor kills it at its 2.5 s deadline.
  const r = run("prompt", { MBX_TEST_STALL_AFTER_PRINT_MS: "8000", MBX_HOOK_DEADLINE_MS: "2500" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /1 unread/, "the answer that was already printed is forwarded, not thrown away");
  assert.ok(r.ms < 6000, `took ${r.ms} ms: the stall must have been cut off at the deadline`);
  assert.match(skipLog(), /answered, then deadline .*its output was forwarded/);
  // It was not marked as told (the kill came first), so it is told again at worst, never lost.
  assert.match(run().stdout, /1 unread/);
  assert.equal(run().stdout, "", "and once marked it is not repeated");
});

test("a hook whose store wait outlasts the deadline under a held lock is cut off at the deadline: exit 0, no output, one skip line", async t => {
  const { run, hold, skipLog } = await session(t);
  assert.equal(run().status, 0);
  const lock = await hold();
  // The full hook with a 60 s store wait: a child would sit inside sqlite's busy handler (a synchronous call no timer can interrupt);
  // T1001: the supervisor now waits for the lock itself, on the clock, so the deadline cuts it off before any child starts.
  const r = run("prompt", { MBX_HOOK_FASTPATH: "0", MBX_BUSY_TIMEOUT_MS: "60000", MBX_HOOK_DEADLINE_MS: "1200" }, {}, "claude", "blocked-session");
  assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, "");
  assert.ok(r.ms < 4500, `took ${r.ms} ms`);
  assert.match(skipLog(), /skipped hook prompt --cli claude: deadline/);
  await lock.release();
});

test("idle MCP tick: an idle channel-mode server stays responsive while another process holds the write lock (it takes no writer slot)", async t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-idle-tick-"));
  const client = new Client({ name: "idle-tick", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"],
    env: { ...process.env, MBX_HOME: home, MBX_AGENT: "idler", MBX_CLI: "claude", MBX_CHANNEL: "1", AGENTMBX_DEV: "1" } as Record<string, string> }));
  const code = "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1]);d.exec('BEGIN IMMEDIATE');console.log('held');setTimeout(()=>process.exit(0),6000);";
  let holder: ChildProcess | undefined;
  t.after(async () => { holder?.kill(); await client.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  await client.callTool({ name: "mbx_whoami", arguments: {} });
  await new Promise(r => setTimeout(r, 1500)); // settle: startup writes are done
  holder = spawn(process.execPath, ["-e", code, join(home, "mbx.db")], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise<void>(r => holder!.stdout!.once("data", () => r()));
  await new Promise(r => setTimeout(r, 1800)); // longer than one 1.5 s channel tick: before the fix the tick sat in BEGIN IMMEDIATE (5 s wait), blocking the whole server
  const t0 = performance.now();
  await client.ping();
  const ms = performance.now() - t0;
  assert.ok(ms < 1500, `the idle server answered a ping in ${ms} ms`);
});

test("hook-skips.log rotates to .1 at its cap instead of truncating to nothing", t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-skiplog-")); t.after(() => rmSync(home, { recursive: true, force: true }));
  writeFileSync(join(home, "hook-skips.log"), "old line\n".repeat(40_000)); // > 256 KiB
  logHookSkip(home, "fresh line");
  assert.match(readFileSync(join(home, "hook-skips.log"), "utf8"), /^\S+ fresh line\n$/);
  assert.match(readFileSync(join(home, "hook-skips.log.1"), "utf8"), /^old line/, "the history is kept");
});

test("hook-state pruning removes only our own stale files", t => {
  const dir = mkdtempSync(join(tmpdir(), "mbx-prune-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const old = new Date(Date.now() - STATE_MAX_AGE_MS - 3600_000), mine = join(dir, "prompt-claude-" + "a".repeat(32) + ".json"), fresh = join(dir, "prompt-claude-" + "b".repeat(32) + ".json"), other = join(dir, "notes.txt");
  for (const f of [mine, fresh, other]) writeFileSync(f, "{}");
  utimesSync(mine, old, old); utimesSync(other, old, old);
  assert.equal(pruneHookState(dir), 1);
  assert.ok(!existsSync(mine)); assert.ok(existsSync(fresh)); assert.ok(existsSync(other), "never touches files that are not ours");
});

test("MBX_BUSY_TIMEOUT_MS is not honoured by the daemon or MCP server (hooks and one-shot CLI only)", () => {
  const src = readFileSync(resolve("src/cli.ts"), "utf8");
  assert.match(src, /cmd === "mcp" \|\| cmd === "daemon" \|\| cmd === "watch"\) delete process\.env\.MBX_BUSY_TIMEOUT_MS/);
});
