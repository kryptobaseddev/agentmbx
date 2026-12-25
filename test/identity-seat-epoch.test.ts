// T1024/T1025: mbx_identity claim, release and mbx_whoami carry the project's lead seat epoch; claim and release fence on
// expected_epoch (LEAD_EPOCH_STALE), and a successor claim takes a proven-dead holder's office at epoch+1, even under strict.
// Each release result shape (released, detached, co_use) is pinned here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { canonical, fingerprint, generateKeyPair, signData } from "../src/crypto.ts";
import { IdentityLeases, inspectLeaseProcess } from "../src/identity-leases.ts";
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
  const connect = async () => {
    const env: Record<string, string> = { ...process.env, MBX_HOME: home, MBX_CLI: cli, AGENTMBX_DEV: "1", MBX_NO_DESKTOP: "1" } as Record<string, string>;
    for (const k of Object.keys(env)) if (k.startsWith("MBX_MCP_") || ["MBX_AGENT", "MBX_ROLE", "MBX_CHANNEL"].includes(k)) delete env[k];
    const c = new Client({ name: "seat-epoch", version: "test" });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], cwd: project, env }));
    clients.push(c);
    return c;
  };
  const meta = cli === "codex" ? { threadId: "55555555-5555-4555-8555-555555555555" } : undefined;
  const call = (c: Client, name: string, args: Record<string, unknown> = {}) =>
    c.callTool({ name, arguments: args, ...(meta ? { _meta: meta } : {}) }, undefined, { timeout: 10_000 });
  return { node, home, project, connect, call };
}
type R = { isError?: boolean; structuredContent?: Record<string, unknown>; content: { text: string }[] };
const out = (r: unknown) => (r as R).structuredContent ?? {};
// Tool errors are message text; a seat refusal leads with its code.
const errCode = (r: unknown) => (r as R).isError ? /^([A-Z_]+):/.exec((r as R).content[0]!.text)?.[1] ?? (r as R).content[0]!.text : null;

test("T1024 AC2/AC3 + T1025: a successor claim takes a proven-dead holder's office at epoch+1 under strict; stale epochs are refused", async t => {
  const f = fixture(t, "claude");
  const owner = (createOwnerKey(f.home, "test-only-passphrase"), unlockOwnerKey(f.home, "test-only-passphrase"));
  const m = makeLeadMode({ mode: "strict", scope: GLOBAL_SCOPE, gen: 1, ownerPub: owner.publicKey });
  storeLeadMode(f.node, m, signData(owner.privateKey, canonical(m)));
  registerIdentity(f.node.store, { name: "seat-lead", role: "lead" });
  f.node.registerAgent("seat-lead", { role: "lead" });
  const rec = makeLead({ project: f.project, agent: "seat-lead", host: "alpha", ownerPub: owner.publicKey });
  storeLead(f.node, rec, signData(owner.privateKey, canonical(rec))); // the old holder's head, at epoch 1
  // The old holder: its process is gone and its heartbeat is 700 s old (proven dead).
  new IdentityLeases(f.node.store).claim("seat-lead", { pid: process.pid, start: inspectLeaseProcess(process.pid).start!, keyFp: fingerprint(generateKeyPair().publicKey), cli: "claude", sessionId: "s-old" });
  f.node.store.db.prepare("UPDATE identity_leases SET holder_pid=?, heartbeat_at=? WHERE name='seat-lead'").run(DEAD, Date.now() - 700_000);
  const key = resolveProject(f.project).key;

  const c = await f.connect();
  assert.equal(out(await f.call(c, "mbx_whoami")).seat_epoch, 1, "AC1: whoami carries the seat epoch");
  // A successor holding an older epoch is refused and claims nothing.
  assert.equal(errCode(await f.call(c, "mbx_identity", { action: "claim", name: "seat-lead", expected_epoch: 0 })), "LEAD_EPOCH_STALE");
  assert.equal(out(await f.call(c, "mbx_whoami")).agent, null);
  // AC3: at the current epoch it takes the office at epoch 2 with no owner action, in strict mode.
  const claimed = await f.call(c, "mbx_identity", { action: "claim", name: "seat-lead", expected_epoch: 1 });
  assert.equal((claimed as R).isError, undefined, (claimed as R).content[0]?.text);
  assert.deepEqual([out(claimed).agent, out(claimed).seat_epoch], ["seat-lead", 2], "AC1: claim carries the new epoch");
  const seat = localLeadSeat(f.node.store).read(key)!;
  assert.deepEqual([seat.epoch, seat.kind], [2, "appointment"]);
  assert.equal(JSON.parse(seat.record!).mode.mode, "strict");
  assert.equal(leadState(f.node, f.project).head?.agent, "seat-lead");
  // AC2: a delayed release at the old epoch is refused; the holder keeps the name and its lease.
  assert.equal(errCode(await f.call(c, "mbx_identity", { action: "release", expected_epoch: 1 })), "LEAD_EPOCH_STALE");
  assert.equal(out(await f.call(c, "mbx_whoami")).agent, "seat-lead");
  assert.equal((f.node.store.db.prepare("SELECT released_at FROM identity_leases WHERE name='seat-lead'").get() as { released_at: number | null }).released_at, null);
  // T1025: released true = complete; the name is free for a successor.
  const done = out(await f.call(c, "mbx_identity", { action: "release", expected_epoch: 2 }));
  assert.deepEqual(done, { agent: "seat-lead", released: true, detached: true, seat_epoch: 2 });
  // T1025: released false without co_use = this session held no lease; nothing changed.
  const again = out(await f.call(c, "mbx_identity", { action: "release" }));
  assert.deepEqual(again, { agent: "seat-lead", released: false, detached: true, seat_epoch: 2 });
  // A stale successor write after the re-election is refused at the seat as well.
  assert.throws(() => localLeadSeat(f.node.store).compareAndSwap(key, 1, { kind: "owner", ref: "01HZZZZZZZZZZZZZZZZZZZZZZZ" }), (e: { code?: string }) => e.code === "LEAD_EPOCH_STALE");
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
