// TBD-WAKE: an owner-signed, set-once wake-only policy lets named senders (optionally unverified) wake a recipient on any
// provider, within a per-sender rate, without granting any other authority; doctor wake explains every denial.
import { writeCodexQueueStub } from "./helpers/codex-queue.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { MbxNode } from "../src/node.ts";
import { dispatchWakes, hasWakeAuthority } from "../src/wake.ts";
import { recipientReceipts } from "../src/receipts.ts";
import { canonical, generateKeyPair, signData } from "../src/crypto.ts";
import { unlockOwnerKey } from "../src/owner.ts";
import { acceptSigned, certifiedDevice, deviceId, expiringDevices, hasClass, issueSigned, latestDevice, makeDevice, makeDeviceRevocation, makePolicy, makeRevocation, makeWakePolicy, policySummary, type AnyRecord } from "../src/policy.ts";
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

function sameOwnerOff(t: { after: (fn: () => void) => void }) {
  const prev = process.env.MBX_SAME_OWNER_WAKE; process.env.MBX_SAME_OWNER_WAKE = "off";
  t.after(() => { if (prev === undefined) delete process.env.MBX_SAME_OWNER_WAKE; else process.env.MBX_SAME_OWNER_WAKE = prev; });
}

/** A second host under `ownerPub` (or none), paired into alpha with that owner key pinned. */
function peerHost(t: { after: (fn: () => void) => void }, alpha: MbxNode, host: string, ownerPub: string | null) {
  const home = mkdtempSync(join(tmpdir(), `mbx-wake-peer-${host}-`));
  if (ownerPub) writeFileSync(join(home, "owner.json"), JSON.stringify({ backend: "keychain", public_key: ownerPub }), { mode: 0o600 });
  const p = new MbxNode(home, { host });
  t.after(() => { p.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  alpha.addApprovedPeer({ host, pubkey: p.key.publicKey, owner_pubkey: ownerPub, addr: "unused" } as Parameters<MbxNode["addApprovedPeer"]>[0], "fixture");
  const deliver = (subject: string, extra: { project?: string } = {}) => {
    const e = p.send({ from: "vida-dev", to: ["vida-lead@alpha"], subject, body: "P0 fix ready", kind: "request", needs_reply: true, unverifiedSender: true, ...extra }).envelope;
    assert.equal(alpha.receive(e, host), "accepted");
    return e.id;
  };
  return { p, deliver };
}

test("TBD-WAKE AC1 same owner by default: with no wake policy a same-host sender wakes the lead once, as a signal only", async (t) => {
  const { n, unleased, row, woke } = fixture(t);
  const sent = unleased("no policy yet");
  assert.equal(sent.envelope.meta.sender_verification, "unverified");
  const msgs = (n.store.db.prepare("SELECT count(*) c FROM messages").get() as { c: number }).c;
  const d = n.wakeDecision(row(sent.envelope.id), "vida-lead");
  assert.equal(d.allowed, true, d.reason);
  assert.equal(d.via, "same-owner");
  assert.match(d.evidence ?? "", /^same host alpha under owner /);
  assert.match(d.reason, /grants no other authority/);
  await dispatchWakes(n);
  assert.equal(woke(), "lead-session\n", "exactly one provider prompt");
  assert.equal((n.store.db.prepare("SELECT count(*) c FROM messages").get() as { c: number }).c, msgs, "a wake copies no mail");
  const p = n.policyFor(row(sent.envelope.id), "vida-lead");
  assert.deepEqual([p.level, p.classes], ["ask", []], "the message itself still carries no authority");
});

test("TBD-WAKE AC1b with the host-local switch off (or no owner key) an unverified sender wakes nobody, and the reason says why", async (t) => {
  const { n, unleased, row, woke } = fixture(t);
  const bare = mkdtempSync(join(tmpdir(), "mbx-wake-noowner-")), b = new MbxNode(bare, { host: "solo" });
  t.after(() => { b.close(); rmSync(bare, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const r = b.sameOwner("solo");
  assert.equal(r.ok, false); assert.match((r as { reason: string }).reason, /no owner key/, "a host with no owner key has no owner to share");
  sameOwnerOff(t);
  const sent = unleased("switch off");
  await dispatchWakes(n);
  assert.equal(woke(), "", "no provider prompt");
  const d = n.wakeDecision(row(sent.envelope.id), "vida-lead");
  assert.equal(d.allowed, false);
  assert.match(d.reason, /not the same owner \(MBX_SAME_OWNER_WAKE is off on this host\)/);
  assert.match(d.reason, /agentmbx policy wake vida-lead --from-agents vida-dev --unverified/);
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
  assert.equal(limited.via, null, "a matching wake policy's own rate wins over the same-owner default");
  const stranger = sendLeased(n, { from: "someone", to: ["vida-lead"], subject: "hi", body: "b", kind: "request" });
  assert.equal(n.wakeDecision(row(stranger.envelope.id), "vida-lead").via, "same-owner");
  sameOwnerOff(t);
  const noLease = n.wakeDecision(row(unleased("no lease").envelope.id), "vida-lead");
  assert.equal(noLease.allowed, false, "without the same-owner default, unverified senders need the policy's opt-in");
  assert.match(noLease.reason, /--from-agents vida-dev --unverified/, "the hint names the opt-in the policy lacks");
  assert.match(n.wakeDecision(row(stranger.envelope.id), "vida-lead").reason, /no owner policy, lead grant or wake policy lets someone@alpha wake vida-lead/);
});

test("TBD-WAKE AC4 expiry, revocation, kill switch and forged or widened records remove or refuse it", (t) => {
  const { n, owner, sign, unleased, row } = fixture(t);
  sameOwnerOff(t); // the record lifecycle alone; the default would otherwise still wake this same-host sender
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
  type X = { same_owner: { ok: boolean }; if_leased: { allowed: boolean; via: string | null; reason: string }; if_unverified: { allowed: boolean; via: string | null; reason: string }; recent: { decision: { allowed: boolean } }[]; wake_policies: unknown[] };
  const dflt = run(["vida-lead", "--from", "vida-dev", "--json"]);
  assert.equal(dflt.status, 0, dflt.stderr);
  const d = JSON.parse(dflt.stdout) as X;
  assert.deepEqual([d.same_owner.ok, d.if_leased.via, d.if_unverified.via, d.recent[0].decision.allowed], [true, "same-owner", "same-owner", true]);
  const text = run(["vida-lead", "--from", "vida-dev"]);
  assert.match(text.stdout, /same owner: yes \(same host alpha under owner /);
  const off = (args: string[]) => spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "doctor", "wake", ...args],
    { encoding: "utf8", input: "", env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_NO_DESKTOP: "1", MBX_SAME_OWNER_WAKE: "off" } });
  const before = off(["vida-lead", "--from", "vida-dev", "--json"]);
  assert.equal(before.status, 0, before.stderr);
  const x = JSON.parse(before.stdout) as X;
  assert.deepEqual([x.if_leased.allowed, x.if_unverified.allowed, x.recent.length, x.recent[0].decision.allowed, x.wake_policies.length], [false, false, 1, false, 0]);
  assert.match(x.if_unverified.reason, /agentmbx policy wake vida-lead --from-agents vida-dev --unverified/);
  sign(makeWakePolicy({ agents: ["vida-lead"], hosts: ["alpha"], fromAgents: ["vida-dev"], unverified: true, ownerPub: owner.publicKey }));
  const after = off(["vida-lead", "--from", "vida-dev"]);
  assert.equal(after.status, 0, after.stderr);
  assert.match(after.stdout, /sent from a leased session: ✔ would wake/);
  assert.match(after.stdout, /sent with no lease \(unverified\): ✔ would wake/);
  assert.match(after.stdout, /wake policies and denies: \w{6} Allow vida-dev/);
  assert.equal((n.store.db.prepare("SELECT count(*) c FROM wakes").get() as { c: number }).c, 0, "doctor wake reserves no wake");
});

test("TBD-WAKE AC6 cross-host, same owner key: a paired host's unverified sender wakes the lead by default", async (t) => {
  const { n, owner, row, woke } = fixture(t);
  const { deliver } = peerHost(t, n, "beta", owner.publicKey);
  const id = deliver("from beta");
  const m = row(id);
  assert.equal([m.origin, m.trust].join(" "), "beta verified");
  const d = n.wakeDecision(m, "vida-lead");
  assert.equal(d.allowed, true, d.reason);
  assert.equal(d.via, "same-owner");
  assert.match(d.evidence ?? "", /^paired host beta under owner /);
  await dispatchWakes(n);
  assert.equal(woke(), "lead-session\n");
  assert.deepEqual([n.policyFor(m, "vida-lead").level, n.policyFor(m, "vida-lead").classes], ["ask", []]);
});

test("TBD-WAKE AC7 cross-project: another project's sender wakes by default, and no mail is copied between stores", async (t) => {
  const { n, owner, row } = fixture(t);
  const { p, deliver } = peerHost(t, n, "beta", owner.publicKey);
  const before = (n.store.db.prepare("SELECT count(*) c FROM messages").get() as { c: number }).c;
  const id = deliver("from the other project", { project: "/work/other-project" });
  const m = row(id);
  assert.equal(JSON.parse(m.envelope).meta.project, "/work/other-project");
  assert.equal(n.wakeDecision(m, "vida-lead").via, "same-owner");
  await dispatchWakes(n);
  assert.equal((n.store.db.prepare("SELECT count(*) c FROM messages").get() as { c: number }).c, before + 1, "only the delivered message itself");
  assert.equal((p.store.db.prepare("SELECT count(*) c FROM messages WHERE id=?").get(id) as { c: number }).c, 1, "the sender's store keeps only its own copy");
  assert.equal((n.store.db.prepare("SELECT count(*) c FROM deliveries WHERE msg_id=?").get(id) as { c: number }).c, 1, "one delivery, no fan-out");
});

test("TBD-WAKE AC8 foreign owner and owner-less peers stay on ask: no wake, and doctor wake says which", async (t) => {
  const { n, row, woke } = fixture(t);
  const foreign = peerHost(t, n, "gamma", generateKeyPair().publicKey), bare = peerHost(t, n, "delta", null);
  const f = n.wakeDecision(row(foreign.deliver("from gamma")), "vida-lead");
  assert.equal(f.allowed, false);
  assert.match(f.reason, /not the same owner \(paired host gamma has another owner/);
  assert.match(f.reason, /--from-hosts gamma --unverified/);
  const b = n.wakeDecision(row(bare.deliver("from delta")), "vida-lead");
  assert.equal(b.allowed, false);
  assert.match(b.reason, /paired host delta has no owner key/);
  assert.match((n.sameOwner("epsilon") as { reason: string }).reason, /epsilon is not a paired host/);
  await dispatchWakes(n);
  assert.equal(woke(), "", "no provider prompt for either");
});

test("TBD-WAKE AC9 owner-signed deny and opt-out beat the default; the same-owner rate limit applies per sender", (t) => {
  const { n, owner, sign, unleased, row } = fixture(t);
  const deny = makeWakePolicy({ agents: ["vida-lead"], hosts: ["alpha"], fromAgents: ["vida-dev"], deny: true, ownerPub: owner.publicKey });
  assert.deepEqual([deny.effect, deny.level, deny.classes], ["deny", "ask", []]);
  assert.equal(sign(deny), null);
  const a = n.wakeDecision(row(unleased("denied").envelope.id), "vida-lead");
  assert.equal(a.allowed, false);
  assert.match(a.reason, new RegExp(`owner wake deny ${deny.id} stops vida-dev@alpha`));
  const other = sendLeased(n, { from: "other", to: ["vida-lead"], subject: "s", body: "b", kind: "request" });
  assert.equal(n.wakeDecision(row(other.envelope.id), "vida-lead").allowed, true, "a deny names its senders");
  assert.throws(() => makeWakePolicy({ agents: ["vida-lead"], hosts: ["alpha"], fromAgents: ["x"], deny: true, unverified: true, ownerPub: owner.publicKey }));
  const forged = makeWakePolicy({ agents: ["vida-lead"], hosts: ["alpha"], fromAgents: ["other"], deny: true, ownerPub: owner.publicKey });
  assert.equal(acceptSigned(n.store.db, { rec: forged, sig: signData(generateKeyPair().privateKey, canonical(forged)) }, "alpha"), "bad owner signature", "only the owner can deny");
  sign(makeRevocation(deny.id, owner.publicKey));
  const optOut = makeWakePolicy({ agents: ["vida-lead"], hosts: ["alpha"], fromAgents: ["*"], fromHosts: ["*"], deny: true, ownerPub: owner.publicKey });
  assert.equal(sign(optOut), null);
  assert.equal(n.wakeDecision(row(other.envelope.id), "vida-lead").allowed, false, "opt-out of the same-owner default");
  assert.match(policySummary(optOut), /opt-out of the same-owner default/);
  sign(makeRevocation(optOut.id, owner.publicKey));
  const prev = process.env.MBX_SAME_OWNER_WAKE_RATE; process.env.MBX_SAME_OWNER_WAKE_RATE = "2/3600";
  t.after(() => { if (prev === undefined) delete process.env.MBX_SAME_OWNER_WAKE_RATE; else process.env.MBX_SAME_OWNER_WAKE_RATE = prev; });
  const r = [unleased("r1"), unleased("r2"), unleased("r3")].map((s) => n.wakeDecision(row(s.envelope.id), "vida-lead"));
  // vida-dev already has one earlier message in the window ("denied"), so r2 is its third.
  assert.deepEqual(r.map((d) => d.allowed), [true, false, false]);
  assert.match(r[2].reason, /same-owner rate limit is 2/);
  assert.equal(n.wakeDecision(row(other.envelope.id), "vida-lead").allowed, true, "the limit is per sender");
});

test("review B1 the same-owner default stops at relay depth MAX_HOP (hop 7, 21 and 500 do not wake; hop 6 does)", (t) => {
  const { n, row } = fixture(t);
  const at = (hop: number) => row(n.send({ from: "vida-dev", to: ["vida-lead"], subject: "chain " + hop, body: "x", kind: "request", hop }).envelope.id);
  assert.equal(n.wakeDecision(at(6), "vida-lead").via, "same-owner");
  for (const hop of [7, 21, 500]) {
    const d = n.wakeDecision(at(hop), "vida-lead");
    assert.equal(d.allowed, false, "hop " + hop);
    assert.match(d.reason, new RegExp("relay depth " + hop + " exceeds 6"));
  }
  const leased = row(sendLeased(n, { from: "vida-dev", to: ["vida-lead"], subject: "leased chain", body: "x", kind: "request", hop: 7 }).envelope.id);
  assert.equal(n.wakeDecision(leased, "vida-lead").allowed, false, "a leased sender is bounded too");
});

test("review B2 the kill switch (policy revoke --all) keeps the owner opt-out in force; revoking the opt-out by name removes it", (t) => {
  const { n, owner, sign, unleased, row } = fixture(t);
  const optOut = makeWakePolicy({ agents: ["vida-lead"], hosts: ["alpha"], fromAgents: ["*"], fromHosts: ["*"], deny: true, ownerPub: owner.publicKey });
  assert.equal(sign(optOut), null);
  const m = row(unleased("x").envelope.id);
  assert.equal(n.wakeDecision(m, "vida-lead").allowed, false, "opt-out in force");
  sign(makeRevocation("*", owner.publicKey, new Date(Date.parse(optOut.iat) + 1)));
  const after = n.wakeDecision(m, "vida-lead");
  assert.equal(after.allowed, false, "the kill switch does not undo the opt-out");
  assert.match(after.reason, /owner wake deny/);
  sign(makeRevocation(optOut.id, owner.publicKey, new Date(Date.parse(optOut.iat) + 2)));
  assert.equal(n.wakeDecision(m, "vida-lead").via, "same-owner", "revoking the opt-out by name removes it");
});

test("D046 T786 an entry-point wake policy (--any-depth) wakes past relay depth 6; a plain wake policy and the same-owner default do not", (t) => {
  const { n, owner, sign, row } = fixture(t);
  const deep = (subject: string) => row(sendLeased(n, { from: "vida-dev", to: ["vida-lead"], subject, body: "x", kind: "request", hop: 13 }).envelope.id);
  const none = n.wakeDecision(deep("no policy"), "vida-lead");
  assert.equal(none.allowed, false);
  assert.match(none.reason, /relay depth 13 exceeds 6/);
  assert.match(none.reason, /--any-depth/, "the refusal names the entry-point remedy");
  const plain = makeWakePolicy({ agents: ["vida-lead"], hosts: ["alpha"], fromAgents: ["*"], ownerPub: owner.publicKey });
  assert.equal(sign(plain), null);
  const viaPlain = n.wakeDecision(deep("plain policy"), "vida-lead");
  assert.equal(viaPlain.allowed, false, "a plain wake policy keeps the depth cap");
  assert.match(viaPlain.reason, /relay depth 13 exceeds 6.*--any-depth/);
  const entry = makeWakePolicy({ agents: ["vida-lead"], hosts: ["alpha"], fromAgents: ["*"], anyDepth: true, ownerPub: owner.publicKey });
  assert.equal(entry.depth, "any");
  assert.match(policySummary(entry), /at any relay depth \(an entry point\)/);
  assert.equal(sign(entry), null);
  const ok = n.wakeDecision(deep("entry point"), "vida-lead");
  assert.equal(ok.allowed, true, ok.reason);
  assert.equal(ok.via, "wake-policy");
  assert.equal(ok.policy, entry.id);
  assert.match(ok.reason, /at any relay depth \(entry point\)/);
  // An owner deny still wins, and the record grants no authority beyond the wake.
  assert.equal(n.policyFor(deep("authority"), "vida-lead").level, "ask");
  const deny = makeWakePolicy({ agents: ["vida-lead"], hosts: ["alpha"], fromAgents: ["vida-dev"], deny: true, ownerPub: owner.publicKey });
  assert.equal(sign(deny), null);
  assert.equal(n.wakeDecision(deep("denied"), "vida-lead").allowed, false);
});

test("D046 T786 depth 'any' is only valid on a wake (not deny) record", (t) => {
  const { owner, sign } = fixture(t);
  assert.throws(() => makeWakePolicy({ agents: ["vida-lead"], hosts: ["alpha"], fromAgents: ["*"], deny: true, anyDepth: true, ownerPub: owner.publicKey }), /does not apply to a wake deny/);
  assert.throws(() => makePolicy({ level: "collaborate", agents: ["vida-lead"], hosts: ["alpha"], anyDepth: true, ownerPub: owner.publicKey }), /only to wake policies/);
  const forged = { ...makePolicy({ level: "collaborate", agents: ["vida-lead"], hosts: ["alpha"], ownerPub: owner.publicKey }), depth: "any" } as AnyRecord;
  assert.match(String(sign(forged)), /capability fields outside a capability record/);
  const badDeny = { ...makeWakePolicy({ agents: ["vida-lead"], hosts: ["alpha"], fromAgents: ["*"], deny: true, ownerPub: owner.publicKey }), depth: "any" } as AnyRecord;
  assert.match(String(sign(badDeny)), /bad wake depth/);
});

test("T790 an owner-less paired host certified with owner add-device counts as the same owner; revoking the record undoes it", async (t) => {
  const { n, owner, sign, row } = fixture(t);
  const issue = (rec: AnyRecord) => issueSigned(n.store.db, { rec, sig: signData(owner.privateKey, canonical(rec)) }, n.host);
  const bare = peerHost(t, n, "grok-box", null);
  const before = n.sameOwner("grok-box") as { ok: false; reason: string };
  assert.equal(before.ok, false);
  assert.match(before.reason, /no owner-signed device record \(on the machine with your owner key: agentmbx owner add-device grok-box\)/);
  // a record for another host key (a re-keyed or impostor box under the same name) proves nothing
  assert.equal(issue(makeDevice("grok-box", generateKeyPair().publicKey, owner.publicKey)), null);
  assert.equal(n.sameOwner("grok-box").ok, false);
  const dev = makeDevice("grok-box", bare.p.key.publicKey, owner.publicKey);
  assert.equal(issue(dev), null);
  const ok = n.sameOwner("grok-box") as { ok: true; evidence: string };
  assert.equal(ok.ok, true);
  assert.match(ok.evidence, new RegExp(`certified by owner .* \\(device record ${dev.id}\\)`));
  assert.equal(n.wakeDecision(row(bare.deliver("from grok-box")), "vida-lead").via, "same-owner");
  // a record signed by some other owner key is not this host's owner's word
  const other = generateKeyPair();
  const { n: n2 } = fixture(t);
  const bare2 = peerHost(t, n2, "hel1", null);
  const forged = makeDevice("hel1", bare2.p.key.publicKey, other.publicKey);
  n2.store.db.prepare("INSERT INTO devices (id,record,sig,received_at) VALUES (?,?,?,?)").run(forged.id, JSON.stringify(forged), signData(other.privateKey, canonical(forged)), new Date().toISOString());
  assert.equal(n2.sameOwner("hel1").ok, false);
  // revoke the device record: back to ask
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(sign(makeRevocation(dev.id, owner.publicKey)), null);
  assert.equal(n.sameOwner("grok-box").ok, false);
});

test("T790 v2: the newest certificate per device wins, a rotated-out key stops counting, expiry and device revocation end it", (t) => {
  const { n, owner, sign } = fixture(t);
  const issue = (rec: AnyRecord) => issueSigned(n.store.db, { rec, sig: signData(owner.privateKey, canonical(rec)) }, n.host);
  const bare = peerHost(t, n, "grok-box", null);
  const oldKey = generateKeyPair().publicKey;
  const first = makeDevice("grok-box", oldKey, owner.publicKey, new Date(Date.now() - 1000));
  assert.equal(first.v, 2); assert.equal(first.seq, 1); assert.deepEqual(first.prev_keys, []);
  assert.equal(issue(first), null);
  // the box re-keyed: the owner re-issues for the new key; the device id stays the first key's fingerprint
  const rotated = makeDevice("grok-box", bare.p.key.publicKey, owner.publicKey, new Date(), { previous: latestDevice(n.store.db, oldKey, first.owner_fp) });
  assert.equal(rotated.seq, 2); assert.deepEqual(rotated.prev_keys, [oldKey]);
  assert.equal(deviceId(rotated), deviceId(first));
  assert.equal(issue(rotated), null);
  assert.equal(n.sameOwner("grok-box").ok, true);
  assert.equal(certifiedDevice(n.store.db, "grok-box", oldKey, [owner.publicKey]), null, "seq 1 for the old key is superseded by seq 2");
  // an expired certificate proves nothing
  assert.equal(certifiedDevice(n.store.db, "grok-box", bare.p.key.publicKey, [owner.publicKey], Date.parse(rotated.exp) + 1), null);
  // a certificate past the 400-day cap is refused at the door
  const tooLong = { ...makeDevice("grok-box", bare.p.key.publicKey, owner.publicKey), seq: 9, exp: new Date(Date.now() + 401 * 86_400_000).toISOString() };
  assert.equal(issue(tooLong), "not a device record");
  // the doctor warns 30 days ahead
  assert.deepEqual(expiringDevices(n.store.db, Date.parse(rotated.exp) - 10 * 86_400_000).map((d) => d.host), ["grok-box"]);
  assert.deepEqual(expiringDevices(n.store.db, Date.now()), []);
  // a device revocation covering seq 2 ends it; a renewal at seq 3 restores it
  assert.equal(sign(makeDeviceRevocation(rotated, owner.publicKey)), null);
  assert.equal(n.sameOwner("grok-box").ok, false);
  const renewed = makeDevice("grok-box", bare.p.key.publicKey, owner.publicKey, new Date(), { previous: latestDevice(n.store.db, bare.p.key.publicKey, rotated.owner_fp) });
  assert.equal(renewed.seq, 3);
  assert.equal(issue(renewed), null);
  assert.equal(n.sameOwner("grok-box").ok, true);
});
