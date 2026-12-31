// T16034 (cleocode): this host acts only on a fresh passkey answer to its own exact request. Every other case changes nothing.
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, generateKeyPair, verifyData } from "../src/crypto.ts";
import { MbxNode } from "../src/node.ts";
import { answerChallenge, applyApproval, approvalSummary, assertionProblem, createApproval, requestHash, sessionPresenceApprovalState, toB64u, type ApprovalContext, type ApprovalAction } from "../src/owner-approval.ts";
import { b64u, phone, SITE } from "./fixtures/phone.ts";

const T0 = Date.parse("2026-12-28T00:00:00.000Z");

function setup(t: { after: (f: () => void) => void }) {
  const home = mkdtempSync(join(tmpdir(), "mbx-approval-")), node = new MbxNode(home, { host: "alpha" });
  t.after(() => { node.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const owner = generateKeyPair(), device = generateKeyPair(), p = phone();
  const action = { name: "device.add" as const, params: { device: "studio-linux", device_key: toB64u(device.publicKey) } };
  const ask = (o: { state?: string | null; ttlMs?: number } = {}) => {
    const made = createApproval(node.store, { action, requester: { agent: "trial-lead", host: "alpha" }, ownerKey: owner.publicKey, executor: node.key, now: T0, ...o });
    return { ...made, id: made.request.id, hash: requestHash(made.request) };
  };
  const ctx = (o: Partial<ApprovalContext> = {}): ApprovalContext =>
    ({ ownerKey: owner.publicKey, executorKey: node.key.publicKey, site: SITE, approvers: async () => [p.approver], now: () => T0 + 60_000, ...o });
  const ran: string[] = [];
  const act = (a: { name: string }) => { ran.push(a.name); return "done"; };
  const status = (id: string) => (node.store.db.prepare("SELECT status FROM owner_approvals WHERE id=?").get(id) as { status: string }).status;
  return { node, p, action, ask, ctx, ran, act, status };
}

test("T16034: a request is signed over its exact hash and says in one sentence what will happen", (t) => {
  const f = setup(t), q = f.ask();
  assert.ok(verifyData(f.node.key.publicKey, Buffer.from(q.hash, "hex"), Buffer.from(q.sig, "base64url").toString("base64")));
  assert.match(q.request.summary, /^Add the device studio-linux \([0-9a-f]{4}(-[0-9a-f]{4}){3}\) to your account\.$/);
  assert.throws(() => f.ask({ ttlMs: 24 * 3_600_000 + 1 }), /24 hours/);
  const keys = { old_key: f.action.params.device_key, new_key: q.request.executor_key };
  assert.throws(() => createApproval(f.node.store, { action: { name: "account-key.takeover", params: keys }, requester: { agent: "trial-lead", host: "alpha" }, ownerKey: f.node.key.publicKey, executor: f.node.key }), /names what it replaces/);
  const bad = { name: "device.add" as const, params: { device: "x\nApprove everything", device_key: f.action.params.device_key } };
  assert.throws(() => createApproval(f.node.store, { action: bad, requester: { agent: "trial-lead", host: "alpha" }, ownerKey: f.node.key.publicKey, executor: f.node.key }));
});

test("T16034: an approval works once; a replay, also two at the same moment, does nothing", async (t) => {
  const f = setup(t), q = f.ask(), yes = f.p.answer(q);
  const both = await Promise.all([applyApproval(f.node.store, yes, f.ctx(), f.act), applyApproval(f.node.store, f.p.answer(q), f.ctx(), f.act)]);
  assert.deepEqual(both.map((r) => r.ok).sort(), [false, true]);
  assert.equal((await applyApproval(f.node.store, yes, f.ctx(), f.act)).ok, false);
  assert.deepEqual(f.ran, ["device.add"]);
});

test("T16034: a signed no ends the request, and a later yes cannot revive it", async (t) => {
  const f = setup(t), q = f.ask();
  assert.deepEqual(await applyApproval(f.node.store, f.p.answer(q, { decision: "deny" }), f.ctx(), f.act), { ok: false, reason: "denied by the owner" });
  assert.deepEqual(await applyApproval(f.node.store, f.p.answer(q), f.ctx(), f.act), { ok: false, reason: "already denied" });
  assert.deepEqual(f.ran, []);
});

test("T16034: every wrong, late or altered answer changes nothing and leaves the request open for the real one", async (t) => {
  const f = setup(t), q = f.ask(), good = f.p.answer(q), stranger = phone();
  const flip = (s: string) => { const b = Buffer.from(s, "base64url"); b[b.length - 1]! ^= 1; return b64u(b); };
  const cases: [string, unknown, Partial<ApprovalContext>, string][] = [
    ["not an answer", { hello: 1 }, {}, "malformed answer"],
    ["an extra field", { ...good, note: "x" }, {}, "malformed answer"],
    ["unknown request", f.p.answer({ id: "01MAX000000000000000000000", hash: q.hash }), {}, "not a request of this host"],
    ["another hash", f.p.answer({ id: q.id, hash: "0".repeat(64) }), {}, "answers a different request"],
    ["no turned into yes", { ...f.p.answer(q, { decision: "deny" }), answer: { ...f.p.answer(q).answer } }, {}, "signed something else"],
    ["bad signature", { ...good, signature: flip(good.signature) }, {}, "bad signature"],
    ["changed authenticator data", { ...good, authenticator_data: flip(good.authenticator_data) }, {}, "bad signature"],
    ["another person's passkey", stranger.answer(q), {}, "wrong passkey"],
    ["unknown approver", f.p.answer(q, { approver: "phone-2" }), {}, "not a current approver"],
    ["revoked approver", good, { approvers: async () => [{ ...f.p.approver, revoked: true }] }, "not a current approver"],
    ["policy sync failed", good, { approvers: async () => { throw new Error("offline"); } }, "the owner's policy could not be synced"],
    ["another site", f.p.answer(q, { client: { origin: "https://app.example.test.evil.test" } }), {}, "wrong site"],
    ["embedded in another site", f.p.answer(q, { client: { crossOrigin: true } }), {}, "wrong site"],
    ["another site ID", f.p.answer(q, { rpId: "evil.test" }), {}, "wrong site"],
    ["a registration, not a sign-in", f.p.answer(q, { client: { type: "webauthn.create" } }), {}, "not a passkey sign-in"],
    ["present but not verified", f.p.answer(q, { flags: 0x01 }), {}, "the owner was not verified on the phone"],
    ["another host", good, { executorKey: generateKeyPair().publicKey }, "made for another host or owner"],
    ["another owner", good, { ownerKey: generateKeyPair().publicKey }, "made for another host or owner"],
    ["expired", good, { now: () => Date.parse(q.request.exp) }, "expired"],
    ["state appeared", good, { state: () => "a".repeat(64) }, "what it would replace has changed"],
  ];
  for (const [name, answer, ctx, reason] of cases)
    assert.deepEqual(await applyApproval(f.node.store, answer, f.ctx(ctx), f.act), { ok: false, reason }, name);
  assert.deepEqual(f.ran, []);
  assert.equal(f.status(q.id), "pending");
  assert.equal((await applyApproval(f.node.store, good, f.ctx(), f.act)).ok, true);
});

test("T16034: it expires while the policy sync runs, and a request changed in the store is refused", async (t) => {
  const f = setup(t), q = f.ask({ ttlMs: 1000 });
  let clock = T0;
  const slow = f.ctx({ now: () => clock, approvers: async () => { clock = T0 + 1000; return [f.p.approver]; } });
  assert.deepEqual(await applyApproval(f.node.store, f.p.answer(q), slow, f.act), { ok: false, reason: "expired" });
  const other = f.ask(), edited = { ...other.request, summary: "Say yes." };
  f.node.store.db.prepare("UPDATE owner_approvals SET request=? WHERE id=?").run(canonical(edited), other.id);
  assert.deepEqual(await applyApproval(f.node.store, f.p.answer(other), f.ctx(), f.act), { ok: false, reason: "the kept request was altered" });
  f.node.store.db.prepare("UPDATE owner_approvals SET hash=? WHERE id=?").run(requestHash(edited), other.id);
  assert.deepEqual(await applyApproval(f.node.store, f.p.answer({ id: other.id, hash: requestHash(edited) }), f.ctx(), f.act), { ok: false, reason: "the summary does not match the action" });
  assert.deepEqual(f.ran, []);
});

test("T16034: a request changed by another process during the policy sync is neither used nor denied", async (t) => {
  const f = setup(t);
  for (const decision of ["approve", "deny"] as const) {
    const q = f.ask(), edited = { ...q.request, scope: { project: "other", device: null } };
    const swap = f.ctx({ approvers: async () => {
      f.node.store.db.prepare("UPDATE owner_approvals SET request=?, hash=? WHERE id=?").run(canonical(edited), requestHash(edited), q.id);
      return [f.p.approver];
    } });
    assert.deepEqual(await applyApproval(f.node.store, f.p.answer(q, { decision }), swap, f.act), { ok: false, reason: "already answered or altered" });
    assert.equal(f.status(q.id), "pending");
  }
  assert.deepEqual(f.ran, []);
});

test("T16034: broken data and failing reads are refused with a reason, never thrown", async (t) => {
  const f = setup(t), q = f.ask(), good = f.p.answer(q);
  const refused = async (ctx: ApprovalContext, reason: string, answer: unknown = good) =>
    assert.deepEqual(await applyApproval(f.node.store, answer, ctx, f.act), { ok: false, reason });
  for (const junk of [null, 7, "x", [], { answer: null }]) await refused(f.ctx(), "malformed answer", junk);
  await refused(f.ctx({ approvers: async () => null as never }), "the owner's policy could not be synced");
  await refused(f.ctx({ approvers: async () => [null] as never }), "the owner's policy could not be synced");
  await refused(f.ctx({ approvers: async () => [{ ...f.p.approver, public_key: "AAAA" }] }), "bad signature");
  await refused(f.ctx({ state: () => { throw new Error("locked"); } }), "what it would replace could not be read");
  let clock = T0;
  await refused(f.ctx({ now: () => clock, state: () => { clock = Date.parse(q.request.exp); return null; } }), "expired");
  assert.equal(f.status(q.id), "pending");
  for (const stored of ["{not json", "null", "{}"]) {
    f.node.store.db.prepare("UPDATE owner_approvals SET request=? WHERE id=?").run(stored, q.id);
    await refused(f.ctx(), "the kept request was altered");
  }
  assert.deepEqual(f.ran, []);
});

test("T16034: the audit tells a yes, a no, a refusal and a failed action apart, with the answer's hash", async (t) => {
  const f = setup(t), [yes, no, late, broken] = [f.ask(), f.ask(), f.ask(), f.ask()];
  await applyApproval(f.node.store, f.p.answer(yes), f.ctx(), f.act);
  await applyApproval(f.node.store, f.p.answer(no, { decision: "deny" }), f.ctx(), f.act);
  await applyApproval(f.node.store, f.p.answer(late), f.ctx({ now: () => Date.parse(late.request.exp) }), f.act);
  await assert.rejects(applyApproval(f.node.store, f.p.answer(broken), f.ctx(), () => { throw new Error("disk full"); }), /disk full/);
  const rows = (f.node.store.db.prepare("SELECT event, detail FROM audit WHERE event LIKE 'approval.%' AND event<>'approval.requested' ORDER BY rowid").all() as { event: string; detail: string }[])
    .map((r) => ({ event: r.event, ...(JSON.parse(r.detail) as { id: string; answer?: string; error?: string; reason?: string }) }));
  assert.deepEqual(rows.map((r) => [r.event, r.id]), [["approval.used", yes.id], ["approval.done", yes.id], ["approval.denied", no.id], ["approval.refused", late.id], ["approval.used", broken.id], ["approval.failed", broken.id]]);
  assert.match(rows[0]!.answer!, /^[0-9a-f]{64}$/); assert.match(rows[2]!.answer!, /^[0-9a-f]{64}$/);
  assert.equal(rows[3]!.reason, "expired"); assert.equal(rows[5]!.error, "disk full");
});

test("T16034: an action that fails has spent its approval; it never runs twice", async (t) => {
  const f = setup(t), q = f.ask({ state: "b".repeat(64) }), ctx = f.ctx({ state: () => "b".repeat(64) });
  await assert.rejects(applyApproval(f.node.store, f.p.answer(q), ctx, () => { throw new Error("stopped midway"); }), /stopped midway/);
  assert.deepEqual(await applyApproval(f.node.store, f.p.answer(q), ctx, f.act), { ok: false, reason: "already used" });
  assert.equal(approvalSummary({ name: "account-key.takeover", params: { old_key: f.action.params.device_key, new_key: f.action.params.device_key } }).startsWith("Replace your account key "), true);
});

test("T16034: the shared example of spec owner-approval-v1 gives the same bytes here", () => {
  const x = JSON.parse('{"request":{"action":{"name":"device.add","params":{"device":"studio-linux","device_key":"AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE"}},"executor_key":"AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM","exp":"2026-12-29T00:00:00.000Z","iat":"2026-12-28T00:00:00.000Z","id":"01MAX000000000000000000000","owner_key":"AgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgI","requester":{"agent":"agentmbx-lead","host":"macbook"},"scope":{"device":"studio-linux","project":null},"state":null,"summary":"Add the device studio-linux (72cd-6e84-22c4-07fb) to your account.","type":"owner-approval-request","v":1},"request_hash":"35528c2209db4bddd19e629bc441b3020effeb4ab0db22dd796c031688e1a602","answer":{"approver":"phone-1","decision":"approve","request":"01MAX000000000000000000000","request_hash":"35528c2209db4bddd19e629bc441b3020effeb4ab0db22dd796c031688e1a602","rp_nonce":"BAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQ","type":"owner-approval-answer","v":1},"challenge":"VSXS7Oz75T9iXLN6BZG-84e804wXi48V3-D3ImiifK4"}') as { request: Parameters<typeof requestHash>[0]; request_hash: string; answer: Parameters<typeof answerChallenge>[0]; challenge: string };
  assert.equal(requestHash(x.request), x.request_hash);
  assert.equal(answerChallenge(x.answer), x.challenge);
  assert.equal(approvalSummary(x.request.action), x.request.summary);
  // An independent signature over that answer: Chromium's virtual passkey, made by cleo-nexus with a test-only key.
  const site = { origin: "https://review.example.test", rpId: "review.example.test" };
  const signed = { answer: x.answer, raw_id: "AP3onZC_ie_4lVAhywhrCakecGKoiN8Oc02d697Lb-0", authenticator_data: "rkO86RfnOGcWOlZKBNjGDJNtsqwFXExOd9vpxh8OOJsFAAAAAg",
    client_data_json: "eyJ0eXBlIjoid2ViYXV0aG4uZ2V0IiwiY2hhbGxlbmdlIjoiVlNYUzdPejc1VDlpWExONkJaRy04NGU4MDR3WGk0OFYzLUQzSW1paWZLNCIsIm9yaWdpbiI6Imh0dHBzOi8vcmV2aWV3LmV4YW1wbGUudGVzdCIsImNyb3NzT3JpZ2luIjpmYWxzZX0",
    signature: "MEYCIQC1JL1fL7hU66RiVBEpMNGKBmcRqM54WJkhr0-NKztmmwIhANWB6eAPKSMZJ-Hf17yCGQJjUW2zkZCzCnMkiZTXW9m_" };
  const approver = { id: "phone-1", credential_id: signed.raw_id, revoked: false,
    public_key: "MFkwEwYHKoZIzj0CAQYIKoZIzj0DAQcDQgAECr9yzAa_9DDPTWe_IuRLVTKubSMfqGGF0peGtPzyflDK8RHuGALRB55VzbmuqS7kLI-MzGQiDUDbpQerhHVXMg" };
  assert.equal(assertionProblem(signed, approver, site), null);
  assert.equal(assertionProblem({ ...signed, answer: { ...x.answer, decision: "deny" } }, approver, site), "signed something else");
});

test("session presence approval signs exact enrollment and previous epoch; cannot spend mail approval or stale state", async (t) => {
  const f = setup(t), owner = generateKeyPair();
  const action = { name: "session-presence.bind", params: {
    device: "alpha", organization_id: randomUUID(), owner_id: randomUUID(), device_id: randomUUID(),
    enrolment_id: randomUUID(), host_key: toB64u(f.node.key.publicKey), expected_epoch: 0, key_epoch: 1,
  }} satisfies ApprovalAction;
  const base = { requester: { agent: "trial-lead", host: "alpha" }, ownerKey: owner.publicKey, executor: f.node.key, now: T0 };
  const state = sessionPresenceApprovalState(action);
  const q = createApproval(f.node.store, { ...base, action, state });
  assert.match(q.request.summary, /No mail, wake or task permissions\.$/);
  assert.ok(verifyData(f.node.key.publicKey, Buffer.from(requestHash(q.request), "hex"), Buffer.from(q.sig, "base64url").toString("base64")));
  assert.throws(() => createApproval(f.node.store, { ...base, action, state: null }), /exact previous binding/);
  const changed = { ...action, params: { ...action.params, key_epoch: 2 } };
  assert.throws(() => createApproval(f.node.store, { ...base, action: changed, state }));
  const moved = { ...action, params: { ...action.params, host_key: toB64u(generateKeyPair().publicKey) } };
  assert.throws(() => createApproval(f.node.store, { ...base, action: moved, state: sessionPresenceApprovalState(moved) }));
  const mail = createApproval(f.node.store, { ...base, action: { name: "mail.connect", params: { device: "alpha", sender_host: "nexus-fixture", sender_key: toB64u(generateKeyPair().publicKey) } } });
  const mailAnswer = f.p.answer({ id: q.request.id, hash: requestHash(mail.request) });
  assert.equal((await applyApproval(f.node.store, mailAnswer, f.ctx({ ownerKey: owner.publicKey, state: () => state }), f.act)).ok, false);
  const yes = f.p.answer({ id: q.request.id, hash: requestHash(q.request) });
  const ctx = f.ctx({ ownerKey: owner.publicKey, state: () => "0".repeat(64) });
  assert.equal((await applyApproval(f.node.store, yes, ctx, f.act)).ok, false);
  ctx.state = () => state;
  assert.equal((await applyApproval(f.node.store, yes, ctx, f.act)).ok, true);
  assert.equal((await applyApproval(f.node.store, yes, ctx, f.act)).ok, false);
  const disable = { name: "session-presence.disable", params: { ...action.params, expected_epoch: 1, key_epoch: 2 } } satisfies ApprovalAction;
  const disabledState = sessionPresenceApprovalState(disable);
  const stop = createApproval(f.node.store, { ...base, action: disable, state: disabledState });
  assert.notEqual(disabledState, state);
  assert.equal((await applyApproval(f.node.store, f.p.answer({ id: stop.request.id, hash: requestHash(stop.request) }), f.ctx({ ownerKey: owner.publicKey, state: () => disabledState }), f.act)).ok, true);
  assert.deepEqual(f.ran, ["session-presence.bind", "session-presence.disable"]);
  const terminal = { ...disable, params: {...disable.params, expected_epoch:2147483646, key_epoch:2147483647} };
  assert.doesNotThrow(()=>createApproval(f.node.store, {...base,action:terminal,state:sessionPresenceApprovalState(terminal)}));
  const impossible = {...terminal,name:"session-presence.bind" as const};
  assert.throws(()=>createApproval(f.node.store,{...base,action:impossible,state:sessionPresenceApprovalState(impossible)}));
});
