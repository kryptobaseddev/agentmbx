import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { Store } from "../src/store.ts";
import { IdentityLeases } from "../src/identity-leases.ts";
import { readProcsFresh } from "../src/proc.ts";
import { fingerprint, generateKeyPair, verifyData } from "../src/crypto.ts";
import { hostRequestMessage } from "../src/nexus-presence.ts";
import { readMailboxCheckMetadata, sendMailboxCheckReceipt, buildMailboxCheckReceipt, type MailboxCheckBody, type SignedMailboxCheck, captureMailboxCheck, commitMailboxCheck, mailboxCheckForProof, readSessionPresenceMetadata, sendSessionPresenceReceipt, buildSessionPresenceReceipt, sessionPresenceDigest, sessionPresenceMessage, type SessionPresenceAuthority, type SessionPresenceBody } from "../src/nexus-session-presence.ts";

// Shared synthetic Nexus verifier vector (public key/signature only).
const vector: SessionPresenceBody = {
  "agent": "lead",
  "device_id": "00000000-0000-7000-8000-000000000004",
  "enrolment_id": "00000000-0000-7000-8000-000000000001",
  "expires_at": "2026-12-31T19:21:00.000Z",
  "heartbeat_at": "2026-12-31T19:20:00.000Z",
  "holder_session_epoch": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "host_key_epoch": 3,
  "mailbox": "lead@fixture-box",
  "nonce": "fixture_nonce_00000001",
  "organization_id": "00000000-0000-7000-8000-000000000002",
  "owner_id": "00000000-0000-7000-8000-000000000003",
  "state": "active",
  "version": "agentmbx.session-presence/v1"
};
test("cross-repo canonical signed session vector", () => {
  assert.equal(sessionPresenceDigest(vector), "607668119ab5958b592a4e7fa33930778b508b1c2ede7311d731c18ba49f26e2");
  assert.equal(verifyData("6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw", sessionPresenceMessage(vector, "607668119ab5958b592a4e7fa33930778b508b1c2ede7311d731c18ba49f26e2"), "xdDfG8buFL64JAEuD1jgH-UFAaFIubFvGzFTcPwiOiHvSEoid6wOyax0TdLohg7-Z-FJxBL4zruhkWl7tXqGBQ"), true);
});

test("cross-repo v2 exact check vector uses separate domain and canonical checked time", () => {
  const body: MailboxCheckBody = {...vector,version:"agentmbx.session-presence/v2",mailbox_checked_at:"2026-12-31T19:20:03.000Z",nonce:"fixture_nonce_00000002"};
  const digest="ce09ea7f6c752b715c7c62a3115678fc8959bbc54608cf9c8b6f624bc3086f28";
  const sig="nnIoKf8CoOmZYac3BSc046OMJYY7Xk2O9rX3TLEDwz0r5DOYekOXxDFFDD97EQNv0uzhwtzoPA9kxrAMi0F1Bg";
  assert.equal(sessionPresenceDigest(body),digest);
  assert.equal(verifyData("6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw",sessionPresenceMessage(body,digest),sig),true);
  assert.equal(verifyData("6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw",sessionPresenceMessage(vector,digest),sig),false);
});

test("signs only the actual current local lease and verified native holder, not inventory or a parked question", () => {
  const home = mkdtempSync(join(tmpdir(), "mbx-session-proof-"));
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE identity_leases (name TEXT PRIMARY KEY, token TEXT, holder_pid INTEGER, holder_start TEXT, key_fp TEXT, cli TEXT, session_id TEXT, claimed_at INTEGER, heartbeat_at INTEGER, idle_ttl INTEGER, released_at INTEGER, release_reason TEXT); CREATE TABLE sessions (agent TEXT, cli TEXT, session_id TEXT, pid INTEGER, pid_start TEXT, session_key TEXT)");
    const key = generateKeyPair(), now = Date.parse("2026-12-31T19:20:05.000Z"), heartbeat = now - 5_000;
    const authority: SessionPresenceAuthority = {
      organization_id: vector.organization_id, owner_id: vector.owner_id, device_id: vector.device_id, enrolment_id: vector.enrolment_id,
      host_name: "fixture-box", host_key_epoch: 3, ed25519_pub: Buffer.from(key.publicKey, "base64").toString("base64url"),
      api_url: "https://example.test", expires_at: new Date(now + 60_000).toISOString(), active: true, unique: true,
    };
    writeFileSync(join(home, "nexus.json"), JSON.stringify({ enrolment_id: authority.enrolment_id, api_url: authority.api_url }));
    const sessionKey = Buffer.alloc(32, 2).toString("base64");
    db.prepare("INSERT INTO identity_leases VALUES (?,?,?,?,?,?,?,?,?,?,?,?)").run("lead", "synthetic-lease-token", 111, "birth-holder", fingerprint(sessionKey), "claude", "native-session", heartbeat - 1_000, heartbeat, 600_000, null, null);
    db.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?)").run("lead", "claude", "native-session", 222, "birth-native", sessionKey);
    const node = { home, host: "fixture-box", key, store: { db, get: () => undefined } } as unknown as Parameters<typeof buildSessionPresenceReceipt>[0];
    const deps = { nowMs: now, nonce: () => "fixture_nonce_00000001", inspect: () => new Map([[111, { alive: true, start: "birth-holder" }], [222, { alive: true, start: "birth-native" }]]) };
    const proof = buildSessionPresenceReceipt(node, authority, "lead", deps);
    assert.ok(proof);
    assert.equal(proof.body.heartbeat_at, new Date(heartbeat).toISOString());
    assert.match(proof.body.holder_session_epoch, /^[0-9a-f]{64}$/);
    assert.ok(!JSON.stringify(proof).includes("native-session"));
    assert.equal(proof.body.mailbox, "lead@fixture-box");
    assert.equal(verifyData(key.publicKey, sessionPresenceMessage(proof.body, proof.body_sha256), proof.signature), true);
    assert.ok(!JSON.stringify(proof).includes("synthetic-lease-token"));
    assert.equal(buildSessionPresenceReceipt(node, authority, "absent", deps), null);
    assert.equal(buildSessionPresenceReceipt(node, null, "lead", deps), null);
    assert.equal(buildSessionPresenceReceipt(node, { ...authority, unique: false }, "lead", deps), null);
    assert.equal(buildSessionPresenceReceipt(node, { ...authority, enrolment_id: vector.device_id }, "lead", deps), null);
    assert.equal(buildSessionPresenceReceipt(node, authority, "lead", { ...deps, nowMs: now + 60_000 }), null);
    assert.equal(buildSessionPresenceReceipt(node, authority, "lead", { ...deps, inspect: () => new Map([[111, { alive: true, start: "wrong-birth" }]]) }), null);
    // moveSession preserves the token but changes the exact native session. Its epoch must change.
    db.prepare("UPDATE identity_leases SET session_id=?,heartbeat_at=? WHERE name=?").run("native-session-2", heartbeat + 1, "lead");
    db.prepare("UPDATE sessions SET session_id=? WHERE agent=?").run("native-session-2", "lead");
    const moved = buildSessionPresenceReceipt(node, authority, "lead", deps);
    assert.ok(moved);
    assert.notEqual(moved.body.holder_session_epoch, proof.body.holder_session_epoch);
    const newKey = Buffer.alloc(32, 3).toString("base64");
    // adoptKey preserves token/session; without matching native session_key proof fails closed.
    db.prepare("UPDATE identity_leases SET key_fp=?,heartbeat_at=? WHERE name=?").run(fingerprint(newKey), heartbeat + 2, "lead");
    assert.equal(buildSessionPresenceReceipt(node, authority, "lead", deps), null);
    db.prepare("UPDATE sessions SET session_key=? WHERE agent=?").run(newKey, "lead");
    const adopted = buildSessionPresenceReceipt(node, authority, "lead", deps);
    assert.ok(adopted);
    assert.notEqual(adopted.body.holder_session_epoch, moved.body.holder_session_epoch);
    // Native process rebound under the same ID must also change the epoch.
    db.prepare("UPDATE sessions SET pid_start=? WHERE agent=?").run("new-native-birth", "lead");
    assert.equal(buildSessionPresenceReceipt(node, authority, "lead", deps), null);
    const reboundDeps = { ...deps, inspect: () => new Map([[111, { alive: true, start: "birth-holder" }], [222, { alive: true, start: "new-native-birth" }]]) };
    const rebound = buildSessionPresenceReceipt(node, authority, "lead", reboundDeps);
    assert.ok(rebound);
    assert.notEqual(rebound.body.holder_session_epoch, adopted.body.holder_session_epoch);
    // A concurrent holder change during inspection cannot sign the previous lease.
    assert.equal(buildSessionPresenceReceipt(node, authority, "lead", { ...reboundDeps, inspect: () => {
      db.prepare("UPDATE identity_leases SET token=? WHERE name=?").run("replacement-token", "lead");
      return reboundDeps.inspect();
    } }), null);
    db.prepare("UPDATE identity_leases SET released_at=? WHERE name=?").run(now, "lead");
    assert.equal(buildSessionPresenceReceipt(node, authority, "lead", deps), null);
  } finally { db.close(); rmSync(home, { recursive: true, force: true }); }
});

test("real Store and fresh OS process proof refuse a holder after it exits", async () => {
  const home = mkdtempSync(join(tmpdir(), "mbx-session-proof-real-"));
  const store = new Store(home);
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore" });
  try {
    await once(child, "spawn");
    const pid = child.pid;
    assert.ok(pid);
    const processEvidence = readProcsFresh([pid]).get(pid);
    assert.ok(processEvidence && processEvidence !== "gone");
    const now = Date.now(), key = generateKeyPair(), sessionKey = Buffer.alloc(32, 4).toString("base64");
    const authority: SessionPresenceAuthority = {
      organization_id: vector.organization_id, owner_id: vector.owner_id, device_id: vector.device_id, enrolment_id: vector.enrolment_id,
      host_name: "fixture-box", host_key_epoch: 3, ed25519_pub: Buffer.from(key.publicKey, "base64").toString("base64url"),
      api_url: "https://example.test", expires_at: new Date(now + 60000).toISOString(), active: true, unique: true,
    };
    writeFileSync(join(home, "nexus.json"), JSON.stringify({ enrolment_id: authority.enrolment_id, api_url: authority.api_url }));
    store.db.prepare("INSERT INTO identity_leases (name,token,holder_pid,holder_start,key_fp,cli,session_id,claimed_at,heartbeat_at,idle_ttl) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run("lead", "synthetic-live-token", pid, processEvidence.start, fingerprint(sessionKey), "claude", "native-session", now, now, 600000);
    store.db.prepare("INSERT INTO sessions (agent,cli,session_id,pid,pid_start,session_key,updated_at) VALUES (?,?,?,?,?,?,?)")
      .run("lead", "claude", "native-session", pid, processEvidence.start, sessionKey, new Date(now).toISOString());
    const node = { home, host: "fixture-box", key, store };
    const original = buildSessionPresenceReceipt(node, authority, "lead");
    assert.ok(original);
    const leases = new IdentityLeases(store, { clock: () => now, inspect: (p) => {
      const v = readProcsFresh([p]).get(p);
      return v && v !== "gone" ? { alive: true, start: v.start } : { alive: v === "gone" ? false : null, start: null };
    } });
    // Actual production moveSession/adopt preserve both token and heartbeat. The wire epoch changes,
    // but a durable monotonic fence must wait for an actual later renewal before accepting it.
    const movedLease = leases.moveSession("lead", "synthetic-live-token", "native-session-2");
    assert.equal(movedLease.heartbeat_at, now);
    store.db.prepare("UPDATE sessions SET session_id=? WHERE agent=?").run("native-session-2", "lead");
    const moved = buildSessionPresenceReceipt(node, authority, "lead");
    assert.ok(moved);
    assert.notEqual(moved.body.holder_session_epoch, original.body.holder_session_epoch);
    assert.equal(moved.body.heartbeat_at, original.body.heartbeat_at);
    const changedKey = Buffer.alloc(32, 5).toString("base64");
    assert.equal(leases.adopt("lead", "synthetic-live-token", { pid, start: processEvidence.start, keyFp: fingerprint(changedKey), cli: "claude", sessionId: "native-session-2" }), true);
    assert.equal(buildSessionPresenceReceipt(node, authority, "lead"), null);
    store.db.prepare("UPDATE sessions SET session_key=? WHERE agent=?").run(changedKey, "lead");
    const adopted = buildSessionPresenceReceipt(node, authority, "lead");
    assert.ok(adopted);
    assert.notEqual(adopted.body.holder_session_epoch, moved.body.holder_session_epoch);
    assert.equal(adopted.body.heartbeat_at, moved.body.heartbeat_at);
    // If the same token/session/key goes A→B→A it is the same retired opaque epoch, not a new generation.
    // The durable server fence must refuse until a fresh lease token; this signer cannot assert that history.
    assert.equal(leases.adopt("lead", "synthetic-live-token", { pid, start: processEvidence.start, keyFp: fingerprint(sessionKey), cli: "claude", sessionId: "native-session-2" }), true);
    leases.moveSession("lead", "synthetic-live-token", "native-session");
    store.db.prepare("UPDATE sessions SET session_id=?,session_key=? WHERE agent=?").run("native-session", sessionKey, "lead");
    const returned = buildSessionPresenceReceipt(node, authority, "lead");
    assert.ok(returned);
    assert.equal(returned.body.holder_session_epoch, original.body.holder_session_epoch);
    // Same ticks but different Linux boot ID cannot prove this holder is the recorded native process.
    store.db.prepare("UPDATE identity_leases SET holder_start=? WHERE name=?").run("linux:old-boot:123", "lead");
    store.db.prepare("UPDATE sessions SET pid_start=? WHERE agent=?").run("linux:old-boot:123", "lead");
    assert.equal(buildSessionPresenceReceipt(node, authority, "lead", { inspect: () => new Map([[pid, { alive: true, start: "linux:new-boot:123" }]]) }), null);
    store.db.prepare("UPDATE identity_leases SET holder_start=? WHERE name=?").run(processEvidence.start, "lead");
    store.db.prepare("UPDATE sessions SET pid_start=? WHERE agent=?").run(processEvidence.start, "lead");
    child.kill();
    await once(child, "exit");
    assert.equal(buildSessionPresenceReceipt(node, authority, "lead"), null);
  } finally { if (child.exitCode === null && !child.killed) child.kill(); store.close(); rmSync(home, { recursive: true, force: true }); }
});

test("explicit native transport signs exact loopback target and actual Store holder, without polling or retry", async () => {
  const home = mkdtempSync(join(tmpdir(), "mbx-session-http-"));
  const store = new Store(home), key = generateKeyPair();
  const observed: { method: string; path: string; body: unknown }[] = [];
  let authority: SessionPresenceAuthority | undefined, refuse = false;
  const server = createServer(async (req, res) => {
    const target = req.url ?? "", method = req.method ?? "";
    try {
      assert.equal(req.headers["x-nexus-host-enrolment"], vector.enrolment_id);
      const timestamp = req.headers["x-nexus-host-timestamp"], nonce = req.headers["x-nexus-host-nonce"], signature = req.headers["x-nexus-host-signature"];
      assert.equal(typeof timestamp, "string"); assert.equal(typeof nonce, "string"); assert.equal(typeof signature, "string");
      assert.ok(verifyData(key.publicKey, hostRequestMessage({ method, target, timestamp: timestamp as string, nonce: nonce as string }), signature as string));
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(Buffer.from(chunk));
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : null;
      observed.push({ method, path: target, body });
      let data: unknown = target.endsWith("?version=2") && authority ? {...authority,mailbox_check_issued_at:new Date().toISOString()} : authority;
      if (method === "POST") {
        assert.equal(target, "/v1/host/session-presence");
        assert.equal(body.body.mailbox, "lead@fixture-box");
        assert.equal(body.body_sha256, sessionPresenceDigest(body.body));
        assert.ok(verifyData(key.publicKey, sessionPresenceMessage(body.body, body.body_sha256), body.signature));
        assert.equal(body.body.state, "active");
        assert.ok(!JSON.stringify(body).includes("native-session"));
        data = { accepted: true };
      }
      res.writeHead(refuse ? 403 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify({ data }));
    } catch { res.writeHead(400); res.end(); }
  });
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore" });
  try {
    server.listen(0, "127.0.0.1");
    await Promise.all([once(server,"listening"), once(child,"spawn")]);
    const address = server.address(), pid = child.pid;
    assert.ok(address && typeof address === "object" && pid);
    const live = readProcsFresh([pid]).get(pid);
    assert.ok(live && live !== "gone");
    const now = Date.now(), sessionKey = Buffer.alloc(32, 7).toString("base64");
    authority = {
      organization_id: vector.organization_id, owner_id: vector.owner_id, device_id: vector.device_id,
      enrolment_id: vector.enrolment_id, host_name: "fixture-box", host_key_epoch: 3,
      ed25519_pub: Buffer.from(key.publicKey, "base64").toString("base64url"),
      api_url: `http://127.0.0.1:${address.port}`, expires_at: new Date(now + 60000).toISOString(), active: true, unique: true,
    };
    writeFileSync(join(home,"nexus.json"), JSON.stringify({ enrolment_id: authority.enrolment_id, api_url: authority.api_url }));
    const node = { home, host: "fixture-box", key, store };
    const expected = { organization_id: vector.organization_id, owner_id: vector.owner_id, device_id: vector.device_id, minimum_epoch: 3 };
    const enabled = { enabled: true };
    assert.equal(await readSessionPresenceMetadata(node,expected),null);
    assert.equal(await sendSessionPresenceReceipt(node,authority,expected,"lead"),"disabled");
    assert.equal(observed.length,0);
    const metadata = await readSessionPresenceMetadata(node,expected,enabled);
    assert.deepEqual(metadata,authority);
    assert.equal(observed[0]?.path,`/v1/host/enrolments/${authority.enrolment_id}/session-presence-metadata`);
    assert.equal(await sendSessionPresenceReceipt(node,metadata,expected,"lead",enabled),"unproven");
    assert.equal(observed.length,1);
    store.db.prepare("INSERT INTO identity_leases (name,token,holder_pid,holder_start,key_fp,cli,session_id,claimed_at,heartbeat_at,idle_ttl) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run("lead","synthetic-live-token",pid,live.start,fingerprint(sessionKey),"claude","native-session",now,now,600000);
    store.db.prepare("INSERT INTO sessions (agent,cli,session_id,pid,pid_start,session_key,updated_at) VALUES (?,?,?,?,?,?,?)")
      .run("lead","claude","native-session",pid,live.start,sessionKey,new Date(now).toISOString());
    assert.equal(await sendSessionPresenceReceipt(node,metadata,{...expected,minimum_epoch:4},"lead",enabled),"unproven");
    assert.equal(await sendSessionPresenceReceipt(node,metadata,{...expected,device_id:vector.owner_id},"lead",enabled),"unproven");
    assert.equal(observed.length,1);
    assert.equal(await sendSessionPresenceReceipt(node,metadata,expected,"lead",enabled),"accepted");
    assert.equal(observed.length,2);
    // V2 requires both explicit gates and a genuine actual same-epoch native personal inbox check.
    const v2Enabled={enabled:true,mailboxCheckEnabled:true};
    assert.equal(await sendMailboxCheckReceipt(node,metadata,expected,"lead",enabled),"disabled");
    assert.equal(await sendMailboxCheckReceipt(node,metadata,expected,"lead",{mailboxCheckEnabled:true}),"disabled");
    assert.equal(await sendMailboxCheckReceipt(node,metadata,expected,"lead",v2Enabled),"unproven");
    assert.equal(await readMailboxCheckMetadata(node,expected,enabled),null);
    assert.equal(observed.length,2);
    const metadata2=await readMailboxCheckMetadata(node,expected,v2Enabled);assert.ok(metadata2?.mailbox_check_issued_at);
    assert.equal(observed[2]?.path,`/v1/host/enrolments/${authority.enrolment_id}/session-presence-metadata?version=2`);
    assert.equal(await sendMailboxCheckReceipt(node,metadata2,expected,"lead",v2Enabled),"unproven");
    assert.equal(observed.length,3);
    const leases=new IdentityLeases(store,{inspect:()=>({alive:true,start:live.start})});
    const check=leases.withHeldRead("lead","synthetic-live-token",()=>captureMailboxCheck(node,{
      agent:"lead",token:"synthetic-live-token",cli:"claude",sessionId:"native-session",keyFp:fingerprint(sessionKey),pid,start:live.start
    },{structuredContent:{messages:[]}}));
    assert.ok(check);assert.equal(commitMailboxCheck(node,check),true);
    assert.equal(await sendMailboxCheckReceipt(node,metadata2,expected,"lead",v2Enabled),"accepted");
    const body=(observed[3]?.body as SignedMailboxCheck).body;
    assert.equal(body.version,"agentmbx.session-presence/v2");
    assert.equal(body.mailbox_checked_at,new Date(check.checked_at_ms).toISOString());
    assert.equal(observed.length,4);
    refuse = true;
    assert.equal(await sendMailboxCheckReceipt(node,metadata2,expected,"lead",v2Enabled),"unconfirmed");
    assert.equal(observed.length,5,"refused v2 is not retried or downgraded");
    assert.equal(await sendSessionPresenceReceipt(node,metadata,expected,"lead",enabled),"unconfirmed");
    assert.equal(observed.length,6,"refused v1 request is not retried");
    child.kill(); await once(child,"exit");
    assert.equal(await sendSessionPresenceReceipt(node,metadata,expected,"lead",enabled),"unproven");
    assert.equal(await sendMailboxCheckReceipt(node,metadata2,expected,"lead",v2Enabled),"unproven");
    assert.equal(observed.length,6);
  } finally {
    if (child.exitCode === null && !child.killed) child.kill();
    await new Promise<void>(r => server.close(()=>r()));
    store.close(); rmSync(home,{recursive:true,force:true});
  }
});

test("exact held personal mailbox check coalesces and rejects errors, stale lease, other agent and process exit", async () => {
  const home = mkdtempSync(join(tmpdir(), "mbx-mailbox-check-"));
  const store = new Store(home), key = generateKeyPair();
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},30000)"], { stdio: "ignore" });
  try {
    await once(child,"spawn");
    const pid = child.pid; assert.ok(pid);
    const live = readProcsFresh([pid]).get(pid); assert.ok(live && live !== "gone");
    let now = Date.now(), sessionKey = Buffer.alloc(32,6).toString("base64");
    const authority: SessionPresenceAuthority = {
      organization_id: vector.organization_id, owner_id: vector.owner_id, device_id: vector.device_id, enrolment_id: vector.enrolment_id,
      host_name:"fixture-box",host_key_epoch:3,ed25519_pub: Buffer.from(key.publicKey,"base64").toString("base64url"),
      api_url:"https://example.test",expires_at:new Date(now+60000).toISOString(),active:true,unique:true,
      mailbox_check_issued_at:new Date(now-1).toISOString(),
    };
    writeFileSync(join(home,"nexus.json"),JSON.stringify({enrolment_id:authority.enrolment_id,api_url:authority.api_url}));
    store.db.prepare("INSERT INTO identity_leases (name,token,holder_pid,holder_start,key_fp,cli,session_id,claimed_at,heartbeat_at,idle_ttl) VALUES (?,?,?,?,?,?,?,?,?,?)")
      .run("lead","synthetic-check-token",pid,live.start,fingerprint(sessionKey),"claude","native-session",now,now,600000);
    store.db.prepare("INSERT INTO sessions (agent,cli,session_id,pid,pid_start,session_key,updated_at) VALUES (?,?,?,?,?,?,?)")
      .run("lead","claude","native-session",pid,live.start,sessionKey,new Date(now).toISOString());
    const node={home,host:"fixture-box",key,store};
    const caller={agent:"lead",token:"synthetic-check-token",cli:"claude",sessionId:"native-session",keyFp:fingerprint(sessionKey),pid,start:live.start};
    const leases=new IdentityLeases(store,{clock:()=>now,inspect:()=>({alive:true,start:live.start})});
    const empty={structuredContent:{messages:[]}};
    const capture=(result:unknown=empty, who=caller)=>leases.withHeldRead("lead",caller.token,()=>captureMailboxCheck(node,who,result,now));
    assert.equal(captureMailboxCheck(node,caller,empty,now),null,"no real held scope");
    assert.equal(capture({isError:true,structuredContent:{messages:[]}}),null);
    assert.equal(capture({structuredContent:{messages:[],unbound:true}}),null);
    assert.equal(capture(empty,{...caller,agent:"other"}),null);
    assert.equal(capture(empty,{...caller,sessionId:"other-session"}),null);
    assert.equal(capture(empty,{...caller,keyFp:"another-key"}),null);
    assert.equal(buildMailboxCheckReceipt(node,authority,"lead",{enabled:true,nowMs:now}),null,"unobserved holder is not a mailbox check");
    const check=capture(); assert.ok(check);
    assert.equal(commitMailboxCheck(node,check,now),true);
    assert.equal(commitMailboxCheck(node,check,now),false,"single process capture");
    const proof=buildSessionPresenceReceipt(node,authority,"lead",{nowMs:now}); assert.ok(proof);
    assert.deepEqual(mailboxCheckForProof(node,proof,now),check);
    assert.equal(buildMailboxCheckReceipt(node,authority,"lead",{nowMs:now}),null,"default disabled");
    const v2=buildMailboxCheckReceipt(node,authority,"lead",{enabled:true,nowMs:now}); assert.ok(v2);
    assert.equal(v2.body.mailbox_checked_at,new Date(now).toISOString());
    assert.equal(v2.body.version,"agentmbx.session-presence/v2");
    assert.equal(v2.body.holder_session_epoch,proof.body.holder_session_epoch);
    assert.ok(verifyData(key.publicKey,sessionPresenceMessage(v2.body,v2.body_sha256),v2.signature));
    assert.ok(!JSON.stringify(v2).includes("native-session"));
    assert.equal(buildMailboxCheckReceipt(node,{...authority,mailbox_check_issued_at:new Date(now+1).toISOString()}, "lead",{enabled:true,nowMs:now+1}),null,"metadata reissued after old check");
    assert.equal(buildMailboxCheckReceipt(node,{...authority,mailbox_check_issued_at:undefined},"lead",{enabled:true,nowMs:now}),null,"v1 metadata is not v2 authority");
    now+=1000;
    assert.equal(commitMailboxCheck(node,capture(),now),false,"coalesce");
    now+=5000;
    const pending=capture(); assert.ok(pending);
    leases.moveSession("lead",caller.token,"moved-session");
    store.db.prepare("UPDATE sessions SET session_id=? WHERE agent=?").run("moved-session","lead");
    assert.equal(commitMailboxCheck(node,pending,now),false,"old holder epoch not committed after rebound");
    const moved=buildSessionPresenceReceipt(node,authority,"lead",{nowMs:now}); assert.ok(moved);
    assert.equal(mailboxCheckForProof(node,moved,now),null);
    assert.equal(buildMailboxCheckReceipt(node,authority,"lead",{enabled:true,nowMs:now}),null,"old check cannot follow rebound");
    const movedCaller={...caller,sessionId:"moved-session"};
    assert.equal(commitMailboxCheck(node,capture(empty,movedCaller),now),true);
    assert.ok(mailboxCheckForProof(node,moved,now));
    now+=600000;
    assert.throws(()=>capture(empty,movedCaller),/lease|identity/i);
    assert.equal(mailboxCheckForProof(node,moved,now),null,"expired lease/check");
    now-=600000;
    child.kill(); await once(child,"exit");
    assert.equal(buildSessionPresenceReceipt(node,authority,"lead",{nowMs:now}),null,"process exit cannot sign check");
    assert.equal(buildMailboxCheckReceipt(node,authority,"lead",{enabled:true,nowMs:now}),null);
    store.db.prepare("UPDATE identity_leases SET released_at=? WHERE name=?").run(now,"lead");
    assert.throws(()=>capture(empty,movedCaller),/lease|identity/i);
    assert.equal(captureMailboxCheck(node,movedCaller,empty,now),null);
  } finally {
    if(child.exitCode===null&&!child.killed)child.kill();store.close();rmSync(home,{recursive:true,force:true});
  }
});
