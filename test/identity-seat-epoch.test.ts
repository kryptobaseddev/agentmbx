// T1024/T1025: mbx_identity claim, release and mbx_whoami carry the project's lead seat epoch; claim and release fence on
// expected_epoch (LEAD_EPOCH_STALE) over MCP, the CLI and daemon RPC, and a successor claim takes a proven-gone holder's office
// at epoch+1 under balanced. Each release result shape (released, detached, co_use) is pinned here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { execFile } from "node:child_process";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { canonical, signData, ulid } from "../src/crypto.ts";
import { runRpcVerb } from "../src/daemon-rpc.ts";
import { inspectLeaseProcess } from "../src/identity-leases.ts";
import { GLOBAL_SCOPE, leadState, localLeadSeat, makeLeadMode, storeLeadMode } from "../src/lead-seat.ts";
import { MbxNode } from "../src/node.ts";
import { createOwnerKey, unlockOwnerKey } from "../src/owner.ts";
import { makeLead, storeLead } from "../src/project-ledger.ts";
import { resolveProject } from "../src/project-key.ts";
import { registerIdentity } from "../src/registry.ts";

const bin = join(import.meta.dirname, "../bin/agentmbx.js");
const DEAD = 2_000_000_000; // no such pid: the holder's process is gone

function fixture(t: { after: (fn: () => Promise<void>) => void }, cli: "claude" | "codex") {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mbx-seat-epoch-")));
  const home = join(root, "home"), project = join(root, "project");
  mkdirSync(project);
  const node = new MbxNode(home, { host: "alpha" });
  const clients: Client[] = [];
  t.after(async () => {
    for (const c of clients.reverse()) await c.close().catch(() => {});
    node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const metas = new Map<Client, Record<string, string>>();
  /** thread: a codex conversation id, so two clients are two sessions (not same-session co-users). */
  const connect = async (thread = "55555555-5555-4555-8555-555555555555") => {
    const env: Record<string, string> = { ...process.env, MBX_HOME: home, MBX_CLI: cli, AGENTMBX_DEV: "1", MBX_NO_DESKTOP: "1" } as Record<string, string>;
    for (const k of Object.keys(env)) if (k.startsWith("MBX_MCP_") || ["MBX_AGENT", "MBX_ROLE", "MBX_CHANNEL"].includes(k)) delete env[k];
    const c = new Client({ name: "seat-epoch", version: "test" });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], cwd: project, env }));
    clients.push(c);
    if (cli === "codex") metas.set(c, { threadId: thread });
    return c;
  };
  const call = (c: Client, name: string, args: Record<string, unknown> = {}) =>
    c.callTool({ name, arguments: args, ...(metas.has(c) ? { _meta: metas.get(c) } : {}) }, undefined, { timeout: 10_000 });
  return { node, home, project, connect, call };
}
type R = { isError?: boolean; structuredContent?: Record<string, unknown>; content: { text: string }[] };
const out = (r: unknown) => (r as R).structuredContent ?? {};
// Tool errors are message text; a seat refusal leads with its code.
const errCode = (r: unknown) => (r as R).isError ? /^([A-Z_]+):/.exec((r as R).content[0]!.text)?.[1] ?? (r as R).content[0]!.text : null;

const lease = (f: { node: MbxNode }, name: string) => ({ ...f.node.store.db.prepare("SELECT session_id, released_at FROM identity_leases WHERE name=?").get(name) }) as { session_id: string; released_at: number | null };

test("T1024 AC2/AC3/N1 + T1025: a successor takes a proven-gone holder's office at epoch+1; the old holder's late release is refused", async t => {
  const f = fixture(t, "codex");
  const owner = (createOwnerKey(f.home, "test-only-passphrase"), unlockOwnerKey(f.home, "test-only-passphrase"));
  const m = makeLeadMode({ mode: "balanced", scope: GLOBAL_SCOPE, gen: 1, ownerPub: owner.publicKey });
  storeLeadMode(f.node, m, signData(owner.privateKey, canonical(m)));
  registerIdentity(f.node.store, { name: "seat-lead", role: "lead" });
  f.node.registerAgent("seat-lead", { role: "lead" });
  const rec = makeLead({ project: f.project, agent: "seat-lead", host: "alpha", ownerPub: owner.publicKey });
  storeLead(f.node, rec, signData(owner.privateKey, canonical(rec))); // the head at epoch 1
  const key = resolveProject(f.project).key, seat = localLeadSeat(f.node.store);

  const old = await f.connect("66666666-6666-4666-8666-666666666666");
  const held = out(await f.call(old, "mbx_identity", { action: "claim", name: "seat-lead" }));
  assert.deepEqual([held.agent, held.seat_epoch, held.succeeded_to], ["seat-lead", 1, undefined], "AC1: claim carries the epoch; no fence, no succession");
  assert.equal(out(await f.call(old, "mbx_whoami")).seat_epoch, 1, "AC1: whoami carries the epoch");
  const successor = await f.connect("77777777-7777-4777-8777-777777777777");
  // A live holder is never succeeded.
  assert.equal(errCode(await f.call(successor, "mbx_identity", { action: "claim", name: "seat-lead", expected_epoch: 1 })), "LEAD_SEAT_HELD");
  // B2: the old holder's MCP server crashed (dead pid, heartbeat 700 s old) but its harness session still runs: refused.
  f.node.store.db.prepare("UPDATE identity_leases SET holder_pid=?, heartbeat_at=? WHERE name='seat-lead'").run(DEAD, Date.now() - 700_000);
  assert.equal(errCode(await f.call(successor, "mbx_identity", { action: "claim", name: "seat-lead", expected_epoch: 1 })), "LEAD_HOLDER_NOT_DEAD");
  assert.equal(seat.read(key)?.epoch, 1);
  // Its harness session ends too: the holder is proven gone. A successor holding an older epoch is still refused.
  f.node.store.db.prepare("UPDATE sessions SET pid=? WHERE agent='seat-lead'").run(DEAD);
  assert.equal(errCode(await f.call(successor, "mbx_identity", { action: "claim", name: "seat-lead", expected_epoch: 0 })), "LEAD_EPOCH_STALE");
  assert.equal(out(await f.call(successor, "mbx_whoami")).agent, null);
  // AC3: at the current epoch it takes the office at epoch 2 with no owner action.
  const claimed = await f.call(successor, "mbx_identity", { action: "claim", name: "seat-lead", expected_epoch: 1 });
  assert.equal((claimed as R).isError, undefined, (claimed as R).content[0]?.text);
  assert.deepEqual([out(claimed).agent, out(claimed).seat_epoch, out(claimed).succeeded_to], ["seat-lead", 2, true]);
  assert.deepEqual(((e) => [e.epoch, e.kind])(seat.read(key)!), [2, "appointment"]);
  assert.equal(leadState(f.node, f.project).head?.agent, "seat-lead");
  const mine = lease(f, "seat-lead").session_id;
  // N1/AC2: the OLD holder's process sends its release late, at its epoch: refused; the successor keeps the name and lease.
  assert.equal(errCode(await f.call(old, "mbx_identity", { action: "release", expected_epoch: 1 })), "LEAD_EPOCH_STALE");
  assert.equal(out(await f.call(successor, "mbx_whoami")).agent, "seat-lead");
  assert.deepEqual(lease(f, "seat-lead"), { session_id: mine, released_at: null });
  // A stale holder's seat write is refused too.
  assert.throws(() => seat.compareAndSwap(key, 1, { kind: "owner", ref: ulid() }), (e: { code?: string }) => e.code === "LEAD_EPOCH_STALE");
  // N2: the holder fencing its own name only fences: no succession, the seat stays at 2.
  const again = out(await f.call(successor, "mbx_identity", { action: "claim", name: "seat-lead", expected_epoch: 2 }));
  assert.deepEqual([again.agent, again.seat_epoch, again.succeeded_to], ["seat-lead", 2, false]);
  assert.equal(seat.read(key)?.epoch, 2);
  // T1025: released true = complete; the name is free for a successor.
  const done = out(await f.call(successor, "mbx_identity", { action: "release", expected_epoch: 2 }));
  assert.deepEqual(done, { agent: "seat-lead", released: true, detached: true, seat_epoch: 2 });
  // T1025: released false without co_use = this session held no lease; no lease changed.
  const none = out(await f.call(successor, "mbx_identity", { action: "release" }));
  assert.deepEqual(none, { agent: "seat-lead", released: false, detached: true, seat_epoch: 2 });
});

test("T1024 N4: a fenced claim of a brand-new name fills a vacant office under balanced", async t => {
  const f = fixture(t, "claude");
  const owner = (createOwnerKey(f.home, "test-only-passphrase"), unlockOwnerKey(f.home, "test-only-passphrase"));
  const m = makeLeadMode({ mode: "balanced", scope: GLOBAL_SCOPE, gen: 1, ownerPub: owner.publicKey });
  storeLeadMode(f.node, m, signData(owner.privateKey, canonical(m)));
  const c = await f.connect();
  const r = await f.call(c, "mbx_identity", { action: "claim", name: "fresh-lead", role: "lead", expected_epoch: 0 });
  assert.equal((r as R).isError, undefined, (r as R).content[0]?.text);
  assert.deepEqual([out(r).agent, out(r).seat_epoch, out(r).succeeded_to], ["fresh-lead", 1, true]);
  assert.equal(leadState(f.node, f.project).head?.agent, "fresh-lead");
});

test("T1025: a co-using sibling's release is released:false, co_use:true; the holder keeps the name; calls without expected_epoch work", async t => {
  const f = fixture(t, "codex");
  const holder = await f.connect();
  const reg = out(await f.call(holder, "mbx_identity", { action: "register", name: "seat-reader", role: "reader" }));
  assert.equal(reg.seat_epoch, 0, "AC1: a never-written seat is epoch 0");
  const sibling = await f.connect();
  assert.equal(out(await f.call(sibling, "mbx_whoami")).agent, "seat-reader");
  const co = out(await f.call(sibling, "mbx_identity", { action: "release" }));
  assert.deepEqual(co, { agent: "seat-reader", released: false, detached: true, co_use: true, seat_epoch: 0 });
  assert.equal(out(await f.call(holder, "mbx_whoami")).agent, "seat-reader", "the live holder still holds it: no successor may claim");
  const rel = out(await f.call(holder, "mbx_identity", { action: "release" }));
  assert.deepEqual([rel.released, rel.detached, rel.co_use, rel.seat_epoch], [true, true, undefined, 0]);
});

test("T1024: the same stale release is refused alike over MCP, the CLI and daemon RPC; the seat and the holder are untouched", async t => {
  const f = fixture(t, "claude");
  const c = await f.connect();
  assert.notEqual((await f.call(c, "mbx_identity", { action: "register", name: "seat-holder", role: "lead" })).isError, true);
  const key = resolveProject(f.project).key, seat = localLeadSeat(f.node.store);
  seat.compareAndSwap(key, 0, { kind: "owner", ref: ulid() }); // a re-election moved the seat to epoch 1
  const { session_id: session } = f.node.store.db.prepare("SELECT session_id FROM identity_leases WHERE name='seat-holder'").get() as { session_id: string };
  const untouched = async (via: string) => {
    assert.equal(seat.read(key)?.epoch, 1, `${via}: no seat change`);
    assert.equal((f.node.store.db.prepare("SELECT released_at FROM identity_leases WHERE name='seat-holder'").get() as { released_at: number | null }).released_at, null, `${via}: lease kept`);
    assert.equal(out(await f.call(c, "mbx_whoami")).agent, "seat-holder", `${via}: the holder keeps the name`);
  };
  const cli = (...args: string[]) => new Promise<{ code: number; json: Record<string, unknown>; stderr: string }>((res) =>
    execFile(process.execPath, [bin, "identity", ...args, "--cli", "claude", "--session", session, "--json"], { env: { ...process.env, MBX_HOME: f.home, AGENTMBX_DEV: "1", MBX_NO_DESKTOP: "1" } },
      (e, stdout, stderr) => { let json: Record<string, unknown> = {}; try { json = JSON.parse(stdout) as Record<string, unknown>; } catch { /* a usage error prints no JSON */ } res({ code: e ? Number(e.code) : 0, json, stderr }); }));
  const rpc = (verb: string, args: Record<string, unknown>) => runRpcVerb(f.node, { v: 1, id: verb, verb: verb as "identity.release", args: { cli: "claude", session, ...args }, deadline_ms: 8000 },
    process.pid, Date.now() + 8000, { start: inspectLeaseProcess(process.pid).start!, wanted: [] });

  assert.equal(errCode(await f.call(c, "mbx_identity", { action: "release", expected_epoch: 0 })), "LEAD_EPOCH_STALE");
  await untouched("mcp");
  // N4: an empty --expected-epoch is a usage error, never epoch 0; no request is submitted.
  const empty = await cli("release", "--expected-epoch", "");
  assert.notEqual(empty.code, 0); assert.match(empty.stderr, /--expected-epoch must be a non-negative integer/);
  await untouched("empty");
  const viaCli = await cli("release", "--expected-epoch", "0");
  assert.deepEqual([viaCli.code, viaCli.json.status, viaCli.json.error_code], [1, "failed", "LEAD_EPOCH_STALE"]);
  await untouched("cli");
  const viaRpc = await rpc("identity.release", { expected_epoch: 0 });
  assert.deepEqual([viaRpc.ok, !viaRpc.ok && viaRpc.error.code, !viaRpc.ok && viaRpc.error.outcome], [false, "LEAD_EPOCH_STALE", "none"]);
  await untouched("rpc");

  // At the current epoch each path returns seat_epoch where a reader of the top level or of `identity` finds it.
  const released = await cli("release", "--expected-epoch", "1");
  assert.equal(released.code, 0, JSON.stringify(released.json));
  assert.deepEqual([released.json.seat_epoch, (released.json.identity as Record<string, unknown>).seat_epoch, (released.json.identity as Record<string, unknown>).released], [1, 1, true]);
  const claimed = await rpc("identity.claim", { name: "seat-holder", expected_epoch: 1 });
  assert.equal(claimed.ok, false, "a fenced claim still runs the seat checks (this head is unverified): no unfenced fallback");
  assert.equal(!claimed.ok && claimed.error.code, "LEAD_SEAT_FAULT");
  assert.equal(seat.read(key)?.epoch, 1);
  const plain = await rpc("identity.claim", { name: "seat-holder" });
  assert.equal(plain.ok, true, JSON.stringify(plain));
  const data = (plain as { data: Record<string, unknown> }).data;
  assert.deepEqual([data.seat_epoch, (data.identity as Record<string, unknown>).agent], [1, "seat-holder"]);
});
