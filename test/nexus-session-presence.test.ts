import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { createHash } from "node:crypto";
import { generateKeyPair, verifyData } from "../src/crypto.ts";
import { buildSessionPresenceReceipt, sessionPresenceDigest, sessionPresenceMessage, type SessionPresenceAuthority, type SessionPresenceBody } from "../src/nexus-session-presence.ts";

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

test("signs only the actual current local lease and verified native holder, not inventory or a parked question", () => {
  const home = mkdtempSync(join(tmpdir(), "mbx-session-proof-"));
  const db = new DatabaseSync(":memory:");
  try {
    db.exec("CREATE TABLE identity_leases (name TEXT PRIMARY KEY, token TEXT, holder_pid INTEGER, holder_start TEXT, key_fp TEXT, cli TEXT, session_id TEXT, claimed_at INTEGER, heartbeat_at INTEGER, idle_ttl INTEGER, released_at INTEGER, release_reason TEXT); CREATE TABLE sessions (agent TEXT, cli TEXT, session_id TEXT, pid INTEGER, pid_start TEXT)");
    const key = generateKeyPair(), now = Date.parse("2026-12-31T19:20:05.000Z"), heartbeat = now - 5_000;
    const authority: SessionPresenceAuthority = {
      organization_id: vector.organization_id, owner_id: vector.owner_id, device_id: vector.device_id, enrolment_id: vector.enrolment_id,
      host_name: "fixture-box", host_key_epoch: 3, ed25519_pub: Buffer.from(key.publicKey, "base64").toString("base64url"),
      api_url: "https://example.test", expires_at: new Date(now + 60_000).toISOString(), active: true, unique: true,
    };
    writeFileSync(join(home, "nexus.json"), JSON.stringify({ enrolment_id: authority.enrolment_id, api_url: authority.api_url }));
    db.prepare("INSERT INTO identity_leases VALUES (?,?,?,?,?,?,?,?,?,?,?,?)").run("lead", "synthetic-lease-token", 111, "birth-holder", "fp", "claude", "native-session", heartbeat - 1_000, heartbeat, 600_000, null, null);
    db.prepare("INSERT INTO sessions VALUES (?,?,?,?,?)").run("lead", "claude", "native-session", 222, "birth-native");
    const node = { home, host: "fixture-box", key, store: { db, get: () => undefined } } as unknown as Parameters<typeof buildSessionPresenceReceipt>[0];
    const deps = { nowMs: now, nonce: () => "fixture_nonce_00000001", inspect: () => new Map([[111, { alive: true, start: "birth-holder" }], [222, { alive: true, start: "birth-native" }]]) };
    const proof = buildSessionPresenceReceipt(node, authority, "lead", deps);
    assert.ok(proof);
    assert.equal(proof.body.heartbeat_at, new Date(heartbeat).toISOString());
    assert.equal(proof.body.holder_session_epoch, createHash("sha256").update("synthetic-lease-token").digest("hex"));
    assert.equal(proof.body.mailbox, "lead@fixture-box");
    assert.equal(verifyData(key.publicKey, sessionPresenceMessage(proof.body, proof.body_sha256), proof.signature), true);
    assert.ok(!JSON.stringify(proof).includes("synthetic-lease-token"));
    assert.equal(buildSessionPresenceReceipt(node, authority, "absent", deps), null);
    assert.equal(buildSessionPresenceReceipt(node, null, "lead", deps), null);
    assert.equal(buildSessionPresenceReceipt(node, { ...authority, unique: false }, "lead", deps), null);
    assert.equal(buildSessionPresenceReceipt(node, { ...authority, enrolment_id: vector.device_id }, "lead", deps), null);
    assert.equal(buildSessionPresenceReceipt(node, authority, "lead", { ...deps, nowMs: now + 60_000 }), null);
    assert.equal(buildSessionPresenceReceipt(node, authority, "lead", { ...deps, inspect: () => new Map([[111, { alive: true, start: "wrong-birth" }]]) }), null);
    // A concurrent holder change during inspection cannot sign the previous lease.
    assert.equal(buildSessionPresenceReceipt(node, authority, "lead", { ...deps, inspect: () => {
      db.prepare("UPDATE identity_leases SET token=? WHERE name=?").run("replacement-token", "lead");
      return deps.inspect();
    } }), null);
    db.prepare("UPDATE identity_leases SET released_at=? WHERE name=?").run(now, "lead");
    assert.equal(buildSessionPresenceReceipt(node, authority, "lead", deps), null);
  } finally { db.close(); rmSync(home, { recursive: true, force: true }); }
});
