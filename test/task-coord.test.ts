// task/v1 (task-coord.ts): schema, validation, attribution, wake mapping, body content plane and the fenced reducer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildEnvelope, checkMetadata, checkShape, signEnvelope, verifyEnvelope, type Envelope } from "../src/envelope.ts";
import { generateKeyPair } from "../src/crypto.ts";
import { MbxNode } from "../src/node.ts";
import {
  buildTaskMetadata, checkTaskMeta, parseTaskBody, readTaskMeta, reduceTaskEvents, renderTaskBody, taskActor, taskAddress,
  taskEnvelopeKind, taskIdempotencyKey, taskSubject, TASK_OPS, TASK_V1, type TaskActor, type TaskMeta, type TaskMetaInput, type TaskObservation,
} from "../src/task-coord.ts";
import * as core from "../src/core.ts";
import * as relay from "../src/relay-stateless.ts";

const SHA = "a".repeat(40), PACKET = "b".repeat(64);
/** One valid input per op and stage that the schema allows, so every op is exercised. */
const VALID: TaskMetaInput[] = [
  { op: "claim", stage: "intent", task: "T1", seq: 1, mode: "acquire", expires_at: "2026-12-13T20:00:00.000Z" },
  { op: "claim", stage: "applied", task: "T1", seq: 2, epoch: 3, holder: { agent: "worker@mac-mini", session: "ses_1" }, lease_expires_at: "2026-12-13T20:30:00.000Z" },
  { op: "claim", stage: "refused", task: "T1", seq: 3, code: "E_TASK_CLAIMED", holder: { agent: "other@linux-box" } },
  { op: "release", stage: "applied", task: "T1", seq: 4, epoch: 3 },
  { op: "progress", stage: "applied", task: "T1", seq: 5, epoch: 3, state: "testing", pct: 60 },
  { op: "block", stage: "applied", task: "T1", seq: 6, epoch: 3, blocked_by: ["T2"], needs: "owner" },
  { op: "unblock", stage: "applied", task: "T1", seq: 7, epoch: 3 },
  { op: "decompose", stage: "intent", task: "T1", seq: 8, children: 2 },
  { op: "decompose", stage: "applied", task: "T1", seq: 9, child_ids: ["T10", "T11"] },
  { op: "handoff", stage: "applied", task: "T1", seq: 10, epoch: 3, to: "role:reviewer" },
  { op: "review_request", stage: "applied", task: "T1", seq: 11, pr: 57, head: SHA, acs: ["AC1", "AC2"], reviewer: "agentmbx-dev@mac-mini" },
  { op: "verdict", stage: "applied", task: "T1", seq: 12, pr: 57, head: SHA, ac: "AC1", verdict: "met", packet_sha256: PACKET },
  { op: "done", stage: "applied", task: "T1", seq: 13, project: "cleo", pr: 57, commit: SHA },
];

test("every op builds valid metadata that a v3 envelope carries, signs and verifies", () => {
  assert.deepEqual([...new Set(VALID.map((x) => x.op))].sort(), [...TASK_OPS].sort());
  const k = generateKeyPair();
  for (const input of VALID) {
    const md = buildTaskMetadata(input);
    assert.equal(md.task.v, TASK_V1);
    assert.equal(checkMetadata(md), null, input.op);
    const kind = taskEnvelopeKind(md.task);
    const e = signEnvelope(buildEnvelope({ from: "worker@mac-mini", to: [taskAddress(md.task.task)], subject: taskSubject(md.task), body: "x", kind: kind.kind, needs_reply: kind.needs_reply, metadata: md }), "mac-mini", k.publicKey, k.privateKey);
    assert.equal(checkShape(e), null, input.op);
    assert.equal(verifyEnvelope(e, k.publicKey), true);
    const back = readTaskMeta(e);
    assert.ok(back && back.ok, input.op);
    assert.deepEqual(back.task, md.task);
    // the task object is covered by the host signature: changing it breaks verification
    const tampered = { ...e, metadata: { task: { ...md.task, seq: md.task.seq + 100 } } } as Envelope;
    assert.equal(verifyEnvelope(tampered, k.publicKey), false);
  }
});

test("the schema refuses self-asserted attribution and fields from other ops", () => {
  const base = { v: TASK_V1, op: "progress", stage: "applied", task: "T1", seq: 1 };
  for (const field of ["actor", "agent", "by", "from", "harness", "provider", "host"]) {
    assert.match(checkTaskMeta({ ...base, [field]: "claude" }) ?? "", /not allowed/, field);
  }
  assert.match(checkTaskMeta({ ...base, to: "x@y" }) ?? "", /not allowed for op progress/);
  assert.match(checkTaskMeta({ ...base, op: "claim", stage: "applied" }) ?? "", /names its holder/);
});

test("bad values are refused with a reason", () => {
  const ok: TaskMeta = { v: TASK_V1, op: "verdict", stage: "applied", task: "T9", seq: 0, pr: 1, head: SHA, ac: "AC3", verdict: "unmet", packet_sha256: PACKET };
  assert.equal(checkTaskMeta(ok), null);
  const bad: [Partial<Record<keyof TaskMeta, unknown>>, RegExp][] = [
    [{ v: "task/v2" }, /v must be/], [{ op: "steal" }, /task.op/], [{ stage: "maybe" }, /task.stage/], [{ task: "123" }, /CLEO task id/],
    [{ task: "task:T1" }, /CLEO task id/], [{ seq: -1 }, /seq/], [{ seq: 1.5 }, /seq/], [{ epoch: -2 }, /epoch/], [{ ac: "A1" }, /task.ac/],
    [{ verdict: "approve" }, /verdict/], [{ packet_sha256: "abc" }, /packet_sha256/], [{ head: "XYZ" }, /head/], [{ pr: 0 }, /pr/],
    [{ project: "Bad Slug" }, /project/], [{ expires_at: "2026-12-13T20:00:00.000Z" }, /intents only/], [{ code: "E_X" }, /refused only/],
  ];
  for (const [patch, re] of bad) assert.match(checkTaskMeta({ ...ok, ...patch }) ?? "", re, JSON.stringify(patch));
  assert.match(checkTaskMeta({ v: TASK_V1, op: "claim", stage: "refused", task: "T1", seq: 1 }) ?? "", /needs code/);
  assert.match(checkTaskMeta({ v: TASK_V1, op: "claim", stage: "intent", task: "T1", seq: 1, holder: { agent: "a@b" } }) ?? "", /holder/);
  assert.match(checkTaskMeta({ v: TASK_V1, op: "block", stage: "applied", task: "T1", seq: 1, blocked_by: ["T2", "T2"] }) ?? "", /blocked_by/);
  assert.match(checkTaskMeta({ v: TASK_V1, op: "handoff", stage: "applied", task: "T1", seq: 1, to: "*" }) ?? "", /task.to/);
  assert.match(checkTaskMeta({ v: TASK_V1, op: "decompose", stage: "intent", task: "T1", seq: 1 }) ?? "", /how many children/);
  assert.match(checkTaskMeta(null) ?? "", /plain object/);
  assert.match(checkTaskMeta([]) ?? "", /plain object/);
  assert.throws(() => buildTaskMetadata({ op: "done", stage: "applied", task: "T1", seq: 1, commit: "zz" }), /task.commit/);
  assert.equal(readTaskMeta({ metadata: { cost: 1 } }), null);
  assert.equal(readTaskMeta({}), null);
  assert.deepEqual(readTaskMeta({ metadata: { task: { v: TASK_V1 } } }), { ok: false, reason: "bad task.op" });
});

test("wake mapping: intents and asks wake, applied facts are status", () => {
  assert.deepEqual(taskEnvelopeKind({ op: "claim", stage: "intent" }), { kind: "request", needs_reply: true });
  assert.deepEqual(taskEnvelopeKind({ op: "claim", stage: "refused" }), { kind: "reply", needs_reply: false });
  assert.deepEqual(taskEnvelopeKind({ op: "claim", stage: "applied" }), { kind: "status", needs_reply: false });
  assert.deepEqual(taskEnvelopeKind({ op: "progress", stage: "applied" }), { kind: "status", needs_reply: false });
  assert.deepEqual(taskEnvelopeKind({ op: "handoff", stage: "applied" }), { kind: "task", needs_reply: true });
  assert.deepEqual(taskEnvelopeKind({ op: "review_request", stage: "applied" }), { kind: "request", needs_reply: true });
  assert.deepEqual(taskEnvelopeKind({ op: "verdict", stage: "applied", verdict: "unmet" }), { kind: "reply", needs_reply: true });
  assert.deepEqual(taskEnvelopeKind({ op: "verdict", stage: "applied", verdict: "met" }), { kind: "reply", needs_reply: false });
  assert.deepEqual(taskEnvelopeKind({ op: "block", stage: "applied", needs: "owner" }), { kind: "request", needs_reply: true });
  assert.deepEqual(taskEnvelopeKind({ op: "block", stage: "applied", needs: "external" }), { kind: "status", needs_reply: false });
});

test("addresses, subjects and idempotency keys", () => {
  assert.equal(taskAddress("T792"), "task:T792");
  assert.throws(() => taskAddress("792"), /not a CLEO task id/);
  assert.equal(taskSubject({ task: "T1", op: "claim", stage: "intent" }), "task/v1 T1 claim intent");
  const key = taskIdempotencyKey({ task: "T123456789012345", op: "review_request", stage: "applied", seq: Number.MAX_SAFE_INTEGER, project: "a".repeat(32) });
  assert.ok(key.length <= 100, String(key.length));
  assert.equal(taskIdempotencyKey({ task: "T1", op: "claim", stage: "intent", seq: 1 }), "task/v1:-:T1:claim:intent:1");
  assert.notEqual(taskIdempotencyKey({ task: "T1", op: "claim", stage: "intent", seq: 1 }), taskIdempotencyKey({ task: "T1", op: "claim", stage: "intent", seq: 2 }));
});

test("taskActor attributes from verified envelope fields, never from the payload", () => {
  const k = generateKeyPair();
  const md = buildTaskMetadata({ op: "progress", stage: "applied", task: "T1", seq: 1, pct: 10 });
  const e = signEnvelope({ ...buildEnvelope({ from: "kimi-dev@linux-box", to: ["task:T1"], subject: "s", body: "b", metadata: md, onBehalfOf: "agent-6" }) }, "linux-box", k.publicKey, k.privateKey);
  e.meta.sender_verification = "leased";
  const signed = signEnvelope(e, "linux-box", k.publicKey, k.privateKey);
  const a = taskActor(signed, { senderVerified: verifyEnvelope(signed, k.publicKey) });
  assert.deepEqual(a, { address: "kimi-dev@linux-box", agent: "kimi-dev", host: "linux-box", host_key: signed.sig!.key, verification: "leased", on_behalf_of: "agent-6", verified: true, leased: true });
  // a caller that did not verify gets an unverified actor, and a from at another host than sig.host is never verified
  assert.equal(taskActor(signed, { senderVerified: false }).verified, false);
  assert.equal(taskActor({ ...signed, from: "kimi-dev@mac-mini" }, { senderVerified: true }).verified, false);
  const cloud = taskActor({ ...signed, from: "claude-1@nexus-acme", sig: { ...signed.sig!, host: "nexus-acme" }, meta: { ...signed.meta, sender_verification: "cloud-delegated" } }, { senderVerified: true });
  assert.equal(cloud.verification, "cloud-delegated");
  assert.equal(cloud.leased, false);
});

test("a paired host stores task metadata intact and the receiver attributes it to the signing host", t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-task-"));
  const a = new MbxNode(join(home, "a"), { host: "alpha" });
  const b = new MbxNode(join(home, "b"), { host: "beta" });
  t.after(() => { a.close(); b.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  b.upsertPendingPeer({ host: "alpha", pubkey: a.key.publicKey, owner_pubkey: null, addr: "127.0.0.1:0", code: "000000", nonce_local: "n", nonce_remote: "n" });
  b.approvePeer("alpha"); b.registerAgent("lead");
  const md = buildTaskMetadata({ op: "claim", stage: "intent", task: "T42", seq: 1, mode: "acquire" });
  const kind = taskEnvelopeKind(md.task);
  const e = signEnvelope(buildEnvelope({ from: "worker@alpha", to: ["lead@beta"], subject: taskSubject(md.task), body: renderTaskBody("Claiming T42.", { note: "starting now" }), kind: kind.kind, needs_reply: kind.needs_reply, metadata: md }), "alpha", a.key.publicKey, a.key.privateKey);
  assert.equal(b.receive(e, "alpha"), "accepted");
  const row = b.store.db.prepare("SELECT envelope, body FROM messages WHERE id=?").get(e.id) as { envelope: string; body: string };
  const stored = JSON.parse(row.envelope) as Envelope;
  const read = readTaskMeta(stored);
  assert.ok(read && read.ok);
  assert.equal(read.task.task, "T42");
  const actor = taskActor(stored, { senderVerified: verifyEnvelope(stored, a.key.publicKey) });
  assert.equal(actor.verified, true);
  assert.equal(actor.host_key, e.sig!.key);
  const body = parseTaskBody(row.body);
  assert.ok(body && body.ok);
  assert.equal(body.content.note, "starting now");
});

test("task body content: prose rides in the body, round-trips, and is validated", () => {
  const content = { reason: "split by layer", children: [{ title: "Schema", acceptance: ["checkTaskMeta refuses unknown fields", "tests pass"] }, { title: "Adapter", acceptance: ["maps claim to tasks.claim"] }] };
  const body = renderTaskBody("Splitting T1 into two.", content);
  const back = parseTaskBody(body);
  assert.ok(back && back.ok);
  assert.deepEqual(back.content, content);
  assert.equal(back.summary, "Splitting T1 into two.");
  assert.equal(parseTaskBody("just prose"), null);
  assert.deepEqual(parseTaskBody(body + body), { ok: false, reason: "more than one task body block" });
  assert.deepEqual(parseTaskBody("~~~task-body/v1\n{\"note\":1}\n~~~"), { ok: false, reason: "bad task body note" });
  assert.deepEqual(parseTaskBody("~~~task-body/v1\nnot json\n~~~"), { ok: false, reason: "task body block is not JSON" });
  assert.deepEqual(parseTaskBody("~~~task-body/v1\n{}"), { ok: false, reason: "unterminated task body block" });
  assert.throws(() => renderTaskBody("x", { children: [{ title: "a\nb", acceptance: ["x"] }] }), /title/);
  assert.throws(() => renderTaskBody("x", { children: [{ title: "a", acceptance: [] }] }), /acceptance/);
  assert.throws(() => renderTaskBody("x", { secret: "y" } as never), /field/);
});

// ---- reducer ----------------------------------------------------------------------------------------------------------
const actor = (address: string, verified = true): TaskActor => {
  const [agent, host] = address.split("@");
  return { address, agent, host, host_key: host + "-key", verification: "leased", on_behalf_of: null, verified, leased: verified };
};
const AUTH = actor("cleo-tasks@mac-mini");
let n = 0;
const obs = (who: TaskActor, input: TaskMetaInput, minute: number): TaskObservation =>
  ({ id: "ID" + String(++n).padStart(24, "0"), ts: new Date(Date.UTC(2026, 11, 13, 19, minute)).toISOString(), actor: who, task: buildTaskMetadata(input).task });
const isAuthority = (a: TaskActor) => a.address === AUTH.address;

test("reduce: the authority's applied claim decides; a racing claim is refused and recorded", () => {
  const w1 = actor("worker-a@linux-box"), w2 = actor("worker-b@mac-mini");
  const events = [
    obs(w1, { op: "claim", stage: "intent", task: "T1", seq: 1 }, 0),
    obs(w2, { op: "claim", stage: "intent", task: "T1", seq: 1 }, 0),
    obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 1, holder: { agent: w1.address } }, 1),
    obs(AUTH, { op: "claim", stage: "refused", task: "T1", seq: 2, code: "E_TASK_CLAIMED", holder: { agent: w1.address } }, 1),
  ];
  for (const order of [events, [...events].reverse()]) {
    const v = reduceTaskEvents("T1", order, { isAuthority });
    assert.equal(v.holder?.agent, w1.address);
    assert.equal(v.holder?.confirmed, true);
    assert.equal(v.epoch, 1);
    assert.deepEqual(v.refusals.map((r) => [r.code, r.holder]), [["E_TASK_CLAIMED", w1.address]]);
    assert.deepEqual(v.pending, []);
  }
});

test("reduce: fencing drops a previous holder's events after a take-over", () => {
  const old = actor("worker-a@linux-box"), next = actor("worker-b@mac-mini");
  const v = reduceTaskEvents("T1", [
    obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 1, holder: { agent: old.address } }, 0),
    obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 2, epoch: 2, holder: { agent: next.address }, mode: "take-over" }, 5),
    obs(old, { op: "progress", stage: "applied", task: "T1", seq: 7, epoch: 1, pct: 90 }, 6),
    obs(old, { op: "done", stage: "applied", task: "T1", seq: 8, epoch: 1 }, 7),
    obs(next, { op: "progress", stage: "applied", task: "T1", seq: 1, epoch: 2, pct: 20, state: "active" }, 8),
  ], { isAuthority });
  assert.equal(v.holder?.agent, next.address);
  assert.equal(v.pct, 20);
  assert.equal(v.done, null);
  assert.equal(v.ignored.length, 2);
  assert.ok(v.ignored.every((i) => /stale epoch 1 < 2|not from the holder/.test(i.reason)), JSON.stringify(v.ignored));
});

test("reduce: only the holder or the authority moves a task; unverified senders are ignored", () => {
  const holder = actor("worker-a@linux-box"), stranger = actor("drive-by@elsewhere"), forged = actor("worker-a@linux-box", false);
  const v = reduceTaskEvents("T1", [
    obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 4, holder: { agent: holder.address } }, 0),
    obs(stranger, { op: "release", stage: "applied", task: "T1", seq: 1, epoch: 4 }, 1),
    obs(forged, { op: "done", stage: "applied", task: "T1", seq: 1, epoch: 4 }, 2),
    obs(holder, { op: "block", stage: "applied", task: "T1", seq: 2, epoch: 4, blocked_by: ["T9"], needs: "agent" }, 3),
    obs(holder, { op: "progress", stage: "applied", task: "T1", seq: 3, pct: 50 }, 4),
    obs(holder, { op: "unblock", stage: "applied", task: "T1", seq: 4, epoch: 4 }, 5),
    obs(holder, { op: "done", stage: "applied", task: "T1", seq: 5, epoch: 4, pr: 9 }, 6),
  ], { isAuthority });
  assert.equal(v.holder?.agent, holder.address);
  assert.equal(v.blocked, null);
  assert.equal(v.pct, null, "a holder event without the epoch is ignored while the claim has one");
  assert.deepEqual(v.done, { confirmed: false, by: holder.address, pr: 9, commit: null });
  assert.deepEqual(v.ignored.map((i) => i.reason), ["not from the holder or the task authority", "sender not verified", "holder event without an epoch while the claim has one"]);
  const confirmed = reduceTaskEvents("T1", [obs(AUTH, { op: "done", stage: "applied", task: "T1", seq: 9, pr: 9 }, 9)], { isAuthority });
  assert.equal(confirmed.done?.confirmed, true);
});

test("reduce: duplicates, seq reuse, same-epoch conflicts and expired intents", () => {
  const w1 = actor("worker-a@linux-box"), w2 = actor("worker-b@mac-mini");
  const dup = obs(w1, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 1, holder: { agent: w1.address } }, 0);
  const v = reduceTaskEvents("T1", [
    dup, dup,
    obs(w1, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 1, holder: { agent: w1.address }, mode: "renew" }, 1),
    obs(w2, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 1, holder: { agent: w2.address } }, 2),
    obs(w2, { op: "claim", stage: "intent", task: "T1", seq: 2, expires_at: "2026-12-13T19:00:30.000Z" }, 3),
    obs(w2, { op: "decompose", stage: "intent", task: "T1", seq: 3, children: 2 }, 4),
    obs(w1, { op: "claim", stage: "applied", task: "T2", seq: 9, epoch: 1, holder: { agent: w1.address } }, 5),
  ], { isAuthority, now: Date.UTC(2026, 11, 13, 20) });
  assert.equal(v.holder?.agent, w1.address, "first unconfirmed report holds; the same-epoch rival is a conflict");
  assert.equal(v.holder?.confirmed, false);
  assert.equal(v.conflicts.length, 2);
  assert.match(v.conflicts[0], /reused seq 1/);
  assert.match(v.conflicts[1], /epoch 1 claimed by both/);
  assert.deepEqual(v.pending.map((p) => p.op), ["decompose"], "the expired claim intent is dropped");
  // the authority overrides an unconfirmed report at the same epoch
  const fixed = reduceTaskEvents("T1", [
    obs(w2, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 1, holder: { agent: w2.address } }, 0),
    obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 1, holder: { agent: w1.address } }, 1),
  ], { isAuthority });
  assert.equal(fixed.holder?.agent, w1.address);
  assert.equal(fixed.holder?.confirmed, true);
});

test("reduce: reviews, verdicts (latest per reviewer and criterion), handoffs and children", () => {
  const author = actor("cleo-dev@mac-mini"), reviewer = actor("agentmbx-dev@linux-box");
  const v = reduceTaskEvents("T1", [
    obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 1, holder: { agent: author.address } }, 0),
    obs(author, { op: "decompose", stage: "applied", task: "T1", seq: 2, epoch: 1, child_ids: ["T5", "T6"] }, 1),
    obs(author, { op: "review_request", stage: "applied", task: "T1", seq: 3, epoch: 1, pr: 57, head: SHA, acs: ["AC1", "AC2"], reviewer: reviewer.address }, 2),
    obs(author, { op: "verdict", stage: "applied", task: "T1", seq: 4, pr: 57, head: SHA, ac: "AC1", verdict: "met", packet_sha256: PACKET }, 3),
    obs(reviewer, { op: "verdict", stage: "applied", task: "T1", seq: 1, pr: 57, head: SHA, ac: "AC1", verdict: "unmet", packet_sha256: PACKET }, 4),
    obs(reviewer, { op: "verdict", stage: "applied", task: "T1", seq: 2, pr: 57, head: SHA, ac: "AC1", verdict: "met", packet_sha256: PACKET }, 5),
    obs(reviewer, { op: "verdict", stage: "applied", task: "T1", seq: 3, pr: 57, head: SHA, ac: "AC2", verdict: "met", packet_sha256: PACKET }, 6),
    obs(author, { op: "handoff", stage: "applied", task: "T1", seq: 5, epoch: 1, to: "role:release" }, 7),
  ], { isAuthority });
  assert.deepEqual(v.child_ids, ["T5", "T6"]);
  assert.equal(v.reviews.length, 1);
  assert.deepEqual(v.verdicts.map((r) => [r.ac, r.verdict, r.reviewer]), [["AC1", "met", reviewer.address], ["AC2", "met", reviewer.address]]);
  assert.deepEqual(v.ignored.map((i) => i.reason), ["the holder cannot record a verdict on its own task"]);
  assert.deepEqual(v.handoffs.map((h) => h.to), ["role:release"]);
});

test("task/v1 helpers are exported from agentmbx/core and agentmbx/relay", () => {
  for (const m of [core, relay] as Record<string, unknown>[]) {
    for (const name of ["buildTaskMetadata", "checkTaskMeta", "readTaskMeta", "reduceTaskEvents", "taskActor", "taskEnvelopeKind", "taskIdempotencyKey", "renderTaskBody", "parseTaskBody"])
      assert.equal(typeof m[name], "function", name);
    assert.equal(m.TASK_V1, "task/v1");
  }
});
