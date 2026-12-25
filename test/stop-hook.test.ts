// T923: the daemon answers the Claude Stop hook (MBXSTOP1) with the node hook's own decision, so identical store state gives
// identical output on both paths; anything it cannot vouch for answers `full` and the node hook runs.
import "./helpers/write-lock-guard.ts"; // T968: no process read under the store write lock
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { canonical, signData } from "../src/crypto.ts";
import { createOwnerKey, unlockOwnerKey } from "../src/owner.ts";
import { acceptSigned, makePolicy } from "../src/policy.ts";
import { MbxNode } from "../src/node.ts";
import { startMcpRelay, stopAnswer } from "../src/mcp-relay.ts";
import { launcherScript } from "../src/launcher.ts";
import { sendLeased } from "./helpers/leased-send.ts";
import { noteWatchReported, watchReportedKey } from "../src/wake.ts";

async function session(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "mbx-stop-hook-"));
  createOwnerKey(home, "test-only-passphrase");
  const n = new MbxNode(home, { host: "alpha" }), owner = unlockOwnerKey(home, "test-only-passphrase");
  const client = new Client({ name: "stop-hook-test", version: "1" });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"],
    env: { ...process.env, MBX_HOME: home, MBX_AGENT: "builder", MBX_CLI: "claude", AGENTMBX_DEV: "1" } as Record<string, string> }));
  t.after(async () => { await client.close(); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const agent = ((await client.callTool({ name: "mbx_whoami", arguments: {} })).structuredContent as { agent: string }).agent;
  const rec = makePolicy({ level: "autonomous", agents: [agent], hosts: ["alpha"], ownerPub: owner.publicKey });
  assert.equal(acceptSigned(n.store.db, { rec, sig: signData(owner.privateKey, canonical(rec)) }, "alpha"), null);
  const sid = "real-stop-session";
  const env = (): NodeJS.ProcessEnv => { const e: NodeJS.ProcessEnv = { ...process.env, MBX_HOME: home, MBX_AGENT: "unrelated", AGENTMBX_DEV: "1" }; delete e.MBX_STOP_DIGEST; return e; };
  const run = (event = "stop", cli = "claude") => spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "hook", event, "--cli", cli],
    { input: JSON.stringify({ session_id: sid, cwd: process.cwd(), prompt: "hello" }), encoding: "utf8", timeout: 20_000, env: env() });
  const line = (input: object, ppid = process.pid) => `MBXSTOP1 ${ppid} ${Buffer.from(JSON.stringify(input)).toString("base64")}`;
  /** The daemon's answer as the launcher prints it: "" for `ok`, the decoded output for `ok <b64>`; `full` stays "full". */
  const daemon = (input: object = { session_id: sid }, ppid = process.pid) => {
    const a = stopAnswer(n, line(input, ppid));
    return a === "ok\n" ? "" : a.startsWith("ok ") ? Buffer.from(a.slice(3).trim(), "base64").toString("utf8") : a.trim();
  };
  const send = () => sendLeased(n, { from: "boss", to: [agent], subject: "S", body: "B", kind: "request", needs_reply: true }).envelope.id;
  const forget = (k: string) => n.store.db.prepare("DELETE FROM kv WHERE k=?").run(k);
  assert.equal(run("prompt").status, 0); // the one-time entry through the full hook binds the session
  return { home, n, agent, sid, run, daemon, line, send, forget, env };
}

test("T923: the daemon's Stop answer matches the node hook for no mail, fresh mail and a due unanswered reminder", async t => {
  const { n, agent, sid, run, daemon, send, forget } = await session(t);
  // No mail: both say nothing.
  assert.equal(daemon(), "");
  const quiet = run(); assert.equal(quiet.status, 0, quiet.stderr); assert.equal(quiet.stdout, "");

  // Fresh live mail: the same block continuation, then the stopseen marker stops a repeat on either path.
  const id = send();
  const viaDaemon = daemon();
  assert.match(viaDaemon, /^\{"decision":"block","reason":"\[mbx\] 1 new: .* Before stopping: read, act, reply, ack\."\}\n$/);
  assert.ok(viaDaemon.includes(id));
  assert.equal(run().stdout, "", "the node hook sees the marker the daemon wrote");
  forget(`stopseen:claude:${sid}`); // the same store state again
  assert.equal(run().stdout, viaDaemon, "identical output for identical store state");
  assert.equal(daemon(), "", "the daemon sees the marker the node hook wrote");

  // Work mail read 31 min ago, unanswered: the reminder blocks once, then its throttle holds on both paths.
  n.store.db.prepare("UPDATE deliveries SET state='read', updated_at=? WHERE msg_id=? AND agent=?").run(new Date(Date.now() - 31 * 60_000).toISOString(), id, agent);
  const remind = daemon();
  assert.equal(remind, `${JSON.stringify({ decision: "block", reason: `[mbx] 1 unanswered: ${id} (mbx_reply, or mbx_ack did="...")` })}\n`);
  assert.equal(run().stdout, "", "throttled for the node hook");
  forget(`unanswered-nag:claude:${sid}:${agent}`);
  assert.equal(run().stdout, remind, "identical reminder for identical store state");
  assert.equal(daemon(), "", "throttled for the daemon");
});

test("T923: the daemon answers full for an unbound session, another provider pid and bad input", async t => {
  const { sid, daemon, n } = await session(t);
  assert.equal(daemon({ session_id: "never-bound" }), "full");
  assert.equal(daemon({ session_id: sid }, 999_999), "full", "another parent is not this session");
  assert.equal(daemon({ session_id: "bad id with spaces" }), "full");
  assert.equal(daemon({}), "full");
  for (const bad of ["MBXSTOP1 abc eyJ9", "MBXSTOP1 123", "MBXSTOP1 123 !!!", `MBXSTOP1 123 ${Buffer.from("[1]").toString("base64")}`, "MBXSTOP1 1 2 3",
    `MBXSTOP1 1 ${Buffer.from(JSON.stringify({ session_id: sid })).toString("base64")}`, `MBXHOOK1 ${process.pid} ${Buffer.from(JSON.stringify({ session_id: sid })).toString("base64")}`])
    assert.equal(stopAnswer(n, bad), "full\n", bad);
});

test("T923: the launcher sends MBXSTOP1 only for hook stop --cli claude, and falls back to node on full", async t => {
  const { home, n, sid, send, run, env } = await session(t);
  // Hermetic fallback: a stub "node" that exits 42 and a real entry file in the temp home, with PATH restricted to the system
  // tools, so a fallback can never reach an installed AgentMBX and is seen as exit 42.
  const stub = join(home, "stub-node"), entry = join(home, "stub-entry.js");
  writeFileSync(stub, "#!/bin/sh\ncat >/dev/null\nexit 42\n"); chmodSync(stub, 0o755); writeFileSync(entry, "");
  const script = launcherScript({ node: stub, entry }, "darwin");
  assert.match(script, /\[ "\$2" = stop \] && \[ -n "\$\{MBX_STOP_DIGEST:-\}" \] && _m=""/);
  assert.match(script, /claude:stop\) _m=MBXSTOP1 ;;/);
  const relay = startMcpRelay(n); t.after(() => relay.stop());
  for (let i = 0; i < 50 && !existsSync(join(home, "mcp.sock")); i++) await new Promise(r => setTimeout(r, 20));
  const sh = join(home, "launcher.sh");
  writeFileSync(sh, script);
  // async: the relay answers on this process's event loop, which a spawnSync would block
  const viaShell = (cli = "claude", input: object = { session_id: sid }, extra: NodeJS.ProcessEnv = {}) => new Promise<{ status: number | null; stdout: string }>((done) => {
    const c = spawn("sh", [sh, "hook", "stop", "--cli", cli], { env: { ...env(), PATH: "/usr/bin:/bin", ...extra } });
    let stdout = "";
    c.stdout!.on("data", (d) => { stdout += d; });
    c.on("close", (status) => done({ status, stdout }));
    c.stdin!.end(JSON.stringify(input));
  });
  assert.deepEqual(await viaShell(), { status: 0, stdout: "" }, "answered by the daemon, not the stub");
  send();
  const shown = await viaShell();
  assert.equal(shown.status, 0); assert.match(shown.stdout, /"decision":"block".*Before stopping/);
  assert.equal((await viaShell()).stdout, "", "the marker holds on the shell path too");
  send();
  for (const [cli, input, extra] of [["codex", { session_id: sid }, {}] /* T973: answered for codex, but this session is claude's */, ["claude", { session_id: "never-bound" }, {}], ["claude", { session_id: sid }, { MBX_STOP_DIGEST: "1" }],
    ["claude", { session_id: sid }, { MBX_HOOK_FASTPATH: "0" }]] as const)
    assert.equal((await viaShell(cli, input, extra)).status, 42, `${cli} ${JSON.stringify(input)} ${JSON.stringify(extra)}: falls through to the node hook (the stub)`);
  // Evidence, not a gate (machine-dependent): a bound Stop with nothing new, through the daemon vs the node hook.
  assert.match((await viaShell()).stdout, /Before stopping/); // consume the pending mail so both measure the quiet case
  const timed = async (f: () => unknown) => { const t0 = performance.now(); await f(); return performance.now() - t0; };
  const shellMs: number[] = [], nodeMs: number[] = [];
  for (let i = 0; i < 9; i++) { shellMs.push(await timed(() => viaShell())); nodeMs.push(await timed(() => run())); }
  const med = (xs: number[]) => xs.sort((a, b) => a - b)[4].toFixed(0);
  t.diagnostic(`T923 Stop hook, bound session, nothing new: daemon via sh+nc median ${med(shellMs)} ms (min ${Math.min(...shellMs).toFixed(0)}); node hook median ${med(nodeMs)} ms (min ${Math.min(...nodeMs).toFixed(0)})`);
});

test("T923: any daemon failure rolls the whole Stop decision back and answers full, so the node hook gives the clean output", { timeout: 120_000 }, async t => {
  const { home, n, agent, sid, run, daemon, send, forget } = await session(t);
  const snapshot = () => JSON.stringify([n.store.db.prepare("SELECT k,v FROM kv ORDER BY k").all(), n.store.db.prepare("SELECT count(*) c FROM wakes").get(),
    n.store.db.prepare("SELECT msg_id,state,updated_at FROM deliveries ORDER BY msg_id").all()]);
  /** Run the daemon with `inject` in place, expect full and an unchanged store, then the node hook must print `clean`. */
  const failsClean = (label: string, inject: () => () => void, clean: RegExp) => {
    const before = snapshot(), restore = inject();
    try { assert.equal(daemon(), "full", `${label}: answers full`); } finally { restore(); }
    assert.equal(snapshot(), before, `${label}: no marker, throttle, wake record or watch-reported entry moved`);
    const retry = run(); assert.equal(retry.status, 0, retry.stderr); assert.match(retry.stdout, clean, `${label}: the node fallback decides as on a clean store`);
  };
  const stub = <K extends "allowContinue">(obj: MbxNode, key: K, fn: MbxNode[K]) => { const orig = obj[key]; obj[key] = fn; return () => { obj[key] = orig; }; };
  const busy = () => { const e = new Error("database is locked"); (e as { code?: string }).code = "SQLITE_BUSY"; return e; };

  // 1. a busy store on the first write (an injected SQLITE_BUSY from store.set)
  const id1 = send(); noteWatchReported(n.store, agent, [id1]);
  failsClean("busy store.set", () => { const orig = n.store.set.bind(n.store); n.store.set = () => { throw busy(); }; return () => { n.store.set = orig; }; }, /Before stopping/);
  // 2. a late failure after fresh mail: reconcile and stopseen ran, then allowContinue throws
  const id2 = send(); noteWatchReported(n.store, agent, [id2]);
  assert.ok(n.store.get(watchReportedKey(agent))?.includes(id2));
  failsClean("allowContinue after fresh mail", () => stub(n, "allowContinue", () => { throw new Error("late failure"); }), new RegExp(id2));
  // 3. a late failure on the reminder path: the nag throttle was set, then allowContinue throws
  n.store.db.prepare("UPDATE deliveries SET state='read', updated_at=? WHERE agent=?").run(new Date(Date.now() - 31 * 60_000).toISOString(), agent);
  forget(`unanswered-nag:claude:${sid}:${agent}`);
  failsClean("allowContinue on the reminder", () => stub(n, "allowContinue", () => { throw new Error("late failure"); }), /unanswered/);
  // 4. a real write lock held by another connection: full, nothing moved; the node hook decides once the lock is gone
  forget(`unanswered-nag:claude:${sid}:${agent}`);
  const before = snapshot();
  const code = "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1]);d.exec('BEGIN IMMEDIATE');console.log('held');process.stdin.on('data',()=>{d.exec('COMMIT');process.exit(0)});setTimeout(()=>process.exit(0),60000);";
  const holder = spawn(process.execPath, ["-e", code, join(home, "mbx.db")], { stdio: ["pipe", "pipe", "inherit"] });
  await new Promise<void>(r => holder.stdout!.once("data", () => r()));
  try { assert.equal(daemon(), "full", "held write lock: answers full"); }
  finally { await new Promise<void>(r => { holder.once("close", () => r()); holder.stdin!.write("go\n"); }); }
  assert.equal(snapshot(), before, "held write lock: nothing moved");
  assert.match(run().stdout, /unanswered/, "held write lock: the node fallback decides as on a clean store");
});
