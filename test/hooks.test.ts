import { sendLeased } from "./helpers/leased-send.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, mkdirSync, writeFileSync, existsSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { writeHud } from "../src/hud.ts";
import { posttoolFileCount } from "../src/posttool.ts";
import { startMcpRelay } from "../src/mcp-relay.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { canonical, signData } from "../src/crypto.ts";
import { createOwnerKey, unlockOwnerKey } from "../src/owner.ts";
import { acceptSigned, makePolicy } from "../src/policy.ts";
import { MbxNode } from "../src/node.ts";
import { IdentityLeases } from "../src/identity-leases.ts";
import { applyForward, buildForward } from "../src/identity-cleanup.ts";
import { RESUME_NOTICE_MAX_CHARS, RESUME_NOTICE_MAX_LINES } from "../src/resume-notice.ts";
import { bindWakeLease } from "./helpers/wake-lease.ts";

for (const cli of ["claude", "codex", "kimi", "opencode"]) test(`${cli} startup offers recovery choices without claiming historical mail`, t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-startup-choice-")), node = new MbxNode(home, { host: "alpha" });
  t.after(() => { node.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const leases = new IdentityLeases(node.store, { inspect: () => ({ alive: true, start: "fixture" }) });
  const lease = leases.claim("historical", { pid: process.pid, start: "fixture", keyFp: "aaaa-bbbb-cccc-dddd", cli, sessionId: "previous" });
  leases.release("historical", lease.token);
  node.send({ from: "sender", to: ["historical"], subject: "PRIVATE SUBJECT", body: "SECRET BODY" });
  const before = node.store.db.prepare("SELECT * FROM identity_leases").all();
  const result = spawnSync(process.execPath, ["bin/agentmbx.js", "hook", "session-start", "--cli", cli], {
    input: JSON.stringify({ session_id: "new-session", cwd: "/work" }), encoding: "utf8",
    env: { ...process.env, MBX_HOME: home, MBX_AGENT: "working", AGENTMBX_DEV: "1" },
  });
  assert.equal(result.status, 0, result.stderr);
  // B2b (T391): kimi and opencode have no hookSpecificOutput protocol — their hooks print the
  // note as plain stdout (the generated OpenCode plugin injects recognized [mbx] runs from it).
  const plain = cli === "kimi" || cli === "opencode";
  const context = plain ? result.stdout : JSON.parse(result.stdout).hookSpecificOutput.additionalContext;
  if (!plain) assert.equal(JSON.parse(result.stdout).hookSpecificOutput.hookEventName, "SessionStart");
  assert.match(context, /no mailbox identity yet/); assert.match(context, /No mailboxes for this directory/);
  assert.match(context, /"action\\?":\\?"claim\\?"/); assert.match(context, /"action\\?":\\?"register\\?"/);
  assert.doesNotMatch(context, /SECRET BODY|PRIVATE SUBJECT/);
  assert.deepEqual(node.store.db.prepare("SELECT * FROM identity_leases").all(), before);
  assert.equal(node.unreadCount("historical"), 1);
  assert.equal(node.unreadCount("working"), 0);
});


async function holder(t: TestContext, cli: string) {
  const home = mkdtempSync(join(tmpdir(), "mbx-hooks-"));
  createOwnerKey(home, "test-only-passphrase");
  const n = new MbxNode(home, { host: "alpha" }), owner = unlockOwnerKey(home, "test-only-passphrase");
  const client = new Client({ name: "hook-test", version: "1" });
  t.after(async () => { await client.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  // A shared transport (Codex, OpenCode) serves many sessions: each registers its own identity (T204).
  const shared = cli === "codex" || cli === "opencode";
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"],
    env: { ...process.env, MBX_HOME: home, MBX_AGENT: shared ? "" : "builder", MBX_CLI: cli, AGENTMBX_DEV: "1" } as Record<string,string> }));
  const sid = cli === "codex" ? "77777777-7777-4777-8777-777777777777" : cli === "opencode" ? "ses_hooktest" : "real-hook-session";
  const meta = cli === "codex" ? { threadId: sid } : cli === "opencode" ? { sessionID: sid } : undefined;
  const call = (name: string, args: Record<string,unknown> = {}) => client.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) });
  if (shared) assert.notEqual((await call("mbx_identity", { action: "register", name: "builder", role: "builder" })).isError, true);
  const agent = ((await call("mbx_whoami")).structuredContent as { agent: string }).agent;
  const rec = makePolicy({ level: "autonomous", agents: [agent], hosts: ["alpha"], ownerPub: owner.publicKey });
  assert.equal(acceptSigned(n.store.db, { rec, sig: signData(owner.privateKey, canonical(rec)) }, "alpha"), null);
  const run = (event: string, session: unknown = sid, provider = cli, extraEnv: Record<string,string> = {}, input: Record<string,unknown> = {}) => spawnSync(process.execPath,
    [resolve("bin/agentmbx.js"), "hook", event, "--cli", provider], { input: JSON.stringify({ session_id: session, cwd: process.cwd(), ...input }),
      encoding: "utf8", timeout: 10_000, env: { ...process.env, MBX_HOME: home, MBX_AGENT: "unrelated", AGENTMBX_DEV: "1", ...extraEnv } });
  const send = (to = agent) => sendLeased(n, { from: "sender", to: [to], subject: "PRIVATE SUBJECT", body: "SECRET BODY", kind: "request" }).envelope.id;
  return { n, call, agent, sid, run, send };
}

test("Claude SessionEnd releases only the exact exiting holder and preserves mail", async t => {
  const { n, call, agent, sid, run, send } = await holder(t, "claude");
  assert.equal(run("prompt").status, 0); // establish the real SessionEnd session id
  const mail = send();
  const before = n.store.db.prepare("SELECT token,released_at FROM identity_leases WHERE name=?").get(agent)!;
  for (const reason of ["clear", "resume", "unknown", undefined]) {
    const result = run("session-end", sid, "claude", {}, { reason });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout, "");
    assert.deepEqual(n.store.db.prepare("SELECT token,released_at FROM identity_leases WHERE name=?").get(agent), before);
  }
  assert.equal(run("session-end", "wrong-session", "claude", {}, { reason: "other" }).status, 0);
  assert.deepEqual(n.store.db.prepare("SELECT token,released_at FROM identity_leases WHERE name=?").get(agent), before);
  const result = run("session-end", sid, "claude", {}, { reason: "prompt_input_exit" });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.equal(result.stderr, "", "completed shutdown must not report an uncertain result");
  assert.notEqual(n.store.db.prepare("SELECT released_at FROM identity_leases WHERE name=?").get(agent)!.released_at, null);
  assert.equal((await call("mbx_inbox")).isError, true);
  assert.equal(n.inbox(agent)[0].id, mail);
});

test("unbound SessionEnd hooks cannot release historical mailboxes", t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-end-unbound-")), node = new MbxNode(home, { host: "alpha" });
  t.after(() => { node.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const leases = new IdentityLeases(node.store, { inspect: () => ({ alive: true, start: "fixture" }) });
  leases.claim("historical", { pid: process.pid, start: "fixture", keyFp: "aaaa-bbbb-cccc-dddd", cli: "claude", sessionId: "previous" });
  const before = node.store.db.prepare("SELECT * FROM identity_leases").all();
  const result = spawnSync(process.execPath, ["bin/agentmbx.js", "hook", "session-end", "--cli", "claude"], {
    input: JSON.stringify({ session_id: "previous", reason: "other" }), encoding: "utf8",
    env: { ...process.env, MBX_HOME: home, MBX_AGENT: "historical", AGENTMBX_DEV: "1" },
  });
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "");
  assert.deepEqual(node.store.db.prepare("SELECT * FROM identity_leases").all(), before);
});

for (const cli of ["claude", "codex", "kimi", "opencode"]) test(`${cli} hooks require current leases, bind exact IDs and stop after release`, async t => {
  // This test pins the owner-policy gate; TBD-WAKE's same-owner default is covered in test/wake-policy.test.ts.
  const prevSameOwner = process.env.MBX_SAME_OWNER_WAKE; process.env.MBX_SAME_OWNER_WAKE = "off";
  t.after(() => { if (prevSameOwner === undefined) delete process.env.MBX_SAME_OWNER_WAKE; else process.env.MBX_SAME_OWNER_WAKE = prevSameOwner; });
  const { n, call, agent, sid, run, send } = await holder(t, cli);
  const id = send();
  const prompt = run("prompt"); assert.equal(prompt.status, 0, prompt.stderr);
  assert.match(prompt.stdout, /1 unread/); assert.doesNotMatch(prompt.stdout, /PRIVATE SUBJECT|SECRET BODY|unrelated/);
  const rows = n.sessionsFor(agent); assert.equal(rows.length, 1); assert.equal(rows[0].session_id, sid); assert.ok(rows[0].session_key);
  assert.equal(n.inbox(agent)[0].state, "delivered");
  const startup = run("session-start"); assert.equal(startup.status, 0, startup.stderr);
  assert.match(startup.stdout, /1 unread/); assert.match(startup.stdout, /owner|Owner/);
  for (const unknown of [undefined, ...(cli === "claude" ? [] : ["missing-session"]), "", 42, {}]) {
    const before = n.store.db.prepare("SELECT * FROM sessions").all();
    // null represents absent/invalid session identity; the helper default is intentionally avoided.
    const r = run("prompt", unknown === undefined ? null : unknown);
    assert.equal(r.status, 0, r.stderr);
    // An unbound Kimi session is told once how to get an identity (Kimi drops SessionStart context); nothing else speaks.
    if (cli === "kimi" && unknown === "missing-session") assert.match(r.stdout, /no mailbox identity yet/); else assert.equal(r.stdout, "");
    assert.deepEqual(n.store.db.prepare("SELECT * FROM sessions").all(), before);
  }
  const stopped = run("stop");
  // T391: opencode now blocks like claude/codex (the plugin injects the reason); kimi keeps exit 2.
  if (cli === "kimi") {
    assert.equal(stopped.status, 2);
    assert.match(stopped.stderr, /Before stopping/);
    assert.match(stopped.stderr, /agentmbx watch/, "the first fresh-mail continuation may carry the one watcher nag");
  }
  else { assert.equal(stopped.status, 0); assert.equal(JSON.parse(stopped.stdout).decision, "block"); }
  const repeat = run("stop");
  assert.equal(repeat.stdout, "", "the same mail does not block twice");
  assert.equal(repeat.status, 0, repeat.stderr);
  // T435: the watcher nag rode the mail continuation and is now inside its 10 minute bound.
  if (cli === "kimi") assert.equal(repeat.stderr, "");
  n.ack(id, agent);
  n.send({ from: "claimed", to: [agent], subject: "unverified", body: "not delegated", kind: "request", unverifiedSender: true });
  const unverified = run("stop");
  assert.equal(unverified.stdout, "");
  assert.equal(unverified.status, 0, unverified.stderr);
  if (cli === "kimi") assert.doesNotMatch(unverified.stderr, /unverified|not delegated|agentmbx watch/, "unverified mail does not continue the turn");
  // autonomous has no relay depth limit (T104): even depth-1000 mail keeps the turn going like any delegated request
  const deep = sendLeased(n, { from: "sender", to: [agent], subject: "deep chain", body: "delegated", kind: "request", hop: 1000 }).envelope.id;
  const deepStop = run("stop");
  if (cli === "kimi") {
    assert.equal(deepStop.status, 2);
    assert.match(deepStop.stderr, /Before stopping/);
    assert.doesNotMatch(deepStop.stderr, /agentmbx watch/, "a later mail continuation does not append another nag");
  }
  else assert.equal(JSON.parse(deepStop.stdout).decision, "block"); // T391: opencode blocks like the rest
  n.ack(deep, agent);
  assert.notEqual((await call("mbx_identity", { action: "release" })).isError, true);
  const before = n.store.db.prepare("SELECT * FROM sessions").all();
  for (const event of ["prompt", "post-tool", "stop", "session-start"]) {
    const r = run(event); assert.equal(r.status, 0, r.stderr);
    if (event === "session-start") { assert.match(r.stdout, /no mailbox identity yet/); assert.doesNotMatch(r.stdout, /You are|autonomous|new message|1 unread/); }
    else if (cli === "kimi" && event === "prompt") assert.match(r.stdout, /no mailbox identity yet/, "once, on the first unbound prompt");
    else assert.equal(r.stdout, "");
    assert.deepEqual(n.store.db.prepare("SELECT * FROM sessions").all(), before, "released hooks cannot recreate bindings");
  }
  assert.equal(n.inbox(agent).length, 1, "the unverified message (the deep one was acked)"); assert.ok(n.inbox(agent).every(m => m.state === "delivered"));
});

test("Claude post-tool deduplicates exact leased mailbox arrivals and ignores retired links", async t => {
  const { n, agent, run, send } = await holder(t, "claude");
  assert.equal(run("prompt").status, 0);
  assert.equal(run("post-tool").stdout, "");
  const first = send();
  assert.match(run("post-tool").stdout, /1 unread/); assert.equal(run("post-tool").stdout, "");
  n.ack(first, agent); send();
  assert.match(run("post-tool").stdout, /1 unread/); assert.equal(run("post-tool").stdout, "");
  n.store.set("ident:shell", agent); send("shell");
  assert.equal(run("post-tool").stdout, "");
  assert.equal(run("post-tool", "different-session").stdout, "");
});

// T342: the bundled sh wrapper must decide "nothing changed" without starting node — two small
// file reads — and every doubt must fall through to the full hook, whose decisions are unchanged.
test("T342: the post-tool wrapper skips steady state without node; markers bump on bind and delivery; the sweep prunes", async t => {
  const { n, agent, sid, run, send } = await holder(t, "claude");
  const script = resolve("skill/scripts/claude-posttool.sh");
  const dir = join(n.home, "posttool");
  const markerFile = join(dir, `claude-${sid}.marker`), lastFile = join(dir, `claude-${sid}.last`);
  // The wrapper takes the hook's resolved command as arguments (review high — never PATH agentmbx).
  // For the full-path run we hand it THIS checkout; for the node-absent steady run a sentinel that
  // proves any exec.
  const sentinelDir = mkdtempSync(join(tmpdir(), "mbx-t342-sentinel-"));
  t.after(() => rmSync(sentinelDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const sentinel = join(sentinelDir, "spawned");
  const sentinelScript = join(sentinelDir, "runme");
  writeFileSync(sentinelScript, `#!/bin/sh\ntouch "${sentinel}"\nexit 0\n`, { mode: 0o700 });
  const wrap = (argv: string[], path: string, session: unknown = sid) => spawnSync("/bin/sh", [script, ...argv], {
    input: JSON.stringify({ session_id: session, cwd: process.cwd() }), encoding: "utf8",
    env: { ...process.env, MBX_HOME: n.home, AGENTMBX_DEV: "1", PATH: path } });

  // The prompt hook binds the session; the bind bumps the fast-path marker into existence.
  assert.equal(run("prompt").status, 0);
  assert.ok(existsSync(markerFile), "a claude bind writes the marker");

  // New mail bumps the marker (delivery = the unacked-id set grew, so the hook decision may change).
  const before = readFileSync(markerFile, "utf8");
  send();
  const after = readFileSync(markerFile, "utf8");
  assert.notEqual(after, before, "a local delivery bumps the marker");

  // The wrapper falls through to the full hook (this checkout's), which notifies and records .last.
  const notice = wrap([process.execPath, resolve("bin/agentmbx.js")], process.env.PATH!);
  assert.equal(notice.status, 0, notice.stderr); assert.match(notice.stdout, /1 unread/);
  assert.equal(readFileSync(lastFile, "utf8"), after, "the full path records the marker it processed");

  // Steady state: marker == last. With node absent from PATH the wrapper must skip silently and
  // never exec the hook command at all (the sentinel stays untouched).
  const steady = wrap([sentinelScript], "/bin:/usr/bin");
  assert.equal(steady.status, 0, steady.stderr);
  assert.equal(steady.stdout, "");
  assert.ok(!existsSync(sentinel), "steady state execs nothing");
  assert.equal(run("post-tool").stdout, "", "full path still silent in steady state");

  // An invalid session id falls through (it cannot key a marker).
  const badSid = wrap([sentinelScript], "/bin:/usr/bin", "bad id!");
  assert.equal(badSid.stdout, "", "no session id, no marker: silent without node is fine (Claude re-runs nothing)");

  // The daemon-tick sweep prunes markers whose binding vanished.
  n.store.db.prepare("DELETE FROM sessions WHERE cli='claude' AND session_id=?").run(sid);
  writeHud(n);
  assert.ok(!existsSync(markerFile) && !existsSync(lastFile), "an unbound session's marker and last are swept");
  assert.equal(posttoolFileCount(n.home), 0);
});

// T899: when the marker moved, the wrapper asks the daemon (sh + nc) before starting node; the daemon decides exactly as the full hook.
test("T899: a moved post-tool marker is answered by the daemon with no node start, once per new id, and records .last", async t => {
  const { n, sid, run, send } = await holder(t, "claude");
  const script = resolve("skill/scripts/claude-posttool.sh");
  const lastFile = join(n.home, "posttool", `claude-${sid}.last`), markerFile = join(n.home, "posttool", `claude-${sid}.marker`);
  const sentinelDir = mkdtempSync(join(tmpdir(), "mbx-t899-sentinel-"));
  t.after(() => rmSync(sentinelDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const sentinel = join(sentinelDir, "spawned"), runme = join(sentinelDir, "runme");
  writeFileSync(runme, `#!/bin/sh\ntouch "${sentinel}"\nexit 0\n`, { mode: 0o700 });
  assert.equal(run("prompt").status, 0); // binds the session (and writes the marker)
  assert.equal(run("post-tool").status, 0); // full path once: records .last
  const relay = startMcpRelay(n); t.after(() => relay.stop());
  for (let i = 0; i < 50 && !existsSync(join(n.home, "mcp.sock")); i++) await new Promise(r => setTimeout(r, 20));
  // async: the relay answers on this process's event loop
  const wrap = (session: unknown = sid) => new Promise<{ status: number | null; stdout: string }>((done) => {
    const c = spawn("/bin/sh", [script, runme], { env: { ...process.env, MBX_HOME: n.home, PATH: "/bin:/usr/bin" } });
    let stdout = ""; c.stdout!.on("data", (d) => { stdout += d; });
    c.on("close", (status) => done({ status, stdout }));
    c.stdin!.end(JSON.stringify({ session_id: session, cwd: process.cwd() }));
  });
  send();
  assert.notEqual(readFileSync(markerFile, "utf8"), readFileSync(lastFile, "utf8"), "new mail moved the marker");
  const told = await wrap();
  assert.equal(told.status, 0); assert.match(told.stdout, /"hookEventName":"PostToolUse".*1 unread/);
  assert.ok(!existsSync(sentinel), "the daemon answered: the node hook was never started");
  assert.equal(readFileSync(lastFile, "utf8"), readFileSync(markerFile, "utf8"), "the daemon records the marker it processed");
  assert.equal((await wrap()).stdout, "", "steady again");
  assert.equal(run("post-tool").stdout, "", "and the full hook agrees the id was told");
  // A session the daemon cannot vouch for falls through to the full hook (the sentinel here).
  writeFileSync(join(n.home, "posttool", "claude-other-session.marker"), "1"); writeFileSync(join(n.home, "posttool", "claude-other-session.last"), "0");
  await wrap("other-session");
  assert.ok(existsSync(sentinel), "unbound: full falls through to the node hook");
});

// T1086: the wrapper decides the common case (top-level session_id first, one line) with sh builtins only, and every other
// shape takes today's path: the awk scanner for the id and cat for the files. Each case runs under every POSIX sh on the host.
test("T1086: the post-tool wrapper runs no external process in steady state; every other input shape behaves as before", t => {
  const script = resolve("skill/scripts/claude-posttool.sh");
  const root = mkdtempSync(join(tmpdir(), "mbx-t1086-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const home = join(root, "home"), dir = join(home, "posttool"), empty = join(root, "empty-path");
  mkdirSync(dir, { recursive: true }); mkdirSync(empty);
  // The "full hook": builtins only, so it runs with an empty PATH too. It records its arguments and the exact stdin it got.
  const full = join(root, "full"), args = join(root, "args"), got = join(root, "stdin");
  writeFileSync(full, `#!/bin/sh\nprintf '%s ' "$@" > '${args}'\n: > '${got}'\nwhile IFS= read -r x; do printf '%s\\n' "$x" >> '${got}'; done\n[ -z "$x" ] || printf '%s' "$x" >> '${got}'\n`, { mode: 0o700 });
  const pair = (sid: string, m: string | null, l: string | null) => {
    for (const [ext, v] of [["marker", m], ["last", l]] as const) {
      const f = join(dir, `claude-${sid}.${ext}`); rmSync(f, { force: true }); if (v !== null) writeFileSync(f, v);
    }
  };
  pair("s1", "100-0", "100-0"); // steady
  pair("moved", "101-1", "100-0"); // the marker moved
  pair("nl", "100-0\n", "100-0"); // not the shape posttool.ts writes: cat compares (trailing newline stripped), as today
  pair("other", "100-0", "100-0");
  const shells = ["/bin/sh", "/bin/dash", "/bin/bash"].filter(existsSync);
  for (const sh of shells) {
    const wrap = (input: string, path = "/bin:/usr/bin") => {
      rmSync(args, { force: true }); rmSync(got, { force: true });
      const r = spawnSync(sh, [script, full], { input, encoding: "utf8", maxBuffer: 1 << 24,
        env: { HOME: root, MBX_HOME: home, MBX_HOOK_RELAY: "0", PATH: path } });
      assert.equal(r.status, 0, `${sh}: ${r.stderr}`);
      assert.equal(r.stdout, "");
      assert.equal(r.stderr, "", `${sh}: the wrapper writes nothing to stderr`);
      return existsSync(args) ? { full: true, args: readFileSync(args, "utf8"), stdin: readFileSync(got, "utf8") } : { full: false };
    };
    const skip = (input: string, why: string, path?: string) => assert.equal(wrap(input, path).full, false, `${sh}: ${why} is skipped`);
    const runs = (input: string, why: string) => {
      const r = wrap(input);
      assert.equal(r.full, true, `${sh}: ${why} runs the full hook`);
      assert.equal(r.args, "hook post-tool --cli claude ", `${sh}: ${why}`);
      assert.equal(r.stdin, input.replace(/\n+$/, "") + "\n", `${sh}: ${why} hands the full hook the same JSON`);
    };
    const one = JSON.stringify({ session_id: "s1", transcript_path: "/t", cwd: "/", hook_event_name: "PostToolUse", tool_name: "Bash" });
    // Common case: an empty PATH proves no cat, awk or other external process ran; with or without a trailing newline.
    skip(one, "the common case", empty);
    skip(`${one}\n`, "the common case with a trailing newline", empty);
    // A huge single-line tool response (1 MB) takes the same builtin path.
    const huge = JSON.stringify({ session_id: "s1", cwd: "/", tool_response: { stdout: "y".repeat(1 << 20) } });
    skip(huge, "1 MB JSON with session_id first", empty);
    runs(huge.replace('"s1"', '"moved"'), "1 MB JSON whose marker moved");
    // Not first, nested, not a string, bad characters: today's scanner decides.
    skip(JSON.stringify({ cwd: "/", session_id: "s1" }), "a top-level session_id that is not first");
    runs(JSON.stringify({ cwd: "/", tool_input: { session_id: "s1" } }), "a nested session_id only");
    runs(`{"tool_input":{"session_id":"s1"},"session_id":"missing"}`, "a nested s1 before a top-level unknown id");
    runs(JSON.stringify({ session_id: 123, cwd: "/" }), "a non-string session_id");
    runs(JSON.stringify({ session_id: ["s1"], cwd: "/" }), "an array session_id");
    runs(JSON.stringify({ session_id: "bad id!", cwd: "/" }), "an id with bad characters");
    runs(`{"session_id":"s1\\"x","cwd":"/"}`, "an id with an escaped quote");
    runs(`{"session_id":"`, "an id with no closing quote");
    runs(`{"session_id":""}`, "an empty id");
    runs("", "no input");
    // Marker files: missing, moved, half missing, another shape.
    runs(JSON.stringify({ session_id: "nomarker" }), "a missing marker");
    pair("halfmissing", "100-0", null);
    runs(JSON.stringify({ session_id: "halfmissing" }), "a missing last");
    runs(JSON.stringify({ session_id: "moved" }), "a moved marker");
    skip(JSON.stringify({ session_id: "nl" }), "a marker with a trailing newline equal after cat");
    // Multi-line JSON: read to its end, scanned (or matched) as today, and handed to the full hook intact.
    skip(`{\n  "cwd": "/",\n  "session_id": "other"\n}\n`, "multi-line JSON");
    skip(`{"session_id":"other",\n"cwd":"/"}`, "multi-line JSON with session_id first");
    runs(`{\n  "session_id": "moved",\n  "tool_response": "a\\nb"\n}\n\n`, "multi-line JSON whose marker moved");
    runs(`{"session_id":"moved"}\n\n\n`, "one line followed by blank lines");
  }
});

// Review medium 2: every other way a mailbox gains unread mail must also bump the marker.
test("T342: rename and owner forward bump the fast-path markers", t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-t342-m2-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const n = new MbxNode(home, { host: "alpha" });
  t.after(() => n.close());
  n.bindSession({ agent: "renamer", cli: "claude", session_id: "rn-1", pid: process.pid });
  const markerFile = join(n.home, "posttool/claude-rn-1.marker");
  const first = readFileSync(markerFile, "utf8");
  sendLeased(n, { from: "boss", to: ["renamer"], subject: "hi", body: "b" });
  const afterSend = readFileSync(markerFile, "utf8");
  assert.notEqual(afterSend, first);
  n.addAlias("renamer", "renamed", process.pid);
  assert.notEqual(readFileSync(markerFile, "utf8"), afterSend, "a rename bumps the marker under the new name");

  // owner forward: unread mail moving to a mailbox whose claude session is bound bumps its marker
  const home2 = mkdtempSync(join(tmpdir(), "mbx-t342-fwd-"));
  t.after(() => rmSync(home2, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  createOwnerKey(home2, "test-only-passphrase");
  const n2 = new MbxNode(home2, { host: "alpha" });
  t.after(() => n2.close());
  const owner2 = unlockOwnerKey(home2, "test-only-passphrase");
  n2.registerAgent("orbit-lead"); n2.registerAgent("orbit-mcp-0123456789abcdef");
  n2.bindSession({ agent: "orbit-lead", cli: "claude", session_id: "fwd-1", pid: process.pid });
  const fwdMarker = join(home2, "posttool/claude-fwd-1.marker");
  const fwdBefore = readFileSync(fwdMarker, "utf8");
  sendLeased(n2, { from: "boss", to: ["orbit-mcp-0123456789abcdef"], subject: "one", body: "1" });
  const payload = buildForward(n2, "orbit-mcp-0123456789abcdef", "orbit-lead");
  applyForward(n2, { payload, sig: signData(owner2.privateKey, canonical(payload)) });
  assert.notEqual(readFileSync(fwdMarker, "utf8"), fwdBefore, "an owner forward bumps the target's marker");
});

test("unleased hooks neither rebind legacy sessions nor reveal mailbox counts", t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-hook-legacy-")), n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  n.bindSession({ agent: "builder", cli: "kimi", session_id: "legacy", pid: process.pid });
  sendLeased(n, { from: "sender", to: ["builder"], subject: "private", body: "private" });
  const before = n.store.db.prepare("SELECT * FROM sessions").all();
  for (const event of ["prompt", "stop", "session-start"]) {
    const r = spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "hook", event, "--cli", "kimi"], {
      input: JSON.stringify({ session_id: "legacy" }), encoding: "utf8", env: { ...process.env, MBX_HOME: home, AGENTMBX_DEV: "1" } });
    assert.equal(r.status, 0, r.stderr); assert.doesNotMatch(r.stdout, /builder|1 unread|private/);
  }
  assert.deepEqual(n.store.db.prepare("SELECT * FROM sessions").all(), before);
});

test("hosted Kimi does not bootstrap an unknown thread from a provisional parent, even without a server token", async t => {
  const { n, run, send } = await holder(t, "kimi");
  send();
  const kimiHome = join(n.home, "kimi-fixture");
  mkdirSync(join(kimiHome, "server/instances"), { recursive: true });
  writeFileSync(join(kimiHome, "server/instances/test.json"), JSON.stringify({ pid: process.pid, port: 12345 }));
  const before = n.store.db.prepare("SELECT * FROM sessions").all();
  const r = run("prompt", "unknown-hosted-session", "kimi", { KIMI_CODE_HOME: kimiHome });
  assert.equal(r.status, 0, r.stderr); assert.doesNotMatch(r.stdout, /\d+ unread|PRIVATE|SECRET|You are/, "at most the generic identity guidance");
  assert.deepEqual(n.store.db.prepare("SELECT * FROM sessions").all(), before);
});

for (const cli of ["claude", "codex", "kimi", "opencode"]) test(`${cli} refuses malformed and provisional hook IDs without changing bindings`, async t => {
  const { n, run, send } = await holder(t, cli);
  send();
  const controls = n.store.db.prepare("SELECT v FROM kv WHERE k GLOB 'identity-control:*'").all().map(r => JSON.parse(r.v as string));
  const provisional = controls.find(d => d.session_id.startsWith("mcp-"))?.session_id ?? "mcp-12345";
  for (const sid of [" real-hook-session", "real-hook-session ", "bad\nline", "bad\u0000id", "bad\u007fid", "bad\u0085id", "x".repeat(301), provisional]) {
    const before = n.store.db.prepare("SELECT * FROM sessions").all();
    for (const event of ["prompt", "post-tool", "stop", "session-start"]) {
      const r = run(event, sid); assert.equal(r.status, 0, r.stderr);
      assert.doesNotMatch(r.stdout, /[0-9]+ unread|PRIVATE|SECRET|autonomous/);
      assert.deepEqual(n.store.db.prepare("SELECT * FROM sessions").all(), before);
    }
  }
});

test("session-start asks cleo for the task without holding the store's write lock (T1156)", async t => {
  const { n, sid, run } = await holder(t, "claude"), dir = mkdtempSync(join(tmpdir(), "mbx-fake-cleo-")), out = join(dir, "lock");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(run("prompt").status, 0);
  // This cleo writes to the same store without waiting, which fails while the hook holds the write lock. On its second run the
  // mailbox passes to a new lease under the same session id while cleo is still answering.
  writeFileSync(join(dir, "cleo"), `#!${process.execPath}
const db = new (require("node:sqlite").DatabaseSync)(${JSON.stringify(join(n.home, "mbx.db"))}, { timeout: 0 });
let lock = "free"; try { db.exec("BEGIN IMMEDIATE; ROLLBACK"); } catch { lock = "held"; }
if (require("node:fs").existsSync(${JSON.stringify(out)})) {
  db.exec("UPDATE identity_leases SET token='successor'; UPDATE sessions SET task='T7', lane='theirs'");
}
require("node:fs").writeFileSync(${JSON.stringify(out)}, lock);
console.log(JSON.stringify({ data: { currentTask: { id: "T1156" } } }));
`, { mode: 0o755 });
  const r = run("session-start", sid, "claude", { PATH: `${dir}:${process.env.PATH}`, CLEO_TASK_ID: "" }); assert.equal(r.status, 0, r.stderr);
  assert.equal(readFileSync(out, "utf8"), "free");
  assert.equal(n.store.db.prepare("SELECT task FROM sessions WHERE cli='claude' AND session_id=?").get(sid)?.task, "T1156");
  const lost = run("session-start", sid, "claude", { PATH: `${dir}:${process.env.PATH}`, CLEO_TASK_ID: "" }); assert.equal(lost.status, 0, lost.stderr);
  assert.deepEqual({ ...n.store.db.prepare("SELECT task,lane FROM sessions WHERE cli='claude' AND session_id=?").get(sid) }, { task: "T7", lane: "theirs" });
});

test("Claude clear changes only the session alias of one current holder", async t => {
  const { n, call, agent, sid: originalSid, run, send } = await holder(t, "claude");
  send(); assert.match(run("prompt").stdout, /1 unread/);
  const original = n.sessionsFor(agent)[0];
  const lease = n.store.db.prepare("SELECT * FROM identity_leases WHERE name=?").get(agent);
  for (const sid of ["after-clear-1", "after-clear-2", originalSid]) {
    const r = run("session-start", sid); assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /1 unread/);
    const rows = n.sessionsFor(agent); assert.equal(rows.length, 1); assert.equal(rows[0].session_id, sid);
    assert.equal(rows[0].session_key, original.session_key); assert.equal(rows[0].channel, original.channel);
    assert.equal(n.store.db.prepare("SELECT token FROM identity_leases WHERE name=?").get(agent)?.token, lease?.token);
    const prompted = run("prompt", sid);
    if (sid === originalSid) assert.equal(prompted.stdout, "", "this session already named that unread id");
    else assert.match(prompted.stdout, /1 unread/);
    assert.notEqual((await call("mbx_inbox")).isError, true);
  }
  await call("mbx_identity", { action: "release" });
  assert.equal(run("prompt", "after-release").stdout, ""); assert.equal(n.sessionsFor(agent).length, 0);
});

test("Claude new session refuses two MCP holders sharing a parent", async t => {
  const { n, agent, run, send } = await holder(t, "claude");
  send(); assert.match(run("prompt").stdout, /1 unread/);
  const other = new Client({ name: "second-hook-holder", version: "1" });
  t.after(() => other.close());
  await other.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"],
    env: { ...process.env, MBX_HOME: n.home, MBX_AGENT: "other", MBX_CLI: "claude", AGENTMBX_DEV: "1" } as Record<string,string> }));
  await other.callTool({ name: "mbx_whoami", arguments: {} });
  const before = n.store.db.prepare("SELECT * FROM sessions").all();
  const r = run("prompt", "new-ambiguous-session"); assert.equal(r.status, 0, r.stderr); assert.equal(r.stdout, "");
  assert.deepEqual(n.store.db.prepare("SELECT * FROM sessions").all(), before);
  assert.equal(n.unreadCount(agent), 1);
});

for (const cli of ["claude", "codex", "kimi"]) test(`${cli} Stop honors a directly signed owner request without a broad policy`, async t => {
  const { n, agent, run } = await holder(t, cli);
  assert.equal(run("prompt").status, 0);
  n.store.db.prepare("DELETE FROM policies").run();
  const owner = unlockOwnerKey(n.home, "test-only-passphrase");
  await n.sendAsOwner({ from: "owner", to: [agent], subject: "owner task", body: "signed instruction", kind: "request" },
    async payload => ({ sig: signData(owner.privateKey, payload) }));
  const r = run("stop");
  if (cli === "kimi") { assert.equal(r.status, 2); assert.match(r.stderr, /Before stopping/); }
  else { assert.equal(r.status, 0, r.stderr); assert.equal(JSON.parse(r.stdout).decision, "block"); }
});

test("Claude /clear with a real session file: the hook rebinds the holder to the new id; a forged id is refused (T309)", async t => {
  // Claude writes ~/.claude/sessions/<pid>.json before it starts MCP servers, so the holder's lease carries the real id
  // (not a provisional mcp- id). /clear rewrites that file while the same process and MCP server live on.
  const home = mkdtempSync(join(tmpdir(), "mbx-clear-")), fakeHome = mkdtempSync(join(tmpdir(), "mbx-clear-home-"));
  const n = new MbxNode(home, { host: "alpha" });
  const client = new Client({ name: "clear-test", version: "1" });
  t.after(async () => { await client.close(); n.close(); for (const d of [home, fakeHome]) rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const sessions = join(fakeHome, ".claude/sessions"); mkdirSync(sessions, { recursive: true });
  const write = (sid: string) => writeFileSync(join(sessions, `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: sid }));
  write("real-before-clear");
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"],
    env: { ...process.env, HOME: fakeHome, MBX_HOME: home, MBX_AGENT: "builder", MBX_CLI: "claude", AGENTMBX_DEV: "1" } as Record<string,string> }));
  assert.equal(((await client.callTool({ name: "mbx_whoami", arguments: {} })).structuredContent as { agent: string }).agent, "builder");
  assert.equal(n.store.db.prepare("SELECT session_id FROM identity_leases WHERE name='builder'").get()?.session_id, "real-before-clear");
  sendLeased(n, { from: "sender", to: ["builder"], subject: "s", body: "b", kind: "request" });
  const run = (event: string, sid: string) => spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "hook", event, "--cli", "claude"],
    { input: JSON.stringify({ session_id: sid, cwd: process.cwd() }), encoding: "utf8", timeout: 10_000,
      env: { ...process.env, HOME: fakeHome, MBX_HOME: home, MBX_AGENT: "unrelated", AGENTMBX_DEV: "1" } });
  assert.match(run("prompt", "real-before-clear").stdout, /1 unread/);
  write("after-clear");
  const r = run("session-start", "after-clear"); assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /You are builder@alpha/); assert.match(r.stdout, /1 unread/);
  assert.match(r.stdout, /not caught up on; call mbx_catchup/, "T185: the real /clear rebind carries the resume notice");
  assert.deepEqual(n.sessionsFor("builder").map((s) => s.session_id), ["after-clear"]);
  assert.match(run("prompt", "after-clear").stdout, /1 unread/);
  // A session id the provider's own file does not name never rebinds the holder.
  const forged = run("prompt", "someone-else"); assert.equal(forged.status, 0, forged.stderr); assert.doesNotMatch(forged.stdout, /unread/); assert.doesNotMatch(forged.stdout, /not caught up on/);
  assert.deepEqual(n.sessionsFor("builder").map((s) => s.session_id), ["after-clear"]);
  assert.notEqual((await client.callTool({ name: "mbx_inbox", arguments: {} })).isError, true);
});

test("lean notices: a wake prompt adds no second notice, and the policy recap is sent once per session", async t => {
  const { n, agent, run, send } = await holder(t, "claude");
  send();
  const first = run("prompt", "real-hook-session", "claude", {}, { prompt: "please continue" });
  assert.match(first.stdout, /1 unread · policies \(separate grants; mbx_read header decides\): autonomous/);
  const second = run("prompt", "real-hook-session", "claude", {}, { prompt: "and now?" });
  assert.equal(second.stdout, "", "the same unread id is not named on the next prompt");
  const wake = run("prompt", "real-hook-session", "claude", {}, { prompt: `[mbx] 1 new message(s) for ${agent} from sender@alpha [local] (ids X). mbx_read, reply, ack.` });
  assert.doesNotMatch(wake.stdout, /\[mbx\] \d+ unread/, "the wake prompt is the notice");
  const afterWake = run("prompt", "real-hook-session", "claude", {}, { prompt: "still the same mail" });
  assert.equal(afterWake.stdout, "", "a wake prompt records the unread ids, so the next prompt does not repeat them");
  send();
  const third = run("prompt", "real-hook-session", "claude", {}, { prompt: "new mail" });
  assert.match(third.stdout, /2 unread/);
  assert.doesNotMatch(third.stdout, /Policies/, "recap only once per session");
  void n;
});

// ---- T185: Claude SessionStart carries the bounded resume notice (spec t184-provider-resume-adapters, Claude section) ----
const additional = (stdout: string): string => stdout ? (JSON.parse(stdout) as { hookSpecificOutput: { additionalContext: string } }).hookSpecificOutput.additionalContext : "";
const hinted = (s: string) => (s.match(/not caught up on; call mbx_catchup/g) ?? []).length;
const FORK_FALLBACK = "[mbx] This conversation is a fork. Call mbx_whoami. If it shows agent: null, claim only the mailbox name you were given with mbx_identity, and only if it is free. Then call mbx_catchup.";

test("T185: every Claude SessionStart source but fork is an entry with one bounded notice; prompts after it add none; nothing moves", async t => {
  const { n, agent, run, send } = await holder(t, "claude");
  send();
  const state = () => JSON.stringify([n.store.db.prepare("SELECT msg_id,agent,state FROM deliveries ORDER BY msg_id").all(),
    n.store.get(`catchup:${agent}`), n.store.db.prepare("SELECT name,cli,session_id,released_at,token FROM identity_leases ORDER BY name").all()]);
  const start = (sid: string, source: string) => {
    const r = run("session-start", sid, "claude", {}, { source });
    assert.equal(r.status, 0, r.stderr);
    assert.equal((JSON.parse(r.stdout) as { hookSpecificOutput: { hookEventName: string } }).hookSpecificOutput.hookEventName, "SessionStart");
    return additional(r.stdout);
  };
  const prompt = (sid: string) => additional(run("prompt", sid, "claude", {}, { prompt: "go on" }).stdout);
  assert.match(prompt("first"), /1 unread/); // binds the holder's real id; the first prompt of that entry carries the notice
  const before = state();
  const s1 = start("first", "startup");
  assert.equal((s1.match(/\[mbx\] You are builder@alpha \(role: /g) ?? []).length, 1, "the identity line once, not twice (C4)");
  assert.equal(hinted(s1), 1); assert.match(s1, /\[mbx\] 1 open thread\(s\) with unacked mail\./);
  assert.doesNotMatch(s1, /PRIVATE SUBJECT|SECRET BODY/, "counts only");
  const notice = s1.split("\n").filter(l => /You are builder@alpha \(|not caught up on|open thread/.test(l)).join("\n");
  assert.ok(notice.length <= RESUME_NOTICE_MAX_CHARS && notice.split("\n").length <= RESUME_NOTICE_MAX_LINES, notice);
  assert.equal(hinted(prompt("first")), 0, "the SessionStart was the entry: the next prompt adds no notice");
  assert.equal(hinted(start("after-clear", "clear")), 1, "/clear: the hook is the only channel for the hint");
  assert.equal(hinted(prompt("after-clear")), 0);
  assert.equal(hinted(start("after-clear", "compact")), 1, "compaction on an unchanged id still gets the notice (C1)");
  assert.equal(hinted(prompt("after-clear")), 0);
  assert.equal(hinted(start("first", "resume")), 1, "/resume back to an earlier conversation");
  const fork = start("forked", "fork");
  assert.equal(fork, FORK_FALLBACK, "fork prints silence plus the MCP fallback");
  assert.equal(hinted(fork), 0);
  assert.doesNotMatch(fork, /You are |takeover/i);
  assert.equal(hinted(prompt("forked")), 0, "and none is deferred to its first prompt");
  assert.equal(state(), before, "no delivery state, checkpoint or lease moved");
});

test("T185: a Claude fork leaves the parent session row and prints the MCP fallback", async t => {
  const { n, run } = await holder(t, "claude");
  assert.equal(run("prompt", "parent", "claude", {}, { prompt: "bind the parent" }).status, 0);
  const rows = () => n.store.db.prepare("SELECT agent,cli,session_id,pid,session_key FROM sessions ORDER BY cli,session_id").all() as { agent: string; cli: string; session_id: string; pid: number | null; session_key: string | null }[];
  const leases = () => n.store.db.prepare("SELECT name,cli,session_id,released_at,token FROM identity_leases ORDER BY name").all();
  const before = rows(), leaseBefore = leases();
  assert.deepEqual(before.map((r) => r.session_id), ["parent"]);
  const r = run("session-start", "child", "claude", {}, { source: "fork" });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(rows(), before, "fork leaves the sessions table and the parent row untouched");
  assert.deepEqual(leases(), leaseBefore);
  const context = additional(r.stdout);
  assert.equal(context, FORK_FALLBACK);
  assert.equal(hinted(context), 0);
  assert.doesNotMatch(context, /You are |takeover/i);
  assert.equal(hinted(additional(run("prompt", "child", "claude", {}, { prompt: "go on" }).stdout)), 0);
});

test("T185: a Claude SessionStart held live by another session names that holder and does not suggest takeover", t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-t185-busy-"));
  const n = new MbxNode(home, { host: "alpha" });
  const holderProc = spawn("sleep", ["600"], { stdio: "ignore" });
  t.after(() => { holderProc.kill("SIGKILL"); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  assert.ok(holderProc.pid);
  bindWakeLease(n, { agent: "builder", cli: "claude", session_id: "holder-session", pid: holderProc.pid });
  n.keepName("claude", "busy-session", "builder");
  sendLeased(n, { from: "sender", to: ["builder"], subject: "PRIVATE SUBJECT", body: "SECRET BODY", kind: "request" });
  const rows = () => n.store.db.prepare("SELECT agent,cli,session_id,pid,session_key FROM sessions ORDER BY cli,session_id").all();
  const leases = () => n.store.db.prepare("SELECT name,cli,session_id,released_at,token FROM identity_leases ORDER BY name").all();
  const deliveries = () => n.store.db.prepare("SELECT msg_id,agent,state FROM deliveries ORDER BY msg_id").all();
  const before = { rows: rows(), leases: leases(), deliveries: deliveries() };
  const r = spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "hook", "session-start", "--cli", "claude"], {
    input: JSON.stringify({ session_id: "busy-session", cwd: process.cwd(), source: "startup" }), encoding: "utf8", timeout: 10_000,
    env: { ...process.env, MBX_HOME: home, MBX_AGENT: "unrelated", AGENTMBX_DEV: "1" },
  });
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual({ rows: rows(), leases: leases(), deliveries: deliveries() }, before);
  const context = additional(r.stdout);
  assert.match(context, /held by live claude session holder-session/);
  assert.doesNotMatch(context, /takeover/i);
  assert.equal(hinted(context), 0);
  assert.doesNotMatch(context, /You are |PRIVATE SUBJECT|SECRET BODY|no mailbox identity yet/);
});

test("T185: an unbound Claude SessionStart defers the notice to the first bound prompt, once; Codex SessionStart is unchanged", async t => {
  const { n, call, agent, run, send } = await holder(t, "claude");
  send();
  await call("mbx_identity", { action: "release" });
  const unbound = additional(run("session-start", "later", "claude", {}, { source: "startup" }).stdout);
  assert.equal(hinted(unbound), 0); assert.doesNotMatch(unbound, /You are builder/);
  assert.equal(n.store.db.prepare("SELECT COUNT(*) n FROM kv WHERE k LIKE 'resume-entry:%'").get()!.n, 0, "no entry recorded while unbound");
  await call("mbx_identity", { action: "claim", name: agent });
  const first = additional(run("prompt", "later", "claude", {}, { prompt: "hi" }).stdout);
  assert.equal(hinted(first), 1, "deferred to the first bound prompt"); assert.match(first, /1 unread/);
  assert.equal(hinted(additional(run("prompt", "later", "claude", {}, { prompt: "again" }).stdout)), 0);
  const codex = await holder(t, "codex"); codex.send();
  const cx = additional(codex.run("session-start", codex.sid, "codex", {}, { source: "resume" }).stdout);
  assert.match(cx, /You are builder@alpha/); assert.equal(hinted(cx), 1, "Codex SessionStart carries T186's notice");
});
