// TBD-WAKE: an owner-signed, set-once wake-only policy lets named senders (optionally unverified) wake a recipient on any
// provider, within a per-sender rate, without granting any other authority; doctor wake explains every denial.
import { writeCodexQueueStub } from "./helpers/codex-queue.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { MbxNode } from "../src/node.ts";
import { dispatchWakes, hasWakeAuthority } from "../src/wake.ts";
import { recipientReceipts } from "../src/receipts.ts";
import { canonical, generateKeyPair, signData } from "../src/crypto.ts";
import { unlockOwnerKey } from "../src/owner.ts";
import { acceptSigned, hasClass, makePolicy, makeRevocation, makeWakePolicy, policySummary, type AnyRecord } from "../src/policy.ts";
import { bindWakeLease } from "./helpers/wake-lease.ts";
import { sendLeased } from "./helpers/leased-send.ts";

function fixture(t: { after: (fn: () => void) => void }) {
  const home = mkdtempSync(join(tmpdir(), "mbx-wake-policy-")), n = new MbxNode(home, { host: "alpha" });
  const log = join(home, "calls"), bin = join(home, "codex");
  writeCodexQueueStub(bin);
  const old = { MBX_CODEX_BIN: process.env.MBX_CODEX_BIN, MBX_TEST_WAKE_LOG: process.env.MBX_TEST_WAKE_LOG, MBX_NO_DESKTOP: process.env.MBX_NO_DESKTOP };
  Object.assign(process.env, { MBX_CODEX_BIN: bin, MBX_TEST_WAKE_LOG: log, MBX_NO_DESKTOP: "1" });
  t.after(() => {
    for (const [k, v] of Object.entries(old)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  bindWakeLease(n, { agent: "vida-lead", cli: "codex", session_id: "lead-session", pid: process.pid });
  n.store.db.exec("DELETE FROM policies"); // drop the fixture's autonomous delegation: only wake policies below apply
  const owner = unlockOwnerKey(home, "test-only-passphrase");
  const sign = (rec: AnyRecord) => acceptSigned(n.store.db, { rec, sig: signData(owner.privateKey, canonical(rec)) }, n.host);
  const unleased = (subject: string) => n.send({ from: "vida-dev", to: ["vida-lead"], subject, body: "P0 fix ready", kind: "request", needs_reply: true });
  const leased = (subject: string) => sendLeased(n, { from: "vida-dev", to: ["vida-lead"], subject, body: "P0 fix ready", kind: "request", needs_reply: true });
  const row = (id: string) => n.read(id, "vida-lead");
  const woke = () => existsSync(log) ? readFileSync(log, "utf8") : "";
  return { home, n, owner, sign, unleased, leased, row, woke };
}

test("TBD-WAKE AC1 without a wake policy an unverified sender wakes nobody, and the receipt says exactly why", async (t) => {
  const { n, unleased, row, woke } = fixture(t);
  const sent = unleased("no policy yet");
  assert.equal(sent.envelope.meta.sender_verification, "unverified");
  await dispatchWakes(n);
  assert.equal(woke(), "", "no provider prompt");
  const d = n.wakeDecision(row(sent.envelope.id), "vida-lead");
  assert.equal(d.allowed, false);
  assert.match(d.reason, /no verified identity lease \(unverified-sender\)/);
  assert.match(d.reason, /agentmbx policy wake vida-lead --from-agents vida-dev --unverified/);
  const detail = recipientReceipts(n, sent.envelope.id, sent.targets).map((r) => r.detail).join("\n");
  assert.doesNotMatch(detail, /no owner policy lets this sender wake it/);
});

test("TBD-WAKE AC2 an opted-in wake policy wakes the lead once and grants nothing else", async (t) => {
  const { n, owner, sign, unleased, row, woke } = fixture(t);
  const rec = makeWakePolicy({ agents: ["vida-lead"], hosts: ["alpha"], fromAgents: ["vida-dev"], unverified: true, ownerPub: owner.publicKey });
  assert.deepEqual([rec.level, rec.classes, rec.cap, rec.unverified, rec.rate], ["ask", [], "wake", true, { per_sender: 12, window_s: 3600 }]);
  assert.equal(sign(rec), null);
  const sent = unleased("wake me");
  const m = row(sent.envelope.id);
  assert.equal(hasWakeAuthority(n, "vida-lead", m), true);
  const results = await dispatchWakes(n);
  assert.equal(results.filter((r) => r.result.ok).length, 1);
  assert.equal(woke(), "lead-session\n", "exactly one provider prompt");
  const p = n.policyFor(m, "vida-lead");
  assert.deepEqual([p.level, p.classes], ["ask", []], "the message itself carries no authority");
  assert.equal(hasClass(n.store.db, "vida-lead", "alpha", "edit").ok, false);
  assert.match(n.wakeDecision(m, "vida-lead").reason, /grants no other authority/);
  assert.match(policySummary(rec), /wake only, no other authority/);
});

test("TBD-WAKE AC3 verified vs unverified senders, other senders, and the per-sender rate limit", (t) => {
  const { n, owner, sign, unleased, leased, row } = fixture(t);
  sign(makeWakePolicy({ agents: ["vida-lead"], hosts: ["alpha"], fromAgents: ["vida-dev"], rate: { per_sender: 2, window_s: 3600 }, ownerPub: owner.publicKey }));
  const ok1 = leased("one"), ok2 = leased("two"), over = leased("three");
  assert.equal(n.wakeDecision(row(ok1.envelope.id), "vida-lead").allowed, true);
  assert.deepEqual(n.wakeDecision(row(ok2.envelope.id), "vida-lead").rate, { used: 2, limit: 2, window_s: 3600 });
  const limited = n.wakeDecision(row(over.envelope.id), "vida-lead");
  assert.equal(limited.allowed, false);
  assert.match(limited.reason, /rate limit is 2/);
  const noLease = n.wakeDecision(row(unleased("no lease").envelope.id), "vida-lead");
  assert.equal(noLease.allowed, false, "unverified senders need the policy's opt-in");
  assert.match(noLease.reason, /no verified identity lease/);
  const stranger = sendLeased(n, { from: "someone", to: ["vida-lead"], subject: "hi", body: "b", kind: "request" });
  assert.match(n.wakeDecision(row(stranger.envelope.id), "vida-lead").reason, /no owner policy, project lead grant or wake policy lets someone@alpha wake vida-lead/);
});

test("TBD-WAKE AC4 expiry, revocation, kill switch and forged or widened records remove or refuse it", (t) => {
  const { n, owner, sign, unleased, row } = fixture(t);
  const rec = makeWakePolicy({ agents: ["vida-lead"], hosts: ["alpha"], fromAgents: ["vida-dev"], unverified: true, ttlMs: 3600_000, ownerPub: owner.publicKey });
  sign(rec);
  const m = row(unleased("x").envelope.id);
  assert.equal(n.wakeDecision(m, "vida-lead").allowed, true);
  sign(makeRevocation(rec.id, owner.publicKey));
  assert.equal(n.wakeDecision(m, "vida-lead").allowed, false, "revoked");
  const again = makeWakePolicy({ agents: ["vida-lead"], hosts: ["alpha"], fromAgents: ["vida-dev"], unverified: true, ownerPub: owner.publicKey });
  sign(again);
  assert.equal(n.wakeDecision(m, "vida-lead").allowed, true);
  sign(makeRevocation("*", owner.publicKey, new Date(Date.parse(again.iat) + 1)));
  assert.equal(n.wakeDecision(m, "vida-lead").allowed, false, "kill switch");
  const expired = makeWakePolicy({ agents: ["vida-lead"], hosts: ["alpha"], fromAgents: ["vida-dev"], unverified: true, ttlMs: 60_000, ownerPub: owner.publicKey, now: new Date(Date.now() - 3600_000) });
  sign(expired);
  assert.equal(n.wakeDecision(m, "vida-lead").allowed, false, "expired");
  const forged = makeWakePolicy({ agents: ["vida-lead"], hosts: ["alpha"], fromAgents: ["vida-dev"], unverified: true, ownerPub: owner.publicKey });
  assert.equal(acceptSigned(n.store.db, { rec: forged, sig: signData(generateKeyPair().privateKey, canonical(forged)) }, "alpha"), "bad owner signature");
  n.store.db.prepare("INSERT INTO policies (id,record,sig,owner_fp,iat,exp,revoked,received_at) VALUES (?,?,?,?,?,?,0,?)")
    .run(forged.id, JSON.stringify(forged), "invalid", forged.owner_fp, forged.iat, forged.exp, forged.iat);
  assert.equal(n.wakeDecision(m, "vida-lead").allowed, false, "a stored row with a bad signature never applies");
  assert.throws(() => makeWakePolicy({ agents: ["vida-lead"], hosts: ["alpha"], fromAgents: ["*"], unverified: true, ownerPub: owner.publicKey }), /named senders/);
  assert.throws(() => makeWakePolicy({ agents: ["vida-lead"], hosts: ["alpha"], fromAgents: ["a"], rate: { per_sender: 0, window_s: 60 }, ownerPub: owner.publicKey }), /bad wake rate/);
  const widened = { ...makeWakePolicy({ agents: ["vida-lead"], hosts: ["alpha"], fromAgents: ["vida-dev"], ownerPub: owner.publicKey }), level: "collaborate" as const, classes: ["edit" as const] };
  assert.equal(sign(widened), "capability policy with level or classes");
  assert.throws(() => makePolicy({ level: "autonomous", agents: ["vida-lead"], hosts: ["alpha"], ownerPub: owner.publicKey, cap: "wake" }), /grants only its capability/);
});

test("TBD-WAKE AC5 doctor wake explains allowed and denied wakes, read-only", (t) => {
  const { home, n, owner, sign, unleased } = fixture(t);
  const run = (args: string[]) => spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "doctor", "wake", ...args],
    { encoding: "utf8", input: "", env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_NO_DESKTOP: "1" } });
  unleased("pending");
  const before = run(["vida-lead", "--from", "vida-dev", "--json"]);
  assert.equal(before.status, 0, before.stderr);
  const x = JSON.parse(before.stdout) as { if_leased: { allowed: boolean; reason: string }; if_unverified: { allowed: boolean; reason: string }; recent: { decision: { allowed: boolean } }[]; wake_policies: unknown[] };
  assert.deepEqual([x.if_leased.allowed, x.if_unverified.allowed, x.recent.length, x.recent[0].decision.allowed, x.wake_policies.length], [false, false, 1, false, 0]);
  assert.match(x.if_unverified.reason, /agentmbx policy wake vida-lead --from-agents vida-dev --unverified/);
  sign(makeWakePolicy({ agents: ["vida-lead"], hosts: ["alpha"], fromAgents: ["vida-dev"], unverified: true, ownerPub: owner.publicKey }));
  const after = run(["vida-lead", "--from", "vida-dev"]);
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stdout, /sent from a leased session: ✔ would wake/);
  assert.match(after.stdout, /sent with no lease \(unverified\): ✔ would wake/);
  assert.match(after.stdout, /wake policies: \w{6} Allow vida-dev/);
  assert.equal((n.store.db.prepare("SELECT count(*) c FROM wakes").get() as { c: number }).c, 0, "doctor wake reserves no wake");
});
