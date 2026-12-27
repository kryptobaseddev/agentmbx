// agentmbx/core: the built library (dist/core.js) works end to end from a separate process, the way CLEO imports it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";

const CORE = pathToFileURL(resolve("dist/core.js")).href;

/** Run a script against dist/core.js in a fresh node process (no TypeScript loader involved: plain built JS). */
const run = (home: string, script: string, arg: unknown = null) => {
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import * as core from ${JSON.stringify(CORE)};
    const arg = JSON.parse(process.argv[1]);
    try { const out = await (async () => { ${script} })(); console.log(JSON.stringify(out ?? null)); }
    catch (e) { console.log(JSON.stringify({ error: { code: e.code ?? null, message: e.message, exit: core.exitCodeFor(e), exitCode: e.exitCode ?? null, mbx: e instanceof core.MbxError, is: core.isMbxError(e),
      cause: e.cause ? { name: e.cause.name ?? null, code: e.cause.code ?? null, message: e.cause.message ?? null } : null, id: e.id ?? null, attempts: e.attempts ?? null, retryable: e.retryable ?? null } })); }
  `, JSON.stringify(arg)], { encoding: "utf8", timeout: 20_000, env: { ...process.env, MBX_HOME: home, AGENTMBX_DEV: "1", MBX_NO_UPDATE_CHECK: "1" } });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout.trim().split("\n").at(-1)!);
};

test("package.json exports agentmbx and agentmbx/core with types", () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8"));
  assert.equal(pkg.main, "./dist/core.js");
  assert.equal(pkg.types, "./dist/types/core.d.ts");
  assert.deepEqual(pkg.exports["./core"], { types: "./dist/types/core.d.ts", default: "./dist/core.js" });
  assert.deepEqual(pkg.exports["."], pkg.exports["./core"]);
  assert.match(readFileSync("dist/types/core.d.ts", "utf8"), /export declare function sendMessage/);
  assert.equal(pkg.bin.agentmbx, "bin/agentmbx.js", "the CLI entry is unchanged");
});

test("built core and CLI work without loading the MCP server SDK (T919)", () => {
  // Observe the actual vendored modules, not the import syntax in the source.
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { registerHooks } from "node:module";
    const loaded = new Set();
    registerHooks({ load(url, context, next) {
      if (url.includes("/vendor/modelcontextprotocol-sdk-server-")) loaded.add(url);
      return next(url, context);
    } });
    const core = await import("./dist/core.js");
    assert.equal(core.exitCodeFor({ code: "NOT_FOUND" }), 3);
    assert.deepEqual([...loaded], []);
    const cli = await import("./dist/cli.js");
    await cli.main(["--version"]);
    assert.deepEqual([...loaded], []);
    // A missing vendor build or a broken probe must not give us a free pass.
    await import("./dist/vendor/modelcontextprotocol-sdk-server-mcp.js");
    await import("./dist/vendor/modelcontextprotocol-sdk-server-stdio.js");
    assert.equal(loaded.size, 2);
  `], { encoding: "utf8", timeout: 20_000, env: { ...process.env, MBX_NO_UPDATE_CHECK: "1" } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /agentmbx \d+\./);
});

test("dist/core.js: send (lease-free and idempotent), inbox, read and ack under a real MCP lease", async t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-core-export-")), node = new MbxNode(home, { host: "alpha" });
  const client = new Client({ name: "claude", version: "test" });
  t.after(async () => { await client.close(); node.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  node.registerAgent("reader", { role: "lead" });
  // status needs no lease
  const st = run(home, "const n = core.openNode(); try { return core.status(n); } finally { n.close(); }");
  assert.equal(st.host, "alpha"); assert.match(st.version, /^\d+\.\d+\.\d+/);

  // a lease-free sender: unverified, gets a receipt token, and the same idempotency key sends once
  const send = "const m = core.openMailbox({ as: 'cleo-worker' }); try { return m.send({ to: arg.to, subject: 'core export', body: 'hello from dist/core.js T951', kind: 'request', needsReply: true, idempotencyKey: 'k-1' }); } finally { m.close(); }";
  const first = run(home, send, { to: 'reader' });
  assert.equal(first.error, undefined, JSON.stringify(first.error));
  assert.equal(first.duplicate, false); assert.equal(first.unverified, true);
  assert.match(first.receipt_token, /^rt_/);
  assert.ok(first.warnings.some((w: string) => w.startsWith("unverified-sender")));
  const again = run(home, send, { to: 'reader' });
  assert.equal(again.duplicate, true); assert.equal(again.id, first.id, "the same key answers with the original id");
  assert.equal(node.store.db.prepare("SELECT COUNT(*) AS n FROM messages WHERE subject='core export'").get()!.n, 1, "sent exactly once");

  // now the reader's MCP session holds its lease
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"],
    env: { ...process.env, MBX_HOME: home, MBX_AGENT: "reader", MBX_CLI: "claude", AGENTMBX_DEV: "1" } as Record<string, string> }));
  const me = (await client.callTool({ name: "mbx_whoami", arguments: {} })).structuredContent as { agent: string };
  const sid = node.store.db.prepare("SELECT session_id FROM sessions WHERE agent=? AND session_key IS NOT NULL").get(me.agent)!.session_id as string;
  const sel = { cli: "claude", session: sid, as: me.agent };

  // the recipient reads through its lease: inbox, read (marks read), ack
  const inbox = run(home, "const m = core.openMailbox(arg); try { return m.inbox(); } finally { m.close(); }", sel);
  assert.deepEqual(inbox.map((x: { id: string }) => x.id), [first.id]);
  assert.deepEqual(inbox[0].task_refs, ["T951"]);
  assert.equal(inbox[0].from, "cleo-worker@alpha"); assert.equal(inbox[0].kind, "request"); assert.equal(inbox[0].needs_reply, true);
  const read = run(home, "const m = core.openMailbox(arg); try { return m.read(arg.id); } finally { m.close(); }", { ...sel, id: first.id });
  assert.equal(read.id, first.id); assert.match(read.text, /hello from dist\/core\.js/);
  const ack = run(home, "const m = core.openMailbox(arg); try { return m.ack(arg.id, { note: 'done' }); } finally { m.close(); }", { ...sel, id: first.id });
  assert.deepEqual(ack.acked.length, 1); assert.deepEqual(ack.failed, []);
  assert.deepEqual(run(home, "const m = core.openMailbox(arg); try { return m.inbox(); } finally { m.close(); }", sel), [], "acked mail leaves the inbox");

  // errors keep the CLI's codes: no lease for another session's mailbox, usage errors exit 2
  const denied = run(home, "const m = core.openMailbox({ as: 'someone-else', cli: 'claude', session: arg }); try { return m.inbox(); } finally { m.close(); }", sid);
  assert.ok(denied.error, "reading a mailbox this caller does not hold is refused");
  const usage = run(home, "const n = core.openNode(); try { return core.sendMessage(n, { as: 'x', to: [], subject: 's' }); } finally { n.close(); }");
  assert.equal(usage.error.code, "USAGE_ERROR"); assert.equal(usage.error.exit, 2);
  const unknown = run(home, "const n = core.openNode(); try { return core.sendMessage(n, { as: 'x', to: 'nobody-here', subject: 's' }); } finally { n.close(); }");
  assert.ok(unknown.error, "a typo recipient is refused like the CLI (T205)");
});

test("openNode on an uninitialized home fails with NOT_FOUND (exit 3) instead of creating a store", () => {
  const home = mkdtempSync(join(tmpdir(), "mbx-core-empty-"));
  try {
    const r = run(home, "return core.openNode();");
    assert.equal(r.error.code, "NOT_FOUND"); assert.equal(r.error.exit, 3);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("every public core call throws MbxError with the original code, cause and the CLI's exit code", async t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-core-errors-")), node = new MbxNode(home, { host: "alpha" });
  const client = new Client({ name: "claude", version: "test" });
  t.after(async () => { await client.close(); node.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  node.registerAgent("reader", { role: "lead" }); node.registerAgent("sender", { role: "dev" });
  const check = (r: { error?: Record<string, unknown> }, code: string, exit: number) => {
    assert.ok(r.error, "expected an error");
    assert.equal(r.error!.mbx, true, "instanceof MbxError"); assert.equal(r.error!.is, true, "isMbxError");
    assert.equal(r.error!.code, code); assert.equal(r.error!.exit, exit); assert.equal(r.error!.exitCode, exit);
    assert.ok(r.error!.cause, "the original error is kept as cause");
  };
  // usage: exit 2
  check(run(home, "const n = core.openNode(); try { return core.sendMessage(n, { as: 'sender', to: [], subject: 's' }); } finally { n.close(); }"), "USAGE_ERROR", 2);
  // unknown recipient (T205): exit 1, as the CLI
  check(run(home, "const n = core.openNode(); try { return core.sendMessage(n, { as: 'sender', to: 'nobody-here', subject: 's' }); } finally { n.close(); }"), "UNKNOWN_RECIPIENT", 1);
  // no caller lease on a read, and an explicit session that holds nothing: IDENTITY_* refusals exit 1, as the CLI
  const noLease = run(home, "const m = core.openMailbox({ as: 'reader' }); try { return m.inbox(); } finally { m.close(); }");
  assert.ok(noLease.error); assert.match(String(noLease.error.code), /^IDENTITY_/); check(noLease, String(noLease.error.code), 1);
  const badSession = run(home, "const m = core.openMailbox({ as: 'reader', cli: 'claude', session: 'no-such-session' }); try { return m.read('x'); } finally { m.close(); }");
  assert.ok(badSession.error); assert.match(String(badSession.error.code), /^IDENTITY_/); check(badSession, String(badSession.error.code), 1);
  // a real lease, then a read of a missing message
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [resolve("bin/agentmbx.js"), "mcp"],
    env: { ...process.env, MBX_HOME: home, MBX_AGENT: "reader", MBX_CLI: "claude", AGENTMBX_DEV: "1" } as Record<string, string> }));
  const me = (await client.callTool({ name: "mbx_whoami", arguments: {} })).structuredContent as { agent: string };
  const sid = node.store.db.prepare("SELECT session_id FROM sessions WHERE agent=? AND session_key IS NOT NULL").get(me.agent)!.session_id as string;
  const sel = { cli: "claude", session: sid, as: me.agent };
  const missing = run(home, "const m = core.openMailbox(arg); try { return m.read('01NOSUCHMESSAGE0000000000'); } finally { m.close(); }", sel);
  assert.ok(missing.error, "reading a missing message fails"); assert.equal(missing.error.mbx, true);
  // Use the held lease so the send reaches the write lock even when opening the store needs no writes.
  const busy = run(home, [
    "const { DatabaseSync } = await import('node:sqlite');",
    "process.env.MBX_BUSY_DEADLINE_MS = '300';",
    "const other = new DatabaseSync(arg.home + '/mbx.db'); other.exec('PRAGMA busy_timeout=0; BEGIN IMMEDIATE');",
    "const n = core.openNode();",
    "try { return core.sendMessage(n, { ...arg.sel, to: 'sender', subject: 'busy', body: 'x' }); } finally { n.close(); other.exec('ROLLBACK'); other.close(); }",
  ].join("\n"), { home, sel });
  check(busy, "STORE_BUSY", 5); assert.equal(busy.error.retryable, true); assert.equal(typeof busy.error.attempts, "number");
  assert.equal(node.store.db.prepare("SELECT count(*) n FROM messages WHERE subject='busy'").get()!.n, 0);
  // IDEMPOTENT_DUPLICATE is answered as a duplicate result, never thrown; the mapping still gives the CLI's exit 1
  const map = run(home, [
    "return { dup: core.exitCodeFor(Object.assign(new Error('d'), { code: 'IDEMPOTENT_DUPLICATE' })), ident: core.exitCodeFor(Object.assign(new Error('i'), { code: 'IDENTITY_NO_CALLER_LEASE' })),",
    "  unknown: core.exitCodeFor(Object.assign(new Error('u'), { code: 'UNKNOWN_RECIPIENT' })), busy: core.exitCodeFor(Object.assign(new Error('database is locked'), { code: 'ERR_SQLITE_ERROR', errcode: 5 })),",
    "  conv: (() => { const m = core.toMbxError(Object.assign(new Error('already sent as X'), { code: 'IDEMPOTENT_DUPLICATE', id: 'X' })); return { mbx: m instanceof core.MbxError, code: m.code, exit: m.exitCode, id: m.id, cause: m.cause.message }; })() };",
  ].join("\n"));
  assert.deepEqual([map.dup, map.ident, map.unknown, map.busy], [1, 1, 1, 5]);
  assert.deepEqual(map.conv, { mbx: true, code: "IDEMPOTENT_DUPLICATE", exit: 1, id: "X", cause: "already sent as X" });
  // Mailbox methods go through the same boundary
  check(run(home, "const m = core.openMailbox({ as: 'sender' }); try { return m.send({ to: 'nobody-here', subject: 's' }); } finally { m.close(); }"), "UNKNOWN_RECIPIENT", 1);
});
