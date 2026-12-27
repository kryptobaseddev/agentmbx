// T262: link gate, seq, backoff, resume, and the daemon loader's allowlist.
import { createHash } from "node:crypto";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import type { Socket } from "node:net";
import { startRpcHost } from "../src/daemon-rpc.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os, { homedir, tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { CLOUD_ENROLMENT_FILE, CLOUD_KEY_FILE } from "../src/cloud-key.ts";
import { canonical, fingerprint, generateKeyPair, signData, ulid, verifyData, type KeyPair } from "../src/crypto.ts";
import { MbxNode } from "../src/node.ts";
import { createOwnerKey, unlockOwnerKey } from "../src/owner.ts";
import { acceptSigned, makePolicy } from "../src/policy.ts";
import { makeLead, storeLead } from "../src/project-ledger.ts";
import { registerIdentity } from "../src/registry.ts";
import { LINK_KEY, STATE_KEY, newSyncNonce, postUrl, readLink, syncOnce, syncPopString, type Kv, type SyncLink, type SyncSigner } from "../src/sync-client.ts";
import { loadSyncSnapshot, policyScope, syncTick } from "../src/sync-daemon.ts";
import { PATH_FLAG_PREFIX, projectSync, type AgentInput, type HostInput, type SyncSnapshot } from "../src/sync-projection.ts";

const KEY = "github.com/example/widget";
const PASS = "correct horse battery staple";

function mem(): Kv & { raw: Map<string, string> } {
  const raw = new Map<string, string>();
  return { raw, get: (k) => raw.get(k), set: (k, v) => { raw.set(k, v); } };
}
function link(over: Partial<SyncLink> = {}): SyncLink {
  return { v: 1, sync_url: "https://cloud.example/v1/host/sync", contract: { min: 1, max: 1 }, ...over };
}

const FIXTURE = generateKeyPair();
let popN = 0;
const pop: SyncSigner = {
  hostId: "host_test",
  apiOrigin: "https://api.agentmbx.test",
  sign: (message) => signData(FIXTURE.privateKey, message),
  timestamp: () => 1_710_000_000 + popN,
  nonce: () => Buffer.alloc(32, popN++).toString("base64url"),
};

function enrol(home: string, over: { api?: string; hostId?: string; key?: KeyPair } = {}): KeyPair {
  const key = over.key ?? generateKeyPair();
  writeFileSync(join(home, CLOUD_KEY_FILE), JSON.stringify(key) + "\n", { mode: 0o600 });
  writeFileSync(join(home, CLOUD_ENROLMENT_FILE), JSON.stringify({
    host_id: over.hostId ?? "host_test",
    client_id: "client_test",
    token_endpoint: "https://accounts.agentmbx.test/token",
    jwks_uri: "https://accounts.agentmbx.test/jwks",
    resources: { api: over.api ?? "https://api.agentmbx.test/ignored-path", relay: "https://relay.agentmbx.test" },
  }) + "\n", { mode: 0o600 });
  return key;
}
function host(): HostInput {
  return { daemon_version: "0.5.10", os: "macos", owner_fp: null, authority_owner: false, relay_enrolled: false, peers: [], findings: [] };
}
function body(): Omit<SyncSnapshot, "now" | "seq" | "full" | "contract" | "contractAllowsProjectPaths" | "contractAllowsProjectLeads" | "contractAllowsRepo" | "sentReceipts"> {
  return { host: host(), agents: [], threads: [], receipts: [], policies: [], approvals: [], paths: [], leads: [] };
}
function ok(seq: number, extra: Record<string, unknown> = {}, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify({ ack_seq: seq, next_sync_seconds: 15, ...extra }), { status, headers });
}
function tempNode(t: { after: (fn: () => void) => void }, hostName = "alpha"): MbxNode {
  const home = mkdtempSync(join(tmpdir(), "mbx-sync-"));
  const n = new MbxNode(home, { host: hostName });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true }); });
  return n;
}

test("postUrl rewrites a websocket sync URL to HTTP", () => {
  assert.equal(postUrl("wss://cloud.example/v1/host/sync"), "https://cloud.example/v1/host/sync");
  assert.equal(postUrl("ws://cloud.example/v1/host/sync"), "http://cloud.example/v1/host/sync");
  assert.equal(postUrl("https://cloud.example/v1/host/sync"), "https://cloud.example/v1/host/sync");
});

test("no link means no fetch and no source call", async () => {
  let fetches = 0, sources = 0;
  const result = await syncOnce({ signer: pop,
    kv: mem(), now: 0,
    fetch: async () => { fetches++; return ok(1); },
    source: () => { sources++; return body(); },
  });
  assert.deepEqual(result, { outcome: "unlinked" });
  assert.equal(fetches, 0);
  assert.equal(sources, 0);
});

test("T1131: a yielded snapshot cannot publish over a changed link or a newer pending batch", async () => {
  for (const change of ["unlink", "consent", "pending", "unchanged"]) {
    const kv = mem();
    kv.set(LINK_KEY, JSON.stringify(link({ project_paths: true })));
    const gate = Promise.withResolvers<void>();
    let reads = 0, posts = 0;
    const attempt = syncOnce({ kv, now: 100, signer: pop,
      source: async () => { reads++; await gate.promise; return body(); },
      fetch: async () => { posts++; return ok(1); },
    });
    assert.equal(reads, 1);
    if (change === "unlink") kv.raw.delete(LINK_KEY);
    if (change === "consent") kv.set(LINK_KEY, JSON.stringify(link({ project_paths: false })));
    if (change === "pending") kv.set(STATE_KEY, JSON.stringify({ pending: { seq: 2, body: "newer", built_at: 100 } }));
    const before = kv.get(STATE_KEY);
    gate.resolve();
    const result = await attempt;
    if (change === "unchanged") {
      assert.equal(result.outcome, "acked");
      assert.equal(posts, 1);
    } else {
      assert.equal(result.outcome, "wait");
      assert.equal(posts, 0);
      assert.equal(kv.get(STATE_KEY), before);
    }
  }
});

test("T1131: waiting and resending never start an async lookup", async () => {
  const kv = mem();
  kv.set(LINK_KEY, JSON.stringify(link()));
  kv.set(STATE_KEY, JSON.stringify({ next_at: 100, pending: { seq: 1, body: "{}", built_at: 0 } }));
  let reads = 0;
  const run = (now: number) => syncOnce({ kv, now, signer: pop,
    source: async () => { reads++; return body(); }, fetch: async () => ok(1) });
  assert.equal((await run(99)).outcome, "wait");
  assert.equal((await run(100)).outcome, "acked");
  assert.equal(reads, 0);
});

test("a strict 400 retries once without the status snapshot (T423)", async () => {
  const kv = mem();
  kv.set(LINK_KEY, JSON.stringify(link()));
  const status = {
    schema: "mbx.status/v2", mbx_version: "0.5.26",
    identities: [
      { name: "worker", role: "builder", state: "live", registered: true, lease: null, unread: 2, harness_cli: "grok", policy: { level: "autonomous", classes: ["outward-reversible", "read"] } },
      { name: "other", role: "builder", state: "idle", registered: true, lease: null, unread: 0, harness_cli: "pi", policy: { level: "ask", classes: ["nope"] } },
    ],
    outbox_unsent: 1, devices: [], projects: [],
    cloud: { relay_enrolled: true, last_ack: "2026-10-11T16:00:00.000Z", key_ad_expiry: "2026-11-11T16:00:00.000Z", account: "acct_other" },
    resolved_by: "lease",
  };
  const bodies: string[] = [];
  const result = await syncOnce({ signer: pop, kv, now: 1_710_000_000_000,
    fetch: async (_url, init) => {
      const text = String(init?.body ?? "");
      bodies.push(text);
      const seq = (JSON.parse(text) as { seq: number }).seq;
      if (text.includes("mbx.status/v2")) return ok(seq, {}, 400);
      return ok(seq);
    },
    source: () => ({ ...body(), status }),
  });
  assert.equal(result.outcome, "acked");
  assert.equal(bodies.length, 2);
  assert.equal(bodies[0]!.includes("grok"), true);
  assert.equal(bodies[0]!.includes("outward-reversible"), true);
  assert.equal(bodies[0]!.includes("2026-10-11T16:00:00.000Z"), true);
  assert.equal(bodies[0]!.includes("acct_other"), false);
  assert.equal(bodies[0]!.includes("\"pi\""), false);
  assert.equal(bodies[0]!.includes("other"), true);
  assert.equal(bodies[1]!.includes("mbx.status/v2"), false);
});

test("a contract range above contract 4 makes no network call", async () => {
  const kv = mem();
  kv.set(LINK_KEY, JSON.stringify(link({ contract: { min: 5, max: 6 } })));
  const audits: string[] = [];
  let fetches = 0;
  const result = await syncOnce({ signer: pop,
    kv, now: 0, fetch: async () => { fetches++; return ok(1); }, source: () => body(),
    audit: (event) => { audits.push(event); },
  });
  assert.deepEqual(result, { outcome: "sync.contract" });
  assert.equal(fetches, 0);
  assert.deepEqual(audits, ["sync.contract"]);
});

test("over cap does not fetch", async () => {
  const kv = mem();
  kv.set(LINK_KEY, JSON.stringify(link()));
  let fetches = 0;
  const result = await syncOnce({ signer: pop,
    kv, now: 0, fetch: async () => { fetches++; return ok(1); },
    source: () => ({ ...body(), agents: Array.from({ length: 501 }, () => ({ name: "worker" } as AgentInput)) }),
  });
  assert.deepEqual(result, { outcome: "sync.cap" });
  assert.equal(fetches, 0);
});

test("seq resumes the same bytes, then a delta, and a path command does not change the opt-in", async () => {
  const kv = mem();
  kv.set(LINK_KEY, JSON.stringify(link({ sync_url: "wss://cloud.example/v1/host/sync", project_paths: true })));
  const absolute = "/Users/zzadaqq/work/zzadaqq/repo";
  const sent: { url: string; body: string; auth: string | undefined; host: string | undefined; sig: string | undefined }[] = [];
  let sources = 0;
  let step = 0;
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const headers = init?.headers as Record<string, string>;
    sent.push({
      url: String(input), body: String(init?.body), auth: headers.authorization,
      host: headers["X-MBX-Host-Id"], sig: headers["X-MBX-Signature"],
    });
    step++;
    if (step === 1) throw new Error("reset");
    if (step === 2) return ok(1, { commands: [{ key: `${PATH_FLAG_PREFIX}${KEY}`, value: "1" }, { local_path: absolute }] });
    return ok(JSON.parse(String(init?.body)).seq as number);
  };
  const source = () => {
    sources++;
    return { ...body(), paths: [{ project_key: KEY, absolute, home: "/Users/zzadaqq", username: "zzadaqq", windows: false }] };
  };
  const first = await syncOnce({ signer: pop, kv, fetch, now: 0, source });
  assert.deepEqual(first, { outcome: "retry", seq: 1 });
  assert.equal(sources, 1);
  assert.equal(JSON.parse(kv.get(STATE_KEY)!).snapshot_hash, undefined);
  const second = await syncOnce({ signer: pop, kv, fetch, now: 5_000, source });
  assert.deepEqual(second, { outcome: "acked", seq: 1 });
  assert.equal(sources, 1, "a drop before ack resends the stored bytes");
  assert.equal(sent[0].body, sent[1].body);
  assert.equal(sent[1].url, "https://cloud.example/v1/host/sync");
  assert.equal(sent[1].auth, undefined);
  assert.equal(sent[1].host, "host_test");
  assert.equal(typeof sent[1].sig, "string");
  assert.equal(sent[1].body.includes("Bearer"), false);
  assert.equal(sent[1].body.includes("zzadaqq"), false);
  assert.equal(sent[1].body.includes("project_paths"), false);
  assert.equal(JSON.parse(sent[1].body).full, true);
  assert.equal([...kv.raw.keys()].some((k) => k.startsWith(PATH_FLAG_PREFIX)), false);
  const third = await syncOnce({ signer: pop, kv, fetch, now: 20_000, source });
  assert.equal(third.outcome, "acked");
  assert.equal(JSON.parse(sent[2].body).full, false);
  assert.equal(sources, 2);
});

test("429 waits at least the last next_sync_seconds and never more than 300s", async () => {
  const kv = mem();
  kv.set(LINK_KEY, JSON.stringify(link()));
  const waits: number[] = [];
  let n = 0;
  const fetch: typeof globalThis.fetch = async () => {
    n++;
    if (n === 1) return ok(1, { next_sync_seconds: 40 });
    const header = n === 2 ? "1" : "1000";
    return new Response(JSON.stringify({ ack_seq: 1 }), { status: 429, headers: { "retry-after": header } });
  };
  await syncOnce({ signer: pop, kv, fetch, now: 1_000, source: () => body() });
  await syncOnce({ signer: pop, kv, fetch, now: 1_000 + 40_000, source: () => body() });
  waits.push(JSON.parse(kv.get(STATE_KEY)!).next_at);
  await syncOnce({ signer: pop, kv, fetch, now: waits[0], source: () => body() });
  const afterCap = JSON.parse(kv.get(STATE_KEY)!).next_at as number;
  assert.equal(waits[0], 1_000 + 40_000 + 40_000, "Retry-After 1s cannot outrun the 40s floor");
  assert.equal(afterCap - waits[0], 300_000);
});

test("401 retries the same seq and 409 forces a new full snapshot at ack+1", async () => {
  const kv = mem();
  kv.set(LINK_KEY, JSON.stringify(link()));
  const seqs: number[] = [];
  let n = 0;
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const batch = JSON.parse(String(init?.body)) as { seq: number; full: boolean };
    seqs.push(batch.seq);
    n++;
    if (n === 1) return new Response("{}", { status: 401 });
    if (n === 2) return new Response(JSON.stringify({ ack_seq: 7, error: "SYNC_GAP" }), { status: 409 });
    assert.equal(batch.full, true);
    return ok(batch.seq);
  };
  await syncOnce({ signer: pop, kv, fetch, now: 0, source: () => body() });
  await syncOnce({ signer: pop, kv, fetch, now: 5_000, source: () => body() });
  const result = await syncOnce({ signer: pop, kv, fetch, now: 5_000, source: () => body() });
  assert.deepEqual(seqs, [1, 1, 8]);
  assert.deepEqual(result, { outcome: "acked", seq: 8 });
});

test("T1129: daemon sync yields to RPC while Git is pending and reads path consent at publication", async (t) => {
  const n = tempNode(t);
  enrol(n.home, { api: "https://cloud.example" });
  n.store.set(LINK_KEY, JSON.stringify(link({ contract: { min: 1, max: 2 }, project_paths: true })));
  n.store.set(PATH_FLAG_PREFIX + KEY, "1");
  registerIdentity(n.store, { name: "worker", role: "builder" });
  const ts = new Date().toISOString();
  n.store.db.prepare("INSERT INTO identity_projects (name, project, first_seen, last_seen) VALUES ('worker',?,?,?)").run(n.home, ts, ts);
  const host = startRpcHost(n, async () => null, { inline: true });
  t.after(() => host.stop());
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  t.mock.method(os, "homedir", () => tmpdir());
  const sync = t.mock.method(childProcess, "execFileSync");
  const git = t.mock.method(childProcess, "execFile", (_file: string, _args: string[], _opts: unknown, done: (err: null, out: string) => void) => {
    started.resolve();
    void release.promise.then(() => done(null, "git@github.com:Example/Widget.git"));
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  let posted = "";
  const pending = syncTick(n, { fetch: async (_url, init) => { posted = String(init?.body); return ok(1); } });
  try {
    assert.ok(await Promise.race([started.promise.then(() => true), pending.then(() => false)]), "Git must run asynchronously");
    const command = Buffer.from(JSON.stringify({ v: 1, id: "probe", verb: "rpc.methods" })).toString("base64");
    const reply = await host.answer(`MBXRPC1 ${command}\n`, {} as Socket);
    assert.equal(JSON.parse(Buffer.from(reply, "base64").toString()).ok, true);
    assert.equal(posted, "");
    n.store.set(PATH_FLAG_PREFIX + KEY, "0");
  } finally { release.resolve(); }
  assert.equal((await pending).outcome, "acked");
  const batch = JSON.parse(posted);
  assert.equal(batch.contract, 2);
  assert.deepEqual(batch.agents.upsert[0].project_keys, [KEY]);
  assert.deepEqual(batch.host.project_paths, []);
  assert.equal(git.mock.callCount(), 1);
  assert.equal(sync.mock.callCount(), 0);
});

test("the daemon tick stays silent without a link, and a linked tick does not send secrets", async (t) => {
  const n = tempNode(t);
  // A real username like "agent" also occurs in the required "agents" field.
  const user = { ...userInfo(), username: "SECRETUSER-9f3a" };
  t.mock.method(os, "userInfo", () => user);
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  const absolute = `${homedir()}/projects/${user.username}/SECRETPATH-9f3a`;
  const ts = "2026-10-05T00:00:00.000Z";
  registerIdentity(n.store, { name: "worker", role: "builder" });
  n.registerAgent("worker", { cli: "grok", role: "builder", description: "SECRETDESC-9f3a" });
  n.store.db.prepare("INSERT INTO identity_projects (name, project, first_seen, last_seen) VALUES (?,?,?,?)").run("worker", absolute, ts, ts);
  n.store.db.prepare("INSERT INTO identity_projects (name, project, first_seen, last_seen) VALUES (?,?,?,?)").run("worker", `${homedir()}/old/SECRETPATH-9f3a`, ts, "2026-10-04T00:00:00.000Z");
  n.store.set(`${PATH_FLAG_PREFIX}${KEY}`, "1");
  const id = ulid();
  n.store.db.prepare(`INSERT INTO messages (id,ts,from_addr,thread,reply_to,kind,subject,body,envelope,origin,trust,authority,received_at)
    VALUES (?,?,?,?,NULL,'task',?,?,?,'local','legacy',NULL,?)`).run(
    id, ts, "lead@fedora", id, "SECRETSUBJECT-9f3a", "SECRETBODY-9f3a",
    JSON.stringify({ meta: { hop: 3 }, body: "SECRETBODY-9f3a", cwd: "/tmp/SECRETCWD-9f3a", path: absolute }), ts);
  n.store.addDelivery(id, "worker", "notified");
  n.store.db.prepare("UPDATE deliveries SET note=? WHERE msg_id=?").run("SECRETNOTE-9f3a", id);
  n.store.db.prepare("INSERT INTO sessions (agent, cli, session_id, cwd, pid, session_key, channel, updated_at) VALUES ('worker','grok',?,?,1,'SECRETKEY-9f3a',0,?)")
    .run("SECRETSESSION-9f3a", "/tmp/SECRETCWD-9f3a", ts);
  n.store.db.prepare(`INSERT INTO identity_leases (name, token, holder_pid, holder_start, key_fp, cli, session_id, claimed_at, heartbeat_at, idle_ttl)
    VALUES ('worker', ?, 1, 'start', 'fp', 'grok', ?, ?, ?, 60000)`).run("SECRETTOKEN-9f3a", "SECRETSESSION-9f3a", Date.now(), Date.now());
  n.store.db.prepare(`INSERT INTO peers (host,pubkey,owner_pubkey,addr,state,code,nonce_local,nonce_remote,created_at) VALUES ('fedora',?,NULL,?,'approved',NULL,NULL,NULL,?)`)
    .run(n.key.publicKey, "https://peer.example/SECRETADDR-9f3a", ts);
  n.store.db.prepare(`INSERT INTO peers (host,pubkey,owner_pubkey,addr,state,code,nonce_local,nonce_remote,created_at) VALUES ('pending',?,NULL,?,'pending',NULL,NULL,NULL,?)`)
    .run(n.key.publicKey, "https://peer.example/SECRETPENDING-9f3a", ts);
  n.store.db.prepare("INSERT INTO policies (id, record, sig, owner_fp, iat, exp, revoked, received_at) VALUES ('bad','not-json-policy','x','dead-beef-dead-beef',?,?,0,?)")
    .run(ts, "2099-01-01T00:00:00.000Z", ts);

  let keyed = 0;
  const keyOf = () => { keyed++; return KEY; };
  const unlinked = await syncTick(n, { now: 0, projectKeyOf: keyOf, fetch: async () => { throw new Error("fetch"); } });
  assert.deepEqual(unlinked, { outcome: "unlinked" });
  assert.equal(keyed, 0);

  const allowed = loadSyncSnapshot(n, { contractAllowsProjectPaths: true }, () => KEY);
  assert.equal(allowed.paths[0]?.absolute, absolute, "the newest checkout is the one that would be shaped");
  assert.deepEqual(loadSyncSnapshot(n, { contractAllowsProjectPaths: false }, () => KEY).paths, []);
  n.store.set(`${PATH_FLAG_PREFIX}${KEY}`, "0");
  assert.deepEqual(loadSyncSnapshot(n, { contractAllowsProjectPaths: true }, () => KEY).paths, []);
  n.store.set(`${PATH_FLAG_PREFIX}${KEY}`, "1");

  const previous = process.env.MBX_RELAY_URL;
  process.env.MBX_RELAY_URL = "https://relay.example/SECRETRELAY-9f3a";
  t.after(() => { if (previous === undefined) delete process.env.MBX_RELAY_URL; else process.env.MBX_RELAY_URL = previous; });
  n.store.set(LINK_KEY, JSON.stringify(link({ project_paths: true })));
  enrol(n.home);
  let posted = "";
  const result = await syncTick(n, {
    now: 0, projectKeyOf: keyOf,
    fetch: async (_url, init) => { posted = String(init?.body); const seq = JSON.parse(posted).seq as number; return ok(seq); },
  });
  assert.equal(result.outcome, "acked");
  for (const secret of ["SECRETBODY-9f3a", "SECRETSUBJECT-9f3a", "SECRETNOTE-9f3a", "SECRETDESC-9f3a", "SECRETSESSION-9f3a", "SECRETCWD-9f3a", "SECRETTOKEN-9f3a", "SECRETKEY-9f3a", "SECRETADDR-9f3a", "SECRETPENDING-9f3a", "SECRETRELAY-9f3a", "SECRETPATH-9f3a", "not-json-policy", "dead-beef-dead-beef", homedir()]) {
    assert.equal(posted.includes(secret), false, secret);
  }
  assert.equal(posted.includes(user.username), false, "username");
  const batch = JSON.parse(posted) as { full: boolean; contract: number; host: { project_paths?: unknown; relay: { enrolled: boolean; last_pull_at: null }; peers: { host_name: string }[] }; agents: { upsert: { cli: string; state: string; holder: { cli: string } | null }[] }; threads: { upsert: { flags: unknown[]; trust: string[]; subject_hash: null; max_relay_depth: number }[] } };
  assert.equal(batch.full, true);
  assert.equal(batch.contract, 1);
  assert.equal(batch.host.project_paths, undefined);
  assert.equal(batch.host.relay.enrolled, true);
  assert.equal(batch.host.relay.last_pull_at, null);
  assert.deepEqual(batch.host.peers.map((peer) => peer.host_name), ["fedora"]);
  // T1080: grok is an allowlisted harness, so the agent and its holder keep it (before, they went as "unknown").
  assert.equal(batch.agents.upsert[0].cli, "grok");
  assert.equal(batch.agents.upsert[0].holder?.cli, "grok");
  assert.equal(batch.agents.upsert[0].state, "live");
  assert.deepEqual(batch.threads.upsert[0].flags, []);
  assert.deepEqual(batch.threads.upsert[0].trust, ["unverified"]);
  assert.equal(batch.threads.upsert[0].subject_hash, null);
  assert.equal(batch.threads.upsert[0].max_relay_depth, 3);
  assert.equal(posted.includes(`"harness_cli":"grok"`) || posted.includes(`"harness_cli": "grok"`), true);
  assert.equal(posted.includes(fingerprint(n.key.publicKey)), true);
});

test("a local policy path is not sent and an invalid policy reason is not sent", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-sync-pol-"));
  createOwnerKey(home, PASS);
  const n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true }); });
  const owner = unlockOwnerKey(home, PASS);
  const secret = `${homedir()}/SECRET-POLICY-PATH`;
  const rec = makePolicy({ level: "collaborate", agents: ["worker"], hosts: ["alpha"], projects: [secret, KEY], ownerPub: owner.publicKey });
  assert.equal(acceptSigned(n.store.db, { rec, sig: signData(owner.privateKey, canonical(rec)) }, n.host), null);
  n.store.set(LINK_KEY, JSON.stringify(link()));
  enrol(home);
  let posted = "";
  const result = await syncTick(n, {
    now: 0, projectKeyOf: () => undefined,
    fetch: async (_url, init) => { posted = String(init?.body); return ok(JSON.parse(posted).seq as number); },
  });
  assert.equal(result.outcome, "acked");
  assert.equal(posted.includes("SECRET-POLICY-PATH"), false);
  assert.equal(posted.includes(homedir()), false);
  const policies = JSON.parse(posted).policies.upsert as { project_keys: string[]; has_local_scope: boolean; source: string }[];
  assert.equal(policies.length, 1);
  assert.deepEqual(policies[0].project_keys, [KEY]);
  assert.equal(policies[0].has_local_scope, true);
  assert.equal(policies[0].source, "cli");
  assert.deepEqual(policyScope([secret, KEY]), { project_keys: [KEY], has_local_scope: true });
});

test("readLink keeps project_leads only when it is true", () => {
  const kv = mem();
  kv.set(LINK_KEY, JSON.stringify({ ...link(), project_leads: "yes", project_paths: 1, extra: true }));
  const stripped = readLink((k) => kv.get(k));
  assert.equal(stripped?.project_leads, undefined);
  assert.equal(stripped?.project_paths, undefined);
  assert.equal("extra" in (stripped ?? {}), false);
  kv.set(LINK_KEY, JSON.stringify(link({ project_leads: true, project_paths: true })));
  const kept = readLink((k) => kv.get(k));
  assert.equal(kept?.project_leads, true);
  assert.equal(kept?.project_paths, true);
});

test("T446: a {1,2} ack raises a max-1 link and the next batch carries leads; a {1,1} ack leaves it", async () => {
  const lead = { project_key: KEY, agent: "agentmbx-lead", host: "alpha", exp: "2026-11-05T00:00:00.000Z", id: ulid(1_700_000_000_000) };
  const spoken: number[] = [];
  const carried: boolean[] = [];
  const post = async (kv: ReturnType<typeof mem>, now: number, ackMin: number, ackMax: number) => syncOnce({
    signer: pop, kv, now,
    fetch: async (_url, init) => {
      const batch = JSON.parse(String(init?.body)) as { contract: number; seq: number; host: { project_leads?: unknown; project_paths?: unknown } };
      spoken.push(batch.contract);
      carried.push(Array.isArray(batch.host.project_leads) && batch.host.project_leads.length === 1);
      assert.equal(batch.host.project_paths, undefined);
      return ok(batch.seq, { contract: { min: ackMin, max: ackMax } });
    },
    source: () => ({ ...body(), leads: [lead] }),
  });

  const kv = mem();
  kv.set(LINK_KEY, JSON.stringify({ ...link(), token: "keep-me" }));
  const raised = await post(kv, 0, 1, 2);
  assert.equal(raised.outcome, "acked");
  const stored = JSON.parse(kv.raw.get(LINK_KEY)!) as { contract: { min: number; max: number }; project_leads?: unknown; project_paths?: unknown; token?: unknown };
  assert.deepEqual(stored.contract, { min: 1, max: 2 });
  assert.equal(stored.project_leads, true);
  assert.equal(stored.project_paths, undefined);
  assert.equal(stored.token, "keep-me");
  const next = await post(kv, 60_000, 1, 2);
  assert.equal(next.outcome, "acked");
  assert.deepEqual(spoken, [1, 2], "the link starts at contract 1 and the next batch speaks 2");
  assert.deepEqual(carried, [false, true], "leads ride the batch after the {1,2} ack");

  spoken.length = 0;
  carried.length = 0;
  const oldKv = mem();
  oldKv.set(LINK_KEY, JSON.stringify(link()));
  const stayed = await post(oldKv, 0, 1, 1);
  assert.equal(stayed.outcome, "acked");
  const again = await post(oldKv, 60_000, 1, 1);
  assert.equal(again.outcome, "acked");
  assert.deepEqual(spoken, [1, 1]);
  assert.deepEqual(carried, [false, false]);
  const oldStored = JSON.parse(oldKv.raw.get(LINK_KEY)!) as { contract: { min: number; max: number }; project_leads?: unknown; project_paths?: unknown };
  assert.deepEqual(oldStored.contract, { min: 1, max: 1 });
  assert.equal(oldStored.project_leads, undefined);
  assert.equal(oldStored.project_paths, undefined);
});

test("T446: an ack of {1,1} lowers a max-2 link and the next batch is contract 1", async () => {
  const kv = mem();
  kv.set(LINK_KEY, JSON.stringify({ ...link({ contract: { min: 1, max: 2 }, project_leads: true }), token: "keep-me" }));
  const spoken: number[] = [];
  const post = async (now: number, ackMin: number, ackMax: number) => syncOnce({
    signer: pop, kv, now,
    fetch: async (_url, init) => {
      const batch = JSON.parse(String(init?.body)) as { contract: number; seq: number; host: { project_paths?: unknown } };
      spoken.push(batch.contract);
      assert.equal(batch.host.project_paths, undefined);
      return ok(batch.seq, { contract: { min: ackMin, max: ackMax } });
    },
    source: () => body(),
  });
  const rejected = await post(0, 1, 1);
  assert.equal(rejected.outcome, "sync.contract");
  const stored = JSON.parse(kv.raw.get(LINK_KEY)!) as { contract: { min: number; max: number }; project_leads?: unknown; project_paths?: unknown; token?: unknown };
  assert.deepEqual(stored.contract, { min: 1, max: 1 });
  assert.equal(stored.project_leads, true);
  assert.equal(stored.project_paths, undefined);
  assert.equal(stored.token, "keep-me");
  const next = await post(60_000, 1, 1);
  assert.equal(next.outcome, "acked");
  assert.deepEqual(spoken, [2, 1]);

  const above = mem();
  above.set(LINK_KEY, JSON.stringify(link({ contract: { min: 1, max: 2 }, project_leads: true })));
  const untouched = await syncOnce({
    signer: pop, kv: above, now: 0,
    fetch: async (_url, init) => {
      const batch = JSON.parse(String(init?.body)) as { seq: number };
      return ok(batch.seq, { contract: { min: 5, max: 6 } });
    },
    source: () => body(),
  });
  assert.equal(untouched.outcome, "sync.contract");
  const same = JSON.parse(above.raw.get(LINK_KEY)!) as { contract: { min: number; max: number }; project_leads?: unknown };
  assert.deepEqual(same.contract, { min: 1, max: 2 });
  assert.equal(same.project_leads, true);
});

test("a console command that names project_leads is refused", async () => {
  const kv = mem();
  kv.set(LINK_KEY, JSON.stringify(link()));
  const audits: string[] = [];
  const result = await syncOnce({ signer: pop,
    kv, now: 0, fetch: async () => ok(1, { commands: [{ op: "set", project_leads: true }] }), source: () => body(),
    audit: (event, detail) => { audits.push(`${event}:${String(detail.code)}`); },
  });
  assert.equal(result.outcome, "acked");
  assert.ok(audits.includes("sync.command:OP_NOT_ALLOWED_FROM_CONSOLE"));
});

test("loadSyncSnapshot keeps one allowlisted lead per project key and drops a project with no key", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-sync-lead-"));
  createOwnerKey(home, PASS);
  const n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true }); });
  const owner = unlockOwnerKey(home, PASS);
  const keyed = `${homedir()}/SECRET-LEAD-PATH`;
  const bare = `${homedir()}/SECRET-LEAD-NOKEY`;
  const sign = (project: string, agent: string) => {
    const rec = makeLead({ project, agent, host: "alpha", ownerPub: owner.publicKey });
    storeLead(n, rec, signData(owner.privateKey, canonical(rec)));
    return rec;
  };
  const kept = sign(keyed, "agentmbx-lead");
  sign(bare, "other-lead");
  const sameKey = makeLead({ project: `${keyed}/other`, agent: "second-lead", host: "alpha", ownerPub: owner.publicKey });
  storeLead(n, sameKey, signData(owner.privateKey, canonical(sameKey)));
  const keyOf = (project: string) => project === bare ? undefined : KEY;
  const snap = loadSyncSnapshot(n, { contractAllowsProjectPaths: false }, keyOf);
  assert.deepEqual(snap.leads, [{ project_key: KEY, agent: "agentmbx-lead", host: "alpha", exp: kept.exp, id: kept.id }]);
  assert.equal(JSON.stringify(snap.leads).includes(keyed), false);
  assert.equal(JSON.stringify(snap.leads).includes("SECRET-LEAD"), false);
  const expired = makeLead({ project: `${homedir()}/expired`, agent: "stale-lead", host: "alpha", ownerPub: owner.publicKey, now: new Date(Date.now() - 10_000), ttlMs: 1000 });
  storeLead(n, expired, signData(owner.privateKey, canonical(expired)));
  assert.equal(loadSyncSnapshot(n, { contractAllowsProjectPaths: false }, keyOf).leads.length, 1);
});

function popLines(input: { apiOrigin: string; hostId: string; body: string; timestamp: string; nonce: string }): string {
  const hash = createHash("sha256").update(input.body).digest("hex");
  return ["agentmbx-sync-pop-v1", input.apiOrigin, input.hostId, "POST", "/v1/host/sync", hash, input.timestamp, input.nonce].join("\n");
}

test("POST /v1/host/sync is signed with the frozen sync-pop-v1 string", async () => {
  const key = generateKeyPair();
  let n = 0;
  const signer: SyncSigner = {
    hostId: "host_exact",
    apiOrigin: "https://api.agentmbx.test",
    sign: (message) => signData(key.privateKey, message),
    timestamp: () => 1_710_000_000 + n,
    nonce: () => Buffer.alloc(32, n++).toString("base64url"),
  };
  const kv = mem();
  kv.set(LINK_KEY, JSON.stringify(link()));
  let captured: { headers: Record<string, string>; body: string } | undefined;
  const result = await syncOnce({
    signer, kv, fetch: async (_url, init) => {
      captured = { headers: init?.headers as Record<string, string>, body: String(init?.body) };
      return ok(1);
    }, now: 0, source: () => body(),
  });
  assert.equal(result.outcome, "acked");
  assert.ok(captured);
  const timestamp = "1710000000";
  const nonce = Buffer.alloc(32, 0).toString("base64url");
  const message = popLines({ apiOrigin: "https://api.agentmbx.test", hostId: "host_exact", body: captured.body, timestamp, nonce });
  assert.equal(message.endsWith("\n"), false);
  assert.equal(syncPopString({ apiOrigin: "https://api.agentmbx.test", hostId: "host_exact", body: captured.body, timestamp, nonce }), message);
  assert.equal(captured.headers["content-type"], "application/json");
  assert.equal(captured.headers["X-MBX-Host-Id"], "host_exact");
  assert.equal(captured.headers["X-MBX-Timestamp"], timestamp);
  assert.equal(captured.headers["X-MBX-Nonce"], nonce);
  assert.equal(captured.headers.authorization, undefined);
  assert.equal(captured.headers.Authorization, undefined);
  assert.equal(verifyData(key.publicKey, message, captured.headers["X-MBX-Signature"]), true);
});

test("a retried pending body is signed again with a fresh timestamp and nonce", async () => {
  const key = generateKeyPair();
  let n = 7;
  const signer: SyncSigner = {
    hostId: "host_retry",
    apiOrigin: "https://api.agentmbx.test",
    sign: (message) => signData(key.privateKey, message),
    timestamp: () => 1_710_000_000 + n,
    nonce: () => Buffer.alloc(32, n++).toString("base64url"),
  };
  const kv = mem();
  kv.set(LINK_KEY, JSON.stringify(link()));
  const seen: { body: string; timestamp: string; nonce: string; sig: string }[] = [];
  const fetch: typeof globalThis.fetch = async (_url, init) => {
    const headers = init?.headers as Record<string, string>;
    seen.push({
      body: String(init?.body),
      timestamp: headers["X-MBX-Timestamp"] ?? "",
      nonce: headers["X-MBX-Nonce"] ?? "",
      sig: headers["X-MBX-Signature"] ?? "",
    });
    return seen.length === 1 ? ok(0, {}, 500) : ok(1);
  };
  const first = await syncOnce({ signer, kv, fetch, now: 0, source: () => body() });
  assert.equal(first.outcome, "retry");
  const second = await syncOnce({ signer, kv, fetch, now: 60_000, source: () => body() });
  assert.equal(second.outcome, "acked");
  assert.equal(seen.length, 2);
  assert.equal(seen[0]!.body, seen[1]!.body);
  assert.notEqual(seen[0]!.nonce, seen[1]!.nonce);
  assert.notEqual(seen[0]!.timestamp, seen[1]!.timestamp);
  for (const row of seen) {
    const message = popLines({ apiOrigin: "https://api.agentmbx.test", hostId: "host_retry", body: row.body, timestamp: row.timestamp, nonce: row.nonce });
    assert.equal(verifyData(key.publicKey, message, row.sig), true);
  }
});

test("newSyncNonce is 32 bytes of base64url", () => {
  const a = newSyncNonce();
  const b = newSyncNonce();
  assert.equal(Buffer.from(a, "base64url").length, 32);
  assert.notEqual(a, b);
  assert.match(a, /^[A-Za-z0-9_-]+$/);
});

test("readLink ignores a stored bearer and the request sends none", async () => {
  const kv = mem();
  kv.set(LINK_KEY, JSON.stringify({ ...link(), token: "sekret-token-value" }));
  const got = readLink(kv.get.bind(kv));
  assert.ok(got);
  assert.equal("token" in got, false);
  let auth: string | undefined = "unset";
  const result = await syncOnce({
    signer: pop, kv, fetch: async (_url, init) => {
      const headers = init?.headers as Record<string, string>;
      auth = headers.authorization ?? headers.Authorization;
      return ok(1);
    }, now: 0, source: () => body(),
  });
  assert.equal(result.outcome, "acked");
  assert.equal(auth, undefined);
  assert.equal(kv.raw.get(LINK_KEY)?.includes("sekret-token-value"), true);
});

test("syncOnce does not fetch when no signer is injected", async () => {
  const kv = mem();
  kv.set(LINK_KEY, JSON.stringify(link()));
  let fetches = 0;
  const result = await syncOnce({
    kv, fetch: async () => { fetches += 1; return ok(1); }, now: 0, source: () => body(),
  });
  assert.equal(result.outcome, "unlinked");
  assert.equal(fetches, 0);
});

test("a linked daemon tick does not fetch without enrolment and the cloud key", async (t) => {
  const n = tempNode(t);
  let fetches = 0;
  n.store.set(LINK_KEY, JSON.stringify(link()));
  const result = await syncTick(n, { fetch: async () => { fetches += 1; return ok(1); }, now: 0 });
  assert.equal(result.outcome, "unlinked");
  assert.equal(fetches, 0);
});

test("the daemon tick signs the api origin and sends no bearer", async (t) => {
  const n = tempNode(t);
  const key = enrol(n.home, { api: "https://api.agentmbx.test/ignored-path" });
  let captured: { headers: Record<string, string>; body: string } | undefined;
  n.store.set(LINK_KEY, JSON.stringify(link()));
  const result = await syncTick(n, {
    fetch: async (_url, init) => {
      captured = { headers: init?.headers as Record<string, string>, body: String(init?.body) };
      return ok(1);
    },
    now: 1_710_000_000_000,
  });
  assert.equal(result.outcome, "acked");
  assert.ok(captured);
  assert.equal(captured.headers.authorization, undefined);
  assert.equal(captured.headers["X-MBX-Host-Id"], "host_test");
  assert.equal(captured.headers["X-MBX-Timestamp"], "1710000000");
  const message = popLines({
    apiOrigin: "https://api.agentmbx.test",
    hostId: "host_test",
    body: captured.body,
    timestamp: captured.headers["X-MBX-Timestamp"] ?? "",
    nonce: captured.headers["X-MBX-Nonce"] ?? "",
  });
  assert.equal(message.includes("/ignored-path"), false);
  assert.equal(verifyData(key.publicKey, message, captured.headers["X-MBX-Signature"] ?? ""), true);
});

test("T640: a {1,3} ack raises the link and the next batch speaks 3 carrying repo; an old cloud keeps contract 2 without it", async () => {
  const repoAgent = { name: "worker", role: "builder", cli: "claude", state: "live" as const, unread: 0, missed: 0, project_keys: [KEY], holder: null, last_seen_at: null,
    repo: { key: KEY, worktrees: 2 } };
  const spoken: number[] = [];
  const carried: unknown[] = [];
  const post = async (kv: ReturnType<typeof mem>, now: number, ackMin: number, ackMax: number) => syncOnce({
    signer: pop, kv, now,
    fetch: async (_url, init) => {
      const batch = JSON.parse(String(init?.body)) as { contract: number; seq: number; agents?: { upsert: { repo?: unknown }[] } };
      spoken.push(batch.contract);
      carried.push(batch.agents?.upsert?.[0]?.repo);
      return ok(batch.seq, { contract: { min: ackMin, max: ackMax } });
    },
    source: () => ({ ...body(), agents: [repoAgent] }),
  });

  const kv = mem();
  kv.set(LINK_KEY, JSON.stringify({ ...link(), token: "keep-me" }));
  assert.equal((await post(kv, 0, 1, 3)).outcome, "acked");
  const stored = JSON.parse(kv.raw.get(LINK_KEY)!) as { contract: { min: number; max: number }; token?: unknown };
  assert.deepEqual(stored.contract, { min: 1, max: 3 });
  assert.equal(stored.token, "keep-me");
  assert.equal((await post(kv, 60_000, 1, 3)).outcome, "acked");
  assert.deepEqual(spoken, [1, 3], "the link starts at contract 1 and the next batch speaks 3");
  assert.deepEqual(carried, [undefined, { project_key: KEY, worktree_count: 2 }], "repo rides only the contract-3 batch");

  spoken.length = 0; carried.length = 0;
  const oldKv = mem();
  oldKv.set(LINK_KEY, JSON.stringify(link({ contract: { min: 1, max: 2 }, project_leads: true })));
  assert.equal((await post(oldKv, 0, 1, 2)).outcome, "acked");
  assert.equal((await post(oldKv, 60_000, 1, 2)).outcome, "acked");
  assert.deepEqual(spoken, [2, 2], "an older cloud keeps receiving contract 2");
  assert.deepEqual(carried, [undefined, undefined], "repo is never sent below contract 3");
});

test("T789: after an offline gap the host rebuilds its record instead of re-sending a stale body as current", async () => {
  const kv = mem();
  kv.set(LINK_KEY, JSON.stringify(link()));
  const sent: string[] = [];
  let up = false;
  const fetch: typeof globalThis.fetch = async (_input, init) => {
    sent.push(String(init?.body));
    if (!up) throw new Error("offline");
    return ok(JSON.parse(String(init?.body)).seq as number);
  };
  let sources = 0;
  const source = () => { sources++; return body(); };
  assert.equal((await syncOnce({ signer: pop, kv, fetch, now: 0, source })).outcome, "retry");
  const audits: string[] = [];
  up = true;
  const back = await syncOnce({ signer: pop, kv, fetch, now: 10 * 60_000, source, audit: (e) => { audits.push(e); } });
  assert.deepEqual(back, { outcome: "acked", seq: 1 }, "same seq, so a cloud that never saw the old body accepts it");
  assert.equal(sources, 2, "the record was rebuilt from current state");
  assert.notEqual(sent[1], sent[0]);
  assert.equal(JSON.parse(sent[1]).full, true);
  assert.ok(audits.includes("sync.rebuilt"));
});

test("T788: the sync report carries the real relay pull time and flags stranded mail", (t) => {
  const n = tempNode(t);
  n.registerAgent("gone", { role: "developer", cli: "claude" });
  n.send({ from: "boss", to: ["gone"], subject: "s1", body: "b" });
  n.store.db.prepare(`INSERT INTO identity_leases (name,token,holder_pid,holder_start,key_fp,cli,session_id,claimed_at,heartbeat_at,idle_ttl,released_at,release_reason)
    VALUES ('gone','tok',4242,'ps-utc:old','aaaa-bbbb-cccc-dddd','claude','sess-gone-1',?,?,?,?,'released')`)
    .run(Date.now() - 86_400_000, Date.now() - 3_600_000, 30 * 60_000, Date.now() - 3_600_000);
  const before = loadSyncSnapshot(n, { contractAllowsProjectPaths: false });
  assert.equal(before.host.relay_last_pull_at, null);
  assert.deepEqual(before.agents.find((a) => a.name === "gone")?.issues, ["stranded_mail"]);
  const pulled = "2026-12-12T10:00:00.000Z";
  n.store.set("relay.last_pull_at", pulled);
  const snap = loadSyncSnapshot(n, { contractAllowsProjectPaths: false });
  assert.equal(snap.host.relay_enrolled, true, "a host that pulls from a relay reports itself enrolled");
  const projected = projectSync({ ...snap, now: "2026-12-12T10:00:05.000Z", seq: 1, full: true, contract: 1, contractAllowsProjectPaths: false, contractAllowsProjectLeads: false, contractAllowsRepo: false, sentReceipts: [] });
  assert.equal(projected.ok, true);
  const report = JSON.parse(projected.ok ? projected.body : "{}") as { host: { relay: unknown }; agents: { upsert: { name: string; issues: string[] }[] } };
  assert.deepEqual(report.host.relay, { enrolled: true, last_pull_at: pulled });
  assert.deepEqual(report.agents.upsert.find((a) => a.name === "gone")?.issues, ["stranded_mail"]);
});
