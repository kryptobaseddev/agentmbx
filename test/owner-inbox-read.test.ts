// TBD-READ: an owner-signed inbox-read grant lets a caller read one mailbox without its identity lease, read-only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { canonical, generateKeyPair, signData } from "../src/crypto.ts";
import { createOwnerKey, unlockOwnerKey } from "../src/owner.ts";
import { acceptSigned, activePolicies, effectivePolicy, hasClass, inboxReadGrant, makeInboxReadGrant, makePolicy, makeRevocation, policySummary, type AnyRecord } from "../src/policy.ts";
import { ownerGrantInbox } from "../src/owner-inbox.ts";
import { sendLeased } from "./helpers/leased-send.ts";

const CLI = resolve("bin/agentmbx.js");
const PASS = "test-only-passphrase";

function fixture(t: { after: (fn: () => void) => void }) {
  const home = mkdtempSync(join(tmpdir(), "mbx-owner-read-"));
  const n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true }); });
  createOwnerKey(home, PASS); n.syncOwner();
  n.registerAgent("drum", { cli: "cli" });
  const owner = unlockOwnerKey(home, PASS);
  const sign = (rec: AnyRecord) => acceptSigned(n.store.db, { rec, sig: signData(owner.privateKey, canonical(rec)) }, n.host);
  const sent = sendLeased(n, { from: "vida-dev", to: ["drum"], subject: "P0 payment fix", body: "secret body text", kind: "request", needs_reply: true });
  return { home, n, owner, sign, id: sent.envelope.id };
}
const cli = (home: string, args: string[], cwd = process.cwd()) => spawnSync(process.execPath, [CLI, ...args],
  { encoding: "utf8", cwd, input: "", env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_NO_DESKTOP: "1" } });
const state = (n: MbxNode, id: string) => (n.store.db.prepare("SELECT state FROM deliveries WHERE msg_id=? AND agent='drum'").get(id) as { state: string }).state;
const audits = (n: MbxNode) => (n.store.db.prepare("SELECT count(*) c FROM audit WHERE event='inbox.owner_grant_read'").get() as { c: number }).c;

test("TBD-READ AC1 without a grant nothing changes: a lease-free inbox is refused (exit 6 with --owner-grant)", (t) => {
  const { home, n } = fixture(t);
  const plain = cli(home, ["inbox", "--as", "drum"]);
  assert.notEqual(plain.status, 0);
  assert.match(plain.stderr, /lease/);
  const r = cli(home, ["inbox", "--as", "drum", "--owner-grant", "--json"]);
  assert.equal(r.status, 6, r.stderr);
  assert.match(r.stderr, /no owner inbox-read grant covers drum@alpha/);
  assert.equal(r.stdout, "");
  assert.equal(audits(n), 0);
});

test("TBD-READ AC2 a metadata grant lists ids and senders without subjects or bodies, and marks nothing read", (t) => {
  const { home, n, owner, sign, id } = fixture(t);
  assert.equal(sign(makeInboxReadGrant({ agents: ["drum"], hosts: ["alpha"], ownerPub: owner.publicKey })), null);
  const r = cli(home, ["inbox", "--as", "drum", "--owner-grant", "--json"]);
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as { owner_grant: { mode: string }; marked_read: boolean; messages: { id: string; from: string; subject?: string; needs_reply: boolean }[] };
  assert.equal(out.owner_grant.mode, "metadata");
  assert.equal(out.marked_read, false);
  assert.deepEqual(out.messages.map((m) => [m.id, m.from, m.needs_reply, m.subject]), [[id, "vida-dev@alpha", true, undefined]]);
  assert.doesNotMatch(r.stdout, /P0 payment fix|secret body text/);
  const read = cli(home, ["read", id, "--as", "drum", "--owner-grant"]);
  assert.equal(read.status, 0, read.stderr);
  assert.doesNotMatch(read.stdout, /secret body text/);
  const full = cli(home, ["read", id, "--as", "drum", "--owner-grant", "--mode", "full"]);
  assert.equal(full.status, 6);
  assert.match(full.stderr, /metadata-only/);
  assert.equal(state(n, id), "delivered", "never marked read");
  assert.equal(audits(n), 2, "each lease-free read is audited");
});

test("TBD-READ AC3 a full grant shows the body, still never marks read, acks or replies", (t) => {
  const { home, n, owner, sign, id } = fixture(t);
  sign(makeInboxReadGrant({ agents: ["drum"], hosts: ["alpha"], mode: "full", ownerPub: owner.publicKey }));
  const read = cli(home, ["read", id, "--as", "drum", "--owner-grant"]);
  assert.equal(read.status, 0, read.stderr);
  const view = JSON.parse(read.stdout) as { mode: string; body: string; subject: string; marked_read: boolean };
  assert.deepEqual([view.mode, view.body, view.subject, view.marked_read], ["full", "secret body text", "P0 payment fix", false]);
  assert.equal(state(n, id), "delivered");
  const ack = cli(home, ["ack", id, "--as", "drum", "--owner-grant"]);
  assert.notEqual(ack.status, 0);
  assert.match(ack.stderr, /inbox and read only/);
  assert.equal(state(n, id), "delivered");
});

test("TBD-READ AC4 scope: other mailboxes, project folders, expiry, revocation, kill switch and forged records", (t) => {
  const { home, n, owner, sign, id } = fixture(t);
  const project = realpathSync(mkdtempSync(join(tmpdir(), "mbx-owner-read-proj-")));
  t.after(() => rmSync(project, { recursive: true, force: true }));
  mkdirSync(join(project, "sub"));
  const other = makeInboxReadGrant({ agents: ["someone-else"], hosts: ["alpha"], ownerPub: owner.publicKey });
  sign(other);
  assert.equal(inboxReadGrant(n.store.db, "drum", "alpha", null), null, "a grant names its mailbox");
  const scoped = makeInboxReadGrant({ agents: ["drum"], hosts: ["alpha"], projects: [project], ownerPub: owner.publicKey });
  sign(scoped);
  assert.equal(cli(home, ["inbox", "--as", "drum", "--owner-grant"], tmpdir()).status, 6, "outside the project folder");
  assert.equal(cli(home, ["inbox", "--as", "drum", "--owner-grant"], join(project, "sub")).status, 0, "inside it");
  assert.equal(inboxReadGrant(n.store.db, "drum", "alpha", project, new Date(Date.now() + 8 * 24 * 3600_000)), null, "the 7-day default expires");
  sign(makeRevocation(scoped.id, owner.publicKey));
  assert.equal(inboxReadGrant(n.store.db, "drum", "alpha", project), null, "revoked");
  const again = makeInboxReadGrant({ agents: ["drum"], hosts: ["alpha"], ownerPub: owner.publicKey });
  sign(again);
  assert.ok(inboxReadGrant(n.store.db, "drum", "alpha", null));
  sign(makeRevocation("*", owner.publicKey, new Date(Date.parse(again.iat) + 1)));
  assert.equal(inboxReadGrant(n.store.db, "drum", "alpha", null), null, "the kill switch covers grants too");
  // A record signed by any key other than the owner's is refused, and a stored row with a bad signature never applies.
  const stranger = generateKeyPair();
  const forged = makeInboxReadGrant({ agents: ["drum"], hosts: ["alpha"], ownerPub: owner.publicKey });
  assert.equal(acceptSigned(n.store.db, { rec: forged, sig: signData(stranger.privateKey, canonical(forged)) }, "alpha"), "bad owner signature");
  n.store.db.prepare("INSERT INTO policies (id,record,sig,owner_fp,iat,exp,revoked,received_at) VALUES (?,?,?,?,?,?,0,?)")
    .run(forged.id, JSON.stringify(forged), "invalid", forged.owner_fp, forged.iat, forged.exp, forged.iat);
  assert.equal(inboxReadGrant(n.store.db, "drum", "alpha", null), null);
  assert.equal(state(n, id), "delivered");
});

test("TBD-READ AC5 a grant is a capability only: no level, no class, no wake, no '*' mailbox; old builds read it as an empty ask", (t) => {
  const { n, owner, sign, id } = fixture(t);
  const rec = makeInboxReadGrant({ agents: ["drum"], hosts: ["alpha"], mode: "full", ownerPub: owner.publicKey });
  assert.deepEqual([rec.level, rec.classes, rec.cap, rec.read_mode], ["ask", [], "inbox-read", "full"]);
  sign(rec);
  assert.deepEqual(activePolicies(n.store.db, "drum", "alpha"), [], "never an action policy");
  assert.equal(hasClass(n.store.db, "drum", "alpha", "read").ok, false);
  const m = n.read(id, "drum");
  assert.equal(n.policyFor(m, "drum").level, "ask");
  assert.equal(effectivePolicy(n.store.db, { agent: "drum", host: "alpha", fromAgent: "vida-dev", fromHost: "alpha" }).classes.length, 0);
  assert.match(policySummary(rec), /read the inbox of drum \(subjects and bodies; never marked read\) without an identity lease/);
  assert.throws(() => makeInboxReadGrant({ agents: ["*"], hosts: ["alpha"], ownerPub: owner.publicKey }), /names its mailboxes/);
  const widened = { ...makeInboxReadGrant({ agents: ["drum"], hosts: ["alpha"], ownerPub: owner.publicKey }), classes: ["read" as const] };
  assert.equal(sign(widened), "capability policy with level or classes");
  assert.throws(() => makePolicy({ level: "collaborate", agents: ["drum"], hosts: ["alpha"], ownerPub: owner.publicKey, cap: "inbox-read" }), /grants only its capability/);
});

test("TBD-READ AC6 MCP mbx_owner_inbox works for a session that cannot hold the mailbox's lease", async (t) => {
  const { home, owner, sign, id } = fixture(t);
  const connect = async (agent: string) => {
    const c = new Client({ name: "test", version: "1" });
    await c.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, "mcp"],
      env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_AGENT: agent, MBX_CLI: "claude", MBX_NO_DESKTOP: "1" } as Record<string, string> }));
    await c.callTool({ name: "mbx_whoami", arguments: {} });
    t.after(() => c.close());
    return c;
  };
  const c = await connect("observer");
  const refused = await c.callTool({ name: "mbx_owner_inbox", arguments: { agent: "drum" } });
  assert.equal(refused.isError, true);
  assert.match(JSON.stringify(refused.content), /OWNER_GRANT_REQUIRED|no owner inbox-read grant/);
  sign(makeInboxReadGrant({ agents: ["drum"], hosts: ["alpha"], mode: "full", ownerPub: owner.publicKey }));
  const listed = (await c.callTool({ name: "mbx_owner_inbox", arguments: { agent: "drum" } })).structuredContent as { messages: { id: string; subject: string }[]; marked_read: boolean };
  assert.deepEqual([listed.messages.map((m) => m.id), listed.messages[0].subject, listed.marked_read], [[id], "P0 payment fix", false]);
  const one = (await c.callTool({ name: "mbx_owner_inbox", arguments: { agent: "drum", id } })).structuredContent as { body: string };
  assert.equal(one.body, "secret body text");
  const n = new MbxNode(home);
  t.after(() => n.close());
  assert.equal(state(n, id), "delivered");
});

test("review #417 nits: --needs-reply/--from filter before --limit; --limit abc is a usage error; a busy writer does not block or fail the read", async (t) => {
  const { home, n, owner, sign } = fixture(t);
  assert.equal(sign(makeInboxReadGrant({ agents: ["drum"], hosts: ["alpha"], ownerPub: owner.publicKey })), null);
  for (let i = 0; i < 4; i++) sendLeased(n, { from: "vida-dev", to: ["drum"], subject: "fyi " + i, body: "b", kind: "message" });
  const list = (args: string[]) => { const r = cli(home, ["inbox", "--as", "drum", "--owner-grant", "--json", ...args]); return { r, out: r.status === 0 ? JSON.parse(r.stdout) as { messages: { needs_reply: boolean }[] } : null }; };
  const all = list([]);
  assert.equal(all.out!.messages.length, 5);
  const nr = list(["--needs-reply", "--limit", "1"]);
  assert.equal(nr.r.status, 0, nr.r.stderr);
  assert.equal(nr.out!.messages.length, 1, "the one needs-reply message is found even with --limit 1");
  assert.equal(nr.out!.messages[0].needs_reply, true);
  const bad = cli(home, ["inbox", "--as", "drum", "--owner-grant", "--limit", "abc"]);
  assert.equal(bad.status, 2, bad.stderr);
  assert.match(bad.stderr, /--limit must be a whole number/);
  // another connection holds the writer slot
  const { DatabaseSync } = await import("node:sqlite");
  const dbPath = (n.store.db.prepare("PRAGMA database_list").all() as { name: string; file: string }[]).find((d) => d.name === "main")!.file;
  const other = new DatabaseSync(dbPath);
  other.exec("BEGIN IMMEDIATE");
  try {
    const before = audits(n);
    // in-process: the read path itself (the CLI's own store open can still be busy, see below)
    const t0 = Date.now();
    const busy = ownerGrantInbox(n, { agent: "drum", cwd: null, via: "test" });
    assert.equal(busy.messages.length, 5);
    assert.ok(Date.now() - t0 < 2000, "did not wait for the writer: " + (Date.now() - t0) + " ms");
    assert.equal(audits(n), before, "the audit row was skipped, not waited for");
    // the CLI as a separate process: opening the store may be busy; then it is exit 5 STORE_BUSY (retryable), never a long wait
    const t1 = Date.now();
    const viaCli = list([]);
    assert.ok(viaCli.r.status === 0 || viaCli.r.status === 5, "cli status " + viaCli.r.status + ": " + viaCli.r.stderr);
    console.log("cli under a held writer: exit " + viaCli.r.status + " after " + (Date.now() - t1) + " ms");
  } finally { other.exec("ROLLBACK"); other.close(); }
});
