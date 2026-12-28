// T1024/T1025: mbx_identity claim, release and mbx_whoami carry the project's lead seat epoch; claim and release fence on
// expected_epoch (LEAD_EPOCH_STALE) over MCP, the CLI and daemon RPC, and a successor claim takes a proven-gone holder's office
// at epoch+1 under balanced. Each release result shape (released, detached, co_use) is pinned here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { listIdentityStatus } from "../src/identity-status.ts";
import { canonical, signData, ulid } from "../src/crypto.ts";
import { runRpcVerb } from "../src/daemon-rpc.ts";
import { identityReceiptJson } from "../src/cli-ops.ts";
import type { IdentityControlReceipt } from "../src/identity-control.ts";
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

test("T1036: a hook before the replacement MCP and the first whoami recover a Codex lead without another claim", async t => {
  const f = fixture(t, "codex");
  const owner = (createOwnerKey(f.home, "test-only-passphrase"), unlockOwnerKey(f.home, "test-only-passphrase"));
  registerIdentity(f.node.store, { name: "seat-lead", role: "lead" });
  f.node.registerAgent("seat-lead", { role: "lead" });
  const rec = makeLead({ project: f.project, agent: "seat-lead", host: "alpha", ownerPub: owner.publicKey });
  storeLead(f.node, rec, signData(owner.privateKey, canonical(rec)));
  const old = await f.connect();
  const held = out(await f.call(old, "mbx_identity", { action: "claim", name: "seat-lead" }));
  assert.deepEqual([held.agent, held.seat_epoch], ["seat-lead", 1]);
  const sid = lease(f, "seat-lead").session_id;
  const generation = leadState(f.node, f.project).liveness?.generation;
  await old.close();
  // The previous provider is gone and no replacement mailbox server is running yet.
  f.node.store.db.prepare("UPDATE sessions SET pid=? WHERE agent='seat-lead'").run(DEAD);
  const hook = execFileSync(process.execPath, [bin, "hook", "session-start", "--cli", "codex"], {
    cwd: f.project, input: JSON.stringify({ session_id: sid, cwd: f.project, source: "resume" }), encoding: "utf8", timeout: 10_000,
    env: { ...process.env, MBX_HOME: f.home, AGENTMBX_DEV: "1", MBX_NO_DESKTOP: "1" },
  });
  assert.match(hook, /Resuming seat-lead@alpha.*mbx_whoami/);
  assert.doesNotMatch(hook, /no mailbox identity yet|mbx_identity/);
  assert.notEqual(lease(f, "seat-lead").released_at, null);
  const gap = leadState(f.node, f.project);
  const next = await f.connect();
  const who = out(await f.call(next, "mbx_whoami"));
  assert.deepEqual([who.agent, who.seat_epoch, lease(f, "seat-lead").session_id], ["seat-lead", 1, sid]);
  const live = leadState(f.node, f.project);
  assert.equal(live.state, "live");
  assert.notEqual(live.liveness?.generation, generation);
  assert.deepEqual([gap.evidence, gap.liveness?.unverified?.reason], ["unknown", "reconnecting"]);
  await f.call(next, "mbx_identity", { action: "release", expected_epoch: 1 });
  assert.equal(leadState(f.node, f.project).liveness?.state, "released", "an explicit release still takes effect immediately");
});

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
  // A request still pending when the call returns names its receipt in error.details, so a caller checks it instead of resubmitting.
  const pending = await rpc("identity.release", { wait_ms: 0 });
  assert.equal(pending.ok, false);
  const err = (pending as { error: { code: string; outcome: string; fix?: string; details?: { receipt_id: string } } }).error;
  assert.deepEqual([err.code, err.outcome], ["IDENTITY_PENDING", "unknown"]);
  assert.match(err.details!.receipt_id, /^[0-9a-f-]{36}$/);
  assert.equal(err.fix, `agentmbx identity result ${err.details!.receipt_id} --json`);
});

// A copy of the field reads of CLEO's parseIdentity (cleocode packages/core/src/orchestrate/agentmbx.ts, read-only here):
// the identity is root.identity, else the root; name, state and role from it; unread from the root. Keep in step with it.
const cleoParseIdentity = (stdout: string) => {
  const rec = (v: unknown) => v !== null && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
  const root = rec(JSON.parse(stdout)), identity = rec(root?.identity) ?? root, s = (k: string) => typeof identity?.[k] === "string" ? identity[k] as string : "";
  return { name: s("name") || null, state: s("state") || "unknown", role: s("role") || null, unread: typeof root?.unread === "number" ? root.unread : 0 };
};


// These calls cross an actual CLI process boundary. Only the opaque generation
// and the original epoch are needed by a fresh caller, never the lease token.
test("T1033: the issuing lease keeps its original epoch across a seat change, repeated claim and fresh CLI", async t => {
  const f = fixture(t, "claude"), c = await f.connect(), name = "seat-proof";
  assert.equal(out(await f.call(c, "mbx_identity", { action: "register", name, role: "lead" })).seat_epoch, 0);
  const { token, session_id: session } = f.node.store.db.prepare("SELECT token,session_id FROM identity_leases WHERE name=?").get(name) as { token: string; session_id: string };
  const cli = (...args: string[]) => new Promise<{ code: number; json: Record<string, unknown>; stderr: string }>(resolve =>
    execFile(process.execPath, [bin, "identity", ...args, "--json"], { cwd: f.project, env: { ...process.env, MBX_HOME: f.home, AGENTMBX_DEV: "1", MBX_NO_DESKTOP: "1" } },
      (e, stdout, stderr) => { let json = {}; try { json = JSON.parse(stdout); } catch { /* refusal */ } resolve({ code: e ? Number(e.code) : 0, json, stderr }); }));
  const rpc = (verb: "identity.list" | "identity.release" | "identity.result", args: Record<string, unknown>) =>
    runRpcVerb(f.node, { v: 1, id: verb, verb, args, deadline_ms: 8000 }, process.pid, Date.now() + 8000, { start: inspectLeaseProcess(process.pid).start!, wanted: [] });
  const read = () => cli("list", "--project", f.project, "--release-for", name);
  assert.notEqual((await cli("release", "--cli", "claude", "--session", session, "--release-for", name)).code, 0);
  assert.notEqual((await cli("list", "--release-for", name, "--project", f.project, "--project", f.project)).code, 0);
  const first = (await read()).json;
  const proof = first.release_proof as { generation: string; seat_epoch: number };
  const full = (await cli("list", "--project", f.project)).json;
  assert.deepEqual(first.identities, (full.identities as {name:string}[]).filter(r => r.name === name));
  assert.equal(proof?.seat_epoch, 0);
  assert.match(proof.generation, /^[a-f0-9]{64}$/);
  assert.equal(JSON.stringify(await read()).includes(token), false);
  assert.equal("release_proof" in full, false);
  const wrong = join(f.project, "other");
  mkdirSync(wrong);
  assert.equal((await cli("list", "--project", wrong, "--release-for", name)).json.release_proof, null);
  assert.notEqual((await cli("list", "--release-for", name)).code, 0);
  const key = resolveProject(f.project).key;
  localLeadSeat(f.node.store).compareAndSwap(key, 0, { kind: "owner", ref: ulid() });
  assert.equal(out(await f.call(c, "mbx_identity", { action: "claim", name })).seat_epoch, 1);
  assert.deepEqual((await read()).json.release_proof, proof);
  const listed = await rpc("identity.list", { project: f.project, release_for: name });
  assert.deepEqual(listed.ok && (listed.data as Record<string, unknown>).release_proof, proof);
  assert.deepEqual(out(await f.call(c, "mbx_identity", { action: "list", release_for: name })).release_proof, proof);
  // T1148: a sandbox cannot read the holder process. Only the recorded holder's own conversation still gets the proof.
  const hidden = (releaseBy?: { cli: string; sessionId: string }, alive: null | false = null) =>
    listIdentityStatus(f.home, { project: f.project, releaseFor: name, inspect: () => ({ alive, start: null }), ...(releaseBy ? { releaseBy } : {}) });
  assert.deepEqual(hidden({ cli: "claude", sessionId: session }).release_proof, proof);
  assert.deepEqual([hidden({ cli: "claude", sessionId: session }).identities[0]!.state, hidden({ cli: "claude", sessionId: session }).identities[0]!.claimable], ["unknown", false]);
  assert.equal(hidden().release_proof, null);
  assert.equal(hidden({ cli: "claude", sessionId: "someone-else" }).release_proof, null);
  assert.equal(hidden({ cli: "codex", sessionId: session }).release_proof, null);
  assert.equal(hidden({ cli: "claude", sessionId: session }, false).release_proof, null, "a holder proven gone is not an unread one");
  const release = (epoch: string, gen: string) => cli("release", "--cli", "claude", "--session", session, "--expected-epoch", epoch, "--expected-generation", gen);
  assert.equal((await release("0", proof.generation)).json.error_code, "LEAD_EPOCH_STALE");
  assert.notEqual((await release("1", proof.generation)).code, 0, "a live head cannot replace the issuing epoch");
  assert.equal(out(await f.call(c, "mbx_whoami")).agent, name);
  // A deliberate manual release and a new lease in the SAME provider session.
  assert.equal(out(await f.call(c, "mbx_identity", { action: "release" })).released, true);
  assert.equal((await read()).json.release_proof, null);
  assert.equal(out(await f.call(c, "mbx_identity", { action: "claim", name })).seat_epoch, 1);
  const fresh = (await read()).json.release_proof as typeof proof;
  assert.notEqual(fresh.generation, proof.generation);
  assert.equal(fresh.seat_epoch, 1);
  assert.notEqual((await release("1", proof.generation)).code, 0);
  const args = { cli: "claude", session, expected_epoch: 1 };
  assert.equal((await rpc("identity.release", { ...args, expected_generation: proof.generation })).ok, false);
  assert.equal((await f.call(c, "mbx_identity", { action: "release", expected_epoch: 1, expected_generation: proof.generation })).isError, true);
  assert.equal(out(await f.call(c, "mbx_whoami")).agent, name);
  const id = "b846a515-ccb2-42c0-a635-84a3c39ed75c";
  const keyed = { ...args, expected_generation: fresh.generation, request_id: id };
  assert.equal((await rpc("identity.release", { ...args, request_id: id })).ok, false);
  const done = await rpc("identity.release", keyed);
  assert.equal(done.ok && (done.data as {result: {released: boolean}}).result.released, true);
  assert.equal(done.ok && (done.data as {id:string}).id, id);
  // T1034: the response is lost. Repeat through both transports after the endpoint changed.
  assert.equal(first.release_request_id, true);
  const result = await rpc("identity.result", { request_id: id });
  assert.deepEqual(result.ok && result.data, done.ok && done.data);
  assert.deepEqual((await cli("result", id)).json, done.ok && done.data);
  const replay = await rpc("identity.release", keyed);
  assert.deepEqual(replay.ok && replay.data, done.ok && done.data);
  const retry = await cli("release", "--cli", "claude", "--session", session, "--expected-epoch", "1", "--expected-generation", fresh.generation, "--request-id", id);
  assert.deepEqual(retry.json, done.ok && done.data);
  // A parked request to an offline endpoint stays pending until its deadline.
  // Use the disposable receipt to construct that endpoint, with no live consumer.
  const parkedId = "ba84d311-557d-4289-a8cc-a6802e161c83";
  const {target, requester_pid, requester_start} = retry.json;
  const park = (expires_at:number) => f.node.store.set("identity-request:" + parkedId, JSON.stringify({
    v:1, id:parkedId, action:"release", status:"pending", expected_generation:fresh.generation, expected_epoch:1,
    target:{ ...target as object, control_key:"fixture-disconnected" },requester_pid,requester_start,created_at:expires_at-10_000,expires_at,
  }));
  const parked = async () => {
    const r=await rpc("identity.result",{request_id:parkedId});
    assert.equal(r.ok,true);
    return r.data as {status:string};
  };
  park(Date.now()+9_000);
  assert.equal((await parked()).status,"pending");
  park(Date.now()-1);
  const expired=await parked();
  assert.equal(expired.status,"failed");
  assert.deepEqual((await cli("result",parkedId)).json, expired);
  assert.deepEqual(await parked(),expired);
  for (const change of [{expected_epoch: 0}, {expected_generation: proof.generation}, {session: "other"}, {cli:"kimi"}])
    assert.equal((await rpc("identity.release", { ...keyed, ...change })).ok, false);
  assert.deepEqual((await cli("result", id)).json, done.ok && done.data);
  assert.equal(out(await f.call(c, "mbx_whoami")).agent, null);
});

test("T1033: missing original proof stays missing and never backfills from the current head", async t => {
  const f = fixture(t, "codex"), c = await f.connect(), name = "seat-legacy";
  await f.call(c, "mbx_identity", { action: "register", name, role: "lead" });
  const lookup = async () => out(await f.call(c, "mbx_identity", { action: "list", release_for: name })).release_proof;
  const original = await lookup() as { generation: string; seat_epoch:number };
  assert.equal(original?.seat_epoch, 0);
  f.node.store.db.prepare("DELETE FROM kv WHERE k=?").run("identity-claim:" + name);
  await f.call(c, "mbx_identity", { action: "claim", name });
  assert.equal(await lookup(), null);
  assert.equal((await f.call(c, "mbx_identity", { action: "release", expected_epoch: 0, expected_generation: original.generation })).isError, true);
  assert.equal(out(await f.call(c, "mbx_whoami")).agent, name);
});

test("T1024: CLI and RPC identity receipts carry what CLEO's parseIdentity reads, with seat_epoch, expected_epoch and succeeded_to", () => {
  const base = { v: 1, id: "00000000-0000-4000-8000-000000000000", target: {} as IdentityControlReceipt["target"], requester_pid: 1, requester_start: "x",
    created_at: 0, expires_at: 1, completed_at: 1, status: "completed" as const };
  const receipt = (action: "claim" | "release", result: Record<string, unknown>, expected?: number) =>
    identityReceiptJson({ ...base, action, ...(action === "claim" ? { name: "seat-lead" } : {}), ...(expected === undefined ? {} : { expected_epoch: expected }), result } as IdentityControlReceipt).json;
  for (const succeeded of [true, false]) {
    const json = receipt("claim", { agent: "seat-lead", address: "seat-lead@alpha", role: "lead", unread: 7, seat_epoch: 2, succeeded_to: succeeded }, 1);
    assert.deepEqual(cleoParseIdentity(JSON.stringify(json)), { name: "seat-lead", state: "bound", role: "lead", unread: 7 });
    const id = json.identity as Record<string, unknown>;
    assert.deepEqual([id.agent, id.seat_epoch, id.expected_epoch, id.succeeded_to], ["seat-lead", 2, 1, succeeded]);
    assert.deepEqual([json.seat_epoch, json.unread, json.succeeded_to, json.expected_epoch, json.status, json.outcome, json.name], [2, 7, succeeded, 1, "completed", "completed", "seat-lead"], "existing and top-level fields stay");
  }
  const states = [[{ agent: "seat-lead", released: true, detached: true, seat_epoch: 2 }, "released"],
    [{ agent: "seat-lead", released: false, detached: true, co_use: true, seat_epoch: 2 }, "co-use"],
    [{ agent: "seat-lead", released: false, detached: true, seat_epoch: 2 }, "unbound"]] as const;
  for (const [result, state] of states) {
    const json = receipt("release", result, 2);
    assert.deepEqual(cleoParseIdentity(JSON.stringify(json)), { name: "seat-lead", state, role: null, unread: 0 });
    assert.deepEqual([(json.identity as Record<string, unknown>).released, json.seat_epoch, json.expected_epoch], [result.released, 2, 2]);
  }
  const waiting = identityReceiptJson({ ...base, action: "release", status: "pending" } as IdentityControlReceipt);
  assert.deepEqual([waiting.exitCode, waiting.json.outcome, waiting.json.receipt_id, waiting.json.id], [75, "unknown", base.id, base.id], "a pending receipt names its id");
  const refused = identityReceiptJson({ ...base, action: "release", expected_epoch: 1, status: "failed", error: "LEAD_EPOCH_STALE: the lead seat is at epoch 2, not 1" } as IdentityControlReceipt);
  assert.deepEqual([refused.exitCode, refused.json.error_code, refused.json.identity], [1, "LEAD_EPOCH_STALE", undefined]);
});
