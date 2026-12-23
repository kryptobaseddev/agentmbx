// task/v1 (task-coord.ts): schema, validation, attribution, wake mapping, body content plane and the fenced reducer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildEnvelope, checkMetadata, checkShape, signEnvelope, verifyEnvelope, type Envelope } from "../src/envelope.ts";
import { generateKeyPair } from "../src/crypto.ts";
import { MbxNode } from "../src/node.ts";
import {
  buildTaskMetadata, checkDecomposeChildren, checkIntentHorizon, checkTaskBody, checkTaskMeta, parseTaskBody, readTaskMeta, reduceTaskEvents, renderTaskBody, taskActor, taskAddress,
  taskEnvelopeKind, taskIdempotencyKey, taskSubject, TASK_LIMITS, TASK_OPS, TASK_V1, type TaskActor, type TaskMeta, type TaskMetaInput, type TaskObservation,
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
  { op: "decompose", stage: "intent", task: "T1", seq: 8, children: 2, expires_at: "2026-12-13T20:00:00.000Z" },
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
  for (const field of ["actor", "agent", "by", "from", "harness", "provider", "host", "mutation_grant"]) {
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
  assert.match(checkTaskMeta({ v: TASK_V1, op: "claim", stage: "intent", task: "T1", seq: 1, expires_at: "2026-12-13T20:00:00.000Z", holder: { agent: "a@b" } }) ?? "", /holder/);
  assert.match(checkTaskMeta({ v: TASK_V1, op: "block", stage: "applied", task: "T1", seq: 1, blocked_by: ["T2", "T2"] }) ?? "", /blocked_by/);
  assert.match(checkTaskMeta({ v: TASK_V1, op: "handoff", stage: "applied", task: "T1", seq: 1, to: "*" }) ?? "", /task.to/);
  assert.match(checkTaskMeta({ v: TASK_V1, op: "decompose", stage: "intent", task: "T1", seq: 1, expires_at: "2026-12-13T20:00:00.000Z" }) ?? "", /how many children/);
  assert.match(checkTaskMeta(null) ?? "", /plain object/);
  assert.match(checkTaskMeta([]) ?? "", /plain object/);
  assert.throws(() => buildTaskMetadata({ op: "done", stage: "applied", task: "T1", seq: 1, commit: "zz" }), /task.commit/);
  assert.equal(readTaskMeta({ metadata: { cost: 1 } }), null);
  assert.equal(readTaskMeta({}), null);
  assert.deepEqual(readTaskMeta({ metadata: { task: { v: TASK_V1 } } }), { ok: false, reason: "bad task.op" });
});

test("AC2: every op has a failing case, and claims and intents carry their fences", () => {
  const I = { stage: "intent", expires_at: "2026-12-13T20:00:00.000Z" } as const;
  const rows: [Record<string, unknown>, RegExp][] = [
    [{ op: "claim", ...I, mode: "steal" }, /task.mode/],
    [{ op: "claim", stage: "applied", holder: { agent: "worker@mac-mini" } }, /an applied claim carries its epoch/],
    [{ op: "release", stage: "applied", epoch: 1, state: "active" }, /not allowed for op release/],
    [{ op: "progress", stage: "applied", epoch: 1, state: "done" }, /task.state/],
    [{ op: "progress", stage: "applied", epoch: 1, pct: 101 }, /task.pct/],
    [{ op: "block", stage: "applied", epoch: 1, needs: "god" }, /task.needs/],
    [{ op: "unblock", stage: "applied", epoch: 1, blocked_by: ["T2"] }, /not allowed for op unblock/],
    [{ op: "decompose", ...I, children: 0 }, /task.children/],
    [{ op: "handoff", stage: "applied", epoch: 1 }, /task.to/],
    [{ op: "review_request", stage: "applied", pr: 1, head: SHA }, /task.acs/],
    [{ op: "review_request", stage: "applied", pr: 1, head: SHA, acs: ["AC1"], reviewer: "*" }, /task.reviewer/],
    [{ op: "review_request", stage: "applied", pr: 1, head: "nope", acs: ["AC1"] }, /task.head/],
    [{ op: "verdict", stage: "applied", pr: 1, head: SHA, ac: "AC1", verdict: "met" }, /packet_sha256/],
    [{ op: "done", stage: "applied", pr: 0 }, /task.pr/],
    [{ op: "done", stage: "applied", commit: "XYZ" }, /task.commit/],
    [{ op: "progress", stage: "intent" }, /an intent carries expires_at/],
  ];
  assert.deepEqual([...new Set(rows.map(([r]) => r.op))].sort(), [...TASK_OPS].sort(), "one negative row per op at least");
  for (const [row, re] of rows) assert.match(checkTaskMeta({ v: TASK_V1, task: "T1", seq: 1, ...row }) ?? "", re, JSON.stringify(row));
});

test("N6: a decompose message's children count must match its body", () => {
  const t = buildTaskMetadata({ op: "decompose", stage: "intent", task: "T1", seq: 1, children: 2, expires_at: "2026-12-13T20:00:00.000Z" }).task;
  const two = parseTaskBody(renderTaskBody("", { children: [{ title: "a", acceptance: ["x"] }, { title: "b", acceptance: ["y"] }] }));
  const one = parseTaskBody(renderTaskBody("", { children: [{ title: "a", acceptance: ["x"] }] }));
  assert.ok(two?.ok && one?.ok);
  assert.equal(checkDecomposeChildren(t, two.content), null);
  assert.match(checkDecomposeChildren(t, one.content) ?? "", /children 2 but the body carries 1/);
  assert.match(checkDecomposeChildren(t, null) ?? "", /carries 0/);
  assert.equal(checkDecomposeChildren({ op: "progress" }, null), null);
});

test("N8 (AC3 purity): src/task-coord.ts imports nothing from Node built-ins", () => {
  const src = readFileSync(new URL("../src/task-coord.ts", import.meta.url), "utf8");
  const specifiers = [...src.matchAll(/^\s*(?:import|export)\b[^;]*?\bfrom\s+["']([^"']+)["']/gm)].map((m) => m[1]);
  assert.ok(specifiers.length >= 1);
  for (const sp of specifiers) assert.match(sp, /^\.\/[a-z-]+\.ts$/, sp);
  assert.doesNotMatch(src, /\brequire\s*\(|\bimport\s*\(|["']node:|\bBuffer\.|\bprocess\./);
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
  const md = buildTaskMetadata({ op: "claim", stage: "intent", task: "T42", seq: 1, mode: "acquire", expires_at: new Date(Date.now() + 600_000).toISOString() });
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
});

test("task body content: an opaque mutation grant rides sealed, form-checked only", () => {
  const grant = "eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJUMSJ9.c2lnX-_0";
  const back = parseTaskBody(renderTaskBody("Grant attached.", { note: "go", mutation_grant: grant }));
  assert.ok(back && back.ok);
  assert.deepEqual(back.content, { note: "go", mutation_grant: grant });
  const max = "a." + "b".repeat(TASK_LIMITS.maxGrantBytes - 4) + ".c";
  assert.equal(max.length, TASK_LIMITS.maxGrantBytes);
  assert.equal(checkTaskBody({ mutation_grant: max }), null);
  for (const bad of [" " + grant, grant + "\n", "a. b.c", "a.b", "a.b.c.d", "a..c", "a.b.c=", "YQ==.b.c", 42, null, ["a.b.c"], max + "c"])
    assert.match(checkTaskBody({ mutation_grant: bad }) ?? "", /mutation_grant/, JSON.stringify(bad));
  assert.throws(() => renderTaskBody("x", { mutation_grant: "a.b" }), /mutation_grant/);
  assert.match(checkTaskBody({ grant }) ?? "", /field "grant"/);
  assert.throws(() => renderTaskBody("x", { children: [{ title: "a", acceptance: [] }] }), /acceptance/);
  assert.throws(() => renderTaskBody("x", { secret: "y" } as never), /field/);
});

// ---- reducer ----------------------------------------------------------------------------------------------------------
const actor = (address: string, verified = true, host_key?: string): TaskActor => {
  const [agent, host] = address.split("@");
  return { address, agent, host, host_key: host_key ?? host + "-key", verification: "leased", on_behalf_of: null, verified, leased: verified };
};
const AUTH = actor("cleo-tasks@mac-mini", true, "pinned-authority-key");
let n = 0;
const obs = (who: TaskActor, input: TaskMetaInput, minute: number, reply_to?: string): TaskObservation =>
  ({ id: "ID" + String(++n).padStart(24, "0"), ts: new Date(Date.UTC(2026, 11, 13, 19, minute)).toISOString(), actor: who, task: buildTaskMetadata(input).task, ...(reply_to ? { reply_to } : {}) });
/** The authority is matched on its pinned host key, never on the address. */
const isAuthority = (a: TaskActor) => a.host_key === AUTH.host_key;
const NOW = Date.UTC(2026, 11, 13, 19, 30);
const EXP = "2026-12-13T21:00:00.000Z";
/** Deterministic permutations of a list: identity, reversed, and a few rotations/interleavings. */
const orders = <T>(xs: T[]): T[][] => [xs, [...xs].reverse(), ...[1, 2, 3].map((k) => [...xs.slice(k % xs.length), ...xs.slice(0, k % xs.length)]),
  [...xs.filter((_, i) => i % 2), ...xs.filter((_, i) => !(i % 2))]];

test("reduce: the authority's applied claim decides; a racing claim is refused and recorded", () => {
  const w1 = actor("worker-a@linux-box"), w2 = actor("worker-b@mac-mini");
  const i1 = obs(w1, { op: "claim", stage: "intent", task: "T1", seq: 1, expires_at: EXP }, 0);
  const i2 = obs(w2, { op: "claim", stage: "intent", task: "T1", seq: 1, expires_at: EXP }, 0);
  const events = [
    i1, i2,
    obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 1, holder: { agent: w1.address } }, 1, i1.id),
    obs(AUTH, { op: "claim", stage: "refused", task: "T1", seq: 2, code: "E_TASK_CLAIMED", holder: { agent: w1.address } }, 1, i2.id),
  ];
  for (const order of orders(events)) {
    const v = reduceTaskEvents("T1", order, { isAuthority, now: NOW });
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

test("reduce: an applied decompose advances the epoch for the next holder operation", () => {
  const worker = actor("worker-a@linux-box");
  const events = [
    obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 1, holder: { agent: worker.address } }, 0),
    obs(AUTH, { op: "decompose", stage: "applied", task: "T1", seq: 2, epoch: 2, child_ids: ["T5"] }, 1),
    obs(worker, { op: "progress", stage: "applied", task: "T1", seq: 2, epoch: 2, state: "testing", pct: 75 }, 2),
  ];
  const v = reduceTaskEvents("T1", events, { isAuthority });
  assert.equal(v.epoch, 2);
  assert.equal(v.holder?.agent, worker.address);
  assert.equal(v.pct, 75);
  assert.equal(v.state, "testing");
  assert.deepEqual(v.child_ids, ["T5"]);
  assert.deepEqual(v.conflicts, []);
  assert.deepEqual(v.ignored, []);
});

test("reduce: decompose survives reordered delivery and a later take-over or force", () => {
  const old = actor("worker-a@linux-box"), next = actor("worker-b@mac-mini");
  for (const mode of ["take-over", "force"] as const) {
    const events = [
      obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 1, holder: { agent: old.address } }, 0),
      obs(AUTH, { op: "decompose", stage: "applied", task: "T1", seq: 2, epoch: 2, child_ids: ["T5"] }, 1),
      obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 3, epoch: 3, holder: { agent: next.address }, mode }, 2),
      obs(old, { op: "progress", stage: "applied", task: "T1", seq: 1, epoch: 2, pct: 90 }, 3),
      obs(next, { op: "progress", stage: "applied", task: "T1", seq: 1, epoch: 3, pct: 20 }, 4),
    ];
    for (const order of orders(events)) {
      const v = reduceTaskEvents("T1", order, { isAuthority });
      assert.equal(v.epoch, 3);
      assert.equal(v.holder?.agent, next.address);
      assert.deepEqual(v.child_ids, ["T5"]);
      assert.equal(v.pct, 20);
      assert.deepEqual(v.conflicts, []);
      assert.deepEqual(v.ignored.map((i) => i.reason), ["not from the holder or the task authority"]);
    }
  }
});

test("reduce: only an authority decompose advances the epoch, and only by one", () => {
  const worker = actor("worker-a@linux-box");
  const events = [
    obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 4, holder: { agent: worker.address } }, 0),
    obs(worker, { op: "decompose", stage: "applied", task: "T1", seq: 1, epoch: 5, child_ids: ["T6"] }, 1),
    obs(AUTH, { op: "decompose", stage: "applied", task: "T1", seq: 2, epoch: 6, child_ids: ["T7"] }, 2),
    obs(worker, { op: "progress", stage: "applied", task: "T1", seq: 2, epoch: 4, pct: 50 }, 4),
  ];
  for (const order of orders(events)) {
    const v = reduceTaskEvents("T1", order, { isAuthority });
    assert.equal(v.epoch, 4);
    assert.equal(v.holder?.agent, worker.address);
    assert.deepEqual(v.child_ids, []);
    assert.equal(v.pct, 50);
    assert.equal(v.conflicts.length, 2);
    assert.deepEqual(v.ignored.map((i) => i.reason).sort(), ["decompose epoch ahead of the confirmed claim", "epoch ahead of the confirmed claim (parked)"]);
  }
});

test("claim mode force: accepted, needs an epoch when applied, and a stale-epoch force is fenced like take-over", () => {
  const live = actor("worker-a@linux-box"), forcer = actor("worker-b@mac-mini");
  assert.equal(checkTaskMeta({ v: TASK_V1, op: "claim", stage: "intent", task: "T1", seq: 1, mode: "force", expires_at: "2026-12-13T20:00:00.000Z" }), null);
  assert.equal(checkTaskMeta({ v: TASK_V1, op: "claim", stage: "applied", task: "T1", seq: 2, mode: "force", holder: { agent: forcer.address } }), "bad task: an applied claim carries its epoch");
  assert.equal(checkTaskMeta({ v: TASK_V1, op: "claim", stage: "intent", task: "T1", seq: 1, mode: "steal", expires_at: "2026-12-13T20:00:00.000Z" }), "bad task.mode");
  const claim = obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 3, holder: { agent: live.address }, lease_expires_at: "2026-12-13T21:00:00.000Z" }, 0);
  const forced = reduceTaskEvents("T1", [claim, obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 2, epoch: 4, holder: { agent: forcer.address }, mode: "force" }, 1)], { isAuthority });
  assert.equal(forced.holder?.agent, forcer.address);
  assert.equal(forced.epoch, 4);
  const stale = reduceTaskEvents("T1", [claim, obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 2, epoch: 2, holder: { agent: forcer.address }, mode: "force" }, 1)], { isAuthority });
  assert.equal(stale.holder?.agent, live.address);
  assert.equal(stale.epoch, 3);
  assert.deepEqual(stale.ignored.map((i) => i.reason), ["stale epoch 2 < 3"]);
});

test("claim modes acquire, renew and take-over build byte-identical metadata (unchanged by force)", () => {
  const holder = { agent: "worker@mac-mini", session: "ses_1" };
  const cases: [TaskMetaInput, string][] = [
    [{ op: "claim", stage: "intent", task: "T1", seq: 1, mode: "acquire", expires_at: "2026-12-13T20:00:00.000Z" },
      '{"task":{"v":"task/v1","op":"claim","stage":"intent","task":"T1","seq":1,"mode":"acquire","expires_at":"2026-12-13T20:00:00.000Z"}}'],
    [{ op: "claim", stage: "applied", task: "T1", seq: 2, epoch: 3, mode: "renew", holder, lease_expires_at: "2026-12-13T20:30:00.000Z" },
      '{"task":{"v":"task/v1","op":"claim","stage":"applied","task":"T1","seq":2,"epoch":3,"mode":"renew","holder":{"agent":"worker@mac-mini","session":"ses_1"},"lease_expires_at":"2026-12-13T20:30:00.000Z"}}'],
    [{ op: "claim", stage: "applied", task: "T1", seq: 3, epoch: 4, mode: "take-over", holder },
      '{"task":{"v":"task/v1","op":"claim","stage":"applied","task":"T1","seq":3,"epoch":4,"mode":"take-over","holder":{"agent":"worker@mac-mini","session":"ses_1"}}}'],
  ];
  for (const [input, bytes] of cases) {
    assert.equal(JSON.stringify(buildTaskMetadata(input)), bytes);
    const read = readTaskMeta(JSON.parse(bytes));
    assert.ok(read && read.ok);
    assert.equal(JSON.stringify({ task: read.task }), bytes);
  }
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
  assert.deepEqual(v.ignored.map((i) => i.reason).sort(), ["holder event without an epoch while the claim has one", "not from the holder or the task authority", "sender not verified"]);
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
    obs(w2, { op: "decompose", stage: "intent", task: "T1", seq: 3, children: 2, expires_at: "2026-12-13T21:00:00.000Z" }, 4),
    obs(w1, { op: "claim", stage: "applied", task: "T2", seq: 9, epoch: 1, holder: { agent: w1.address } }, 5),
  ], { isAuthority, now: Date.UTC(2026, 11, 13, 20) });
  assert.equal(v.holder, null, "no authority claim: nobody holds the task");
  assert.equal(v.epoch, null, "self-reports never set the epoch");
  assert.equal(v.reported?.agent, w1.address, "first unconfirmed report is kept as reported; the same-epoch rival is a conflict");
  assert.equal(v.conflicts.length, 2);
  assert.match(v.conflicts[0], /reused seq 1/);
  assert.match(v.conflicts[1], /epoch 1 claimed by both .* \(unconfirmed\)/);
  assert.deepEqual(v.pending.map((p) => p.op), ["decompose"], "the expired claim intent is dropped");
  // the authority's claim decides over an unconfirmed report at the same epoch, in any order
  const pair = [
    obs(w2, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 1, holder: { agent: w2.address } }, 0),
    obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 1, holder: { agent: w1.address } }, 1),
  ];
  for (const order of orders(pair)) {
    const fixed = reduceTaskEvents("T1", order, { isAuthority });
    assert.equal(fixed.holder?.agent, w1.address);
    assert.equal(fixed.holder?.confirmed, true);
    assert.equal(fixed.reported, null);
  }
});

test("B1: a non-authority claim with a huge epoch never sets the epoch, fences or grants holder rights", () => {
  const w1 = actor("worker-a@linux-box"), evil = actor("drive-by@elsewhere");
  const poison = obs(evil, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: Number.MAX_SAFE_INTEGER, holder: { agent: evil.address } }, 0);
  const evilProgress = obs(evil, { op: "progress", stage: "applied", task: "T1", seq: 2, epoch: Number.MAX_SAFE_INTEGER, pct: 99 }, 1);
  // alone: only a report; no holder, no epoch, its own holder-side events count for nothing
  const alone = reduceTaskEvents("T1", [poison, evilProgress], { isAuthority });
  assert.equal(alone.holder, null);
  assert.equal(alone.epoch, null);
  assert.equal(alone.reported?.epoch, Number.MAX_SAFE_INTEGER);
  assert.equal(alone.pct, null);
  // with the real authority at epoch 1: the authority claim, the holder's progress and the authority's done all count
  const events = [poison, evilProgress,
    obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 1, holder: { agent: w1.address } }, 2),
    obs(w1, { op: "progress", stage: "applied", task: "T1", seq: 1, epoch: 1, pct: 40 }, 3),
    obs(AUTH, { op: "done", stage: "applied", task: "T1", seq: 2, epoch: 1, pr: 7 }, 4),
  ];
  for (const order of orders(events)) {
    const v = reduceTaskEvents("T1", order, { isAuthority });
    assert.equal(v.epoch, 1);
    assert.equal(v.holder?.agent, w1.address);
    assert.equal(v.pct, 40);
    assert.equal(v.done?.confirmed, true);
    assert.equal(v.reported, null);
    assert.ok(v.ignored.some((i) => i.reason === "unconfirmed claim report while a confirmed holder exists"));
  }
  // an impostor at the authority's address but with another host key is not the authority
  const impostor = actor(AUTH.address, true, "other-key");
  const fake = reduceTaskEvents("T1", [obs(impostor, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 5, holder: { agent: w1.address } }, 0)], { isAuthority });
  assert.equal(fake.holder, null);
  assert.equal(fake.epoch, null);
});

test("B2: the holder's own release is a note; only the authority's release clears the holder", () => {
  const w1 = actor("worker-a@linux-box");
  const claim = obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 2, holder: { agent: w1.address } }, 0);
  const own = obs(w1, { op: "release", stage: "applied", task: "T1", seq: 1, epoch: 2 }, 1);
  for (const order of orders([claim, own])) {
    const v = reduceTaskEvents("T1", order, { isAuthority });
    assert.equal(v.holder?.agent, w1.address);
    assert.equal(v.holder?.confirmed, true);
    assert.deepEqual(v.release_reported, { by: w1.address, epoch: 2, at: own.ts });
  }
  const released = reduceTaskEvents("T1", [claim, own, obs(AUTH, { op: "release", stage: "applied", task: "T1", seq: 2, epoch: 2 }, 2)], { isAuthority });
  assert.equal(released.holder, null);
  assert.equal(released.epoch, 2);
});

test("B3: an invalid or unverified copy with the same envelope id never hides the genuine message", () => {
  const w1 = actor("worker-a@linux-box");
  const claim = obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 1, holder: { agent: w1.address } }, 5);
  const forged: TaskObservation = { ...claim, ts: new Date(Date.UTC(2026, 11, 13, 19, 0)).toISOString(), actor: actor(AUTH.address, false, AUTH.host_key!),
    task: { ...claim.task, holder: { agent: "drive-by@elsewhere" } } };
  const broken: TaskObservation = { ...claim, ts: new Date(Date.UTC(2026, 11, 13, 19, 1)).toISOString(), task: { ...claim.task, seq: -1 } };
  for (const order of orders([forged, broken, claim])) {
    const v = reduceTaskEvents("T1", order, { isAuthority });
    assert.equal(v.holder?.agent, w1.address);
    assert.deepEqual(v.ignored.map((i) => i.reason).sort(), ["invalid task metadata", "sender not verified"]);
  }
});

test("N1: authority claims apply first and senders fold in seq order, so clock skew does not drop or reorder events", () => {
  const w1 = actor("worker-a@linux-box");
  const events = [
    // the holder's clock runs 10 minutes behind: its events carry ts before the claim
    obs(w1, { op: "progress", stage: "applied", task: "T1", seq: 1, epoch: 1, state: "active", pct: 10 }, 0),
    obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 1, holder: { agent: w1.address } }, 10),
    // seq 3 sent with an earlier ts than seq 2: seq order wins, the newer report stays
    obs(w1, { op: "progress", stage: "applied", task: "T1", seq: 3, epoch: 1, pct: 80 }, 2),
    obs(w1, { op: "progress", stage: "applied", task: "T1", seq: 2, epoch: 1, pct: 50 }, 4),
  ];
  for (const order of orders(events)) {
    const v = reduceTaskEvents("T1", order, { isAuthority });
    assert.equal(v.holder?.agent, w1.address);
    assert.equal(v.state, "active");
    assert.equal(v.pct, 80);
    assert.deepEqual(v.ignored, []);
  }
  const bad: TaskObservation = { ...events[0], id: "BADTS", ts: "not a time" };
  const v = reduceTaskEvents("T1", [...events, bad], { isAuthority });
  assert.deepEqual(v.ignored, [{ id: "BADTS", reason: "invalid envelope ts" }]);
});

test("N2: intents need expires_at within 24h; holder events after the lease lapsed are ignored unless the authority renewed", () => {
  const w1 = actor("worker-a@linux-box");
  assert.equal(checkIntentHorizon({ stage: "intent", expires_at: "2026-12-14T19:00:00.000Z" }, "2026-12-13T19:00:00.000Z"), null);
  assert.match(checkIntentHorizon({ stage: "intent", expires_at: "2026-12-14T19:00:00.001Z" }, "2026-12-13T19:00:00.000Z") ?? "", /more than 24h/);
  const far = obs(w1, { op: "claim", stage: "intent", task: "T1", seq: 1, expires_at: "2026-12-15T00:00:00.000Z" }, 0);
  const v0 = reduceTaskEvents("T1", [far], { isAuthority, now: NOW });
  assert.deepEqual(v0.pending, []);
  assert.deepEqual(v0.ignored.map((i) => i.reason), ["intent expires_at more than 24h after its ts"]);
  const claim = obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 1, holder: { agent: w1.address }, lease_expires_at: "2026-12-13T19:05:00.000Z" }, 0);
  const late = obs(w1, { op: "progress", stage: "applied", task: "T1", seq: 1, epoch: 1, pct: 70 }, 10);
  const lapsed = reduceTaskEvents("T1", [claim, late], { isAuthority, now: NOW });
  assert.equal(lapsed.pct, null);
  assert.deepEqual(lapsed.ignored.map((i) => i.reason), ["holder event after the lease lapsed"]);
  assert.equal(lapsed.holder?.lease_lapsed, true);
  const renew = obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 2, epoch: 1, mode: "renew", holder: { agent: w1.address }, lease_expires_at: "2026-12-13T20:00:00.000Z" }, 4);
  const renewed = reduceTaskEvents("T1", [claim, late, renew], { isAuthority, now: NOW });
  assert.equal(renewed.pct, 70);
  assert.equal(renewed.holder?.lease_lapsed, false);
});

test("N3 and N5: an epoch ahead of the claim is parked as a conflict; answers match their intent", () => {
  const w1 = actor("worker-a@linux-box"), w2 = actor("worker-b@mac-mini");
  const ahead = reduceTaskEvents("T1", [
    obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 1, holder: { agent: w1.address } }, 0),
    obs(w1, { op: "progress", stage: "applied", task: "T1", seq: 1, epoch: 5, pct: 30 }, 1),
  ], { isAuthority });
  assert.equal(ahead.pct, null);
  assert.deepEqual(ahead.ignored.map((i) => i.reason), ["epoch ahead of the confirmed claim (parked)"]);
  assert.match(ahead.conflicts[0], /epoch 5 ahead of the confirmed claim epoch 1/);
  const i1 = obs(w1, { op: "claim", stage: "intent", task: "T1", seq: 1, expires_at: EXP }, 0);
  const i2 = obs(w2, { op: "claim", stage: "intent", task: "T1", seq: 1, expires_at: EXP }, 0);
  const granted = obs(AUTH, { op: "claim", stage: "applied", task: "T1", seq: 1, epoch: 1, holder: { agent: w1.address } }, 1);
  const open = reduceTaskEvents("T1", [i1, i2, granted], { isAuthority, now: NOW });
  assert.deepEqual(open.pending.map((p) => p.by), [w2.address], "a claim granted to w1 does not answer w2's intent");
  const refused = obs(AUTH, { op: "claim", stage: "refused", task: "T1", seq: 2, code: "E_TASK_CLAIMED", holder: { agent: w1.address } }, 2, i2.id);
  assert.deepEqual(reduceTaskEvents("T1", [i1, i2, granted, refused], { isAuthority, now: NOW }).pending, []);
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
    for (const name of ["buildTaskMetadata", "checkTaskMeta", "readTaskMeta", "reduceTaskEvents", "taskActor", "taskEnvelopeKind", "taskIdempotencyKey", "renderTaskBody", "parseTaskBody", "checkDecomposeChildren", "checkIntentHorizon"])
      assert.equal(typeof m[name], "function", name);
    assert.equal(m.TASK_V1, "task/v1");
  }
});
