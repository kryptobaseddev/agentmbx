// T407: GET /v1/status?cli=&session= — the one core endpoint both in-harness renderers
// (the Claude mod #143 and the OpenCode sidebar T399) read. Contract:
//   cli+session  → session-scoped mbx.status snapshot (v1 shape; v2 arrives with T404)
//   unknown sid  → explicit `unbound` snapshot, never an error, never another identity (T308 AC2)
//   no params    → today's public runtime response, unchanged (peer back-compat)
//   challenge=N  → signed host status, unchanged (T151)
// Session-scoped reads are loopback-only; the guard helper is unit-tested below.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { isLoopbackRemote, signedStatus, startServer } from "../src/http.ts";
import { MbxNode } from "../src/node.ts";

const newNode = () => new MbxNode(join(mkdtempSync(join(tmpdir(), "mbx-t407-")), "store"));
/** Bind a session row the way the T310 resolver expects (store.ts keeps its own insert helpers private). */
const bindSession = (n: MbxNode, cli: string, sid: string, agent: string) =>
  n.store.db.prepare("INSERT INTO sessions (agent, cli, session_id, updated_at) VALUES (?, ?, ?, ?)")
    .run(agent, cli, sid, new Date().toISOString());

test("isLoopbackRemote covers v4, v6 and v4-mapped loopback, rejects everything else", () => {
  assert.equal(isLoopbackRemote("127.0.0.1"), true);
  assert.equal(isLoopbackRemote("::1"), true);
  assert.equal(isLoopbackRemote("::ffff:127.0.0.1"), true);
  assert.equal(isLoopbackRemote("192.168.1.5"), false);
  assert.equal(isLoopbackRemote("::ffff:192.168.1.5"), false);
  assert.equal(isLoopbackRemote("fe80::1"), false);
  assert.equal(isLoopbackRemote(""), false);
});

test("/v1/status without params keeps the public runtime response", async () => {
  const n = newNode();
  const s = await startServer(n, 0, "127.0.0.1");
  try {
    const { port } = s.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/v1/status`);
    assert.equal(res.status, 200);
    const j = await res.json() as Record<string, unknown>;
    assert.equal(j.service, "agentmbx");
    assert.equal(j.v, 1);
    assert.ok(typeof j.host_pubkey === "string" && j.host_pubkey.length > 0);
    assert.ok(!("identity" in j), "runtime response must not carry identity-scoped data");
  } finally { s.close(); n.store.db.close?.(); }
});

test("/v1/status?cli=&session= returns the session-scoped snapshot for a bound session", async () => {
  const n = newNode();
  bindSession(n, "opencode", "ses_t407bound", "probe-staff");
  const s = await startServer(n, 0, "127.0.0.1");
  try {
    const { port } = s.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/v1/status?cli=opencode&session=ses_t407bound`);
    assert.equal(res.status, 200);
    const j = await res.json() as { schema: string; identity: { name: string | null; state: string }; resolved_by: string; unread: number };
    assert.equal(j.schema, "mbx.status/v1");
    assert.equal(j.identity.name, "probe-staff");
    assert.equal(j.identity.state, "bound");
    assert.equal(j.resolved_by, "session_id");
    assert.equal(j.unread, 0);
  } finally { s.close(); n.store.db.close?.(); }
});

test("/v1/status?cli=&session=<unknown> is an explicit unbound snapshot, not an error, with no other identity leaked", async () => {
  const n = newNode();
  bindSession(n, "opencode", "ses_t407other", "someone-else");
  const s = await startServer(n, 0, "127.0.0.1");
  try {
    const { port } = s.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/v1/status?cli=opencode&session=ses_t407unknown`);
    assert.equal(res.status, 200);
    const j = await res.json() as { schema: string; identity: { name: string | null; state: string }; unread: number };
    assert.equal(j.schema, "mbx.status/v1");
    assert.equal(j.identity.name, null);
    assert.equal(j.identity.state, "unbound");
    assert.equal(j.unread, 0, "unbound must not surface anyone's unread counts (T308 AC2)");
  } finally { s.close(); n.store.db.close?.(); }
});

test("/v1/status?challenge= still answers the signed host status (T151, unchanged)", async () => {
  const n = newNode();
  const s = await startServer(n, 0, "127.0.0.1");
  try {
    const { port } = s.address() as AddressInfo;
    const challenge = "a".repeat(64);
    const res = await fetch(`http://127.0.0.1:${port}/v1/status?challenge=${challenge}`);
    assert.equal(res.status, 200);
    const j = await res.json() as { v: number; service: string; challenge: string; sig: string };
    assert.equal(j.service, "agentmbx");
    assert.equal(j.challenge, challenge);
    assert.ok(typeof j.sig === "string" && j.sig.length > 0);
  } finally { s.close(); n.store.db.close?.(); }
});

test("/v1/status?cli=&session=&schema=mbx.status/v2 returns the unified v2 model (T404)", async () => {
  const n = newNode();
  bindSession(n, "claude", "ses_v2bound", "probe-staff");
  n.send({ from: "boss", to: ["probe-staff"], subject: "one", body: "b" });
  n.send({ from: "boss", to: ["probe-staff"], subject: "two", body: "b", needs_reply: true });
  n.send({ from: "boss", to: ["someone-else"], subject: "not yours", body: "b" });
  const s = await startServer(n, 0, "127.0.0.1");
  try {
    const { port } = s.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/v1/status?cli=claude&session=ses_v2bound&schema=${encodeURIComponent("mbx.status/v2")}`);
    assert.equal(res.status, 200);
    const j = await res.json() as Record<string, any>;
    assert.equal(j.schema, "mbx.status/v2");
    assert.deepEqual(j.identity, { name: "probe-staff", role: null, state: "bound" });
    assert.equal(j.inbox.unread, 2, "only the resolved identity's mail is counted (T308 AC2)");
    assert.equal(j.inbox.needs_reply, 1);
    assert.deepEqual(j.registration, { registered: false, lease: null }, "no lease claim in this fixture");
    assert.equal(j.harness.cli, "claude");
    assert.equal(j.harness.session_id, "ses_v2bound");
    assert.equal(j.harness.wake_path, "channel", "claude's wiring is the inbox channel (no channel row needed for the map)");
    assert.equal(j.resolved_by, "session_id");
    assert.deepEqual(j.devices, []);
    assert.deepEqual(j.cloud.relay, { url: null, state: "unset", last_ack: null });
    assert.equal(j.project, null, "the raw binding inserted no cwd");
    assert.ok(typeof j.mbx_version === "string");
  } finally { s.close(); n.store.db.close?.(); }
});

test("/v1/status v2 for an unknown session is an explicit unbound result", async () => {
  const n = newNode();
  bindSession(n, "claude", "ses_v2other", "someone-else");
  const s = await startServer(n, 0, "127.0.0.1");
  try {
    const { port } = s.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/v1/status?cli=claude&session=ses_v2unknown&schema=${encodeURIComponent("mbx.status/v2")}`);
    assert.equal(res.status, 200);
    const j = await res.json() as Record<string, any>;
    assert.equal(j.schema, "mbx.status/v2");
    assert.deepEqual(j.identity, { name: null, role: null, state: "unbound" });
    assert.deepEqual(j.registration, { registered: false, lease: null });
    assert.equal(j.inbox.unread, 0, "unbound never surfaces anyone's counts (T308 AC2)");
    assert.equal(j.harness.wake_path, "none");
    assert.equal(j.project, null);
  } finally { s.close(); n.store.db.close?.(); }
});

test("/v1/status without schema keeps answering v1 (the mod migrates by adding one parameter)", async () => {
  const n = newNode();
  bindSession(n, "opencode", "ses_default", "probe-staff");
  const s = await startServer(n, 0, "127.0.0.1");
  try {
    const { port } = s.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/v1/status?cli=opencode&session=ses_default`);
    assert.equal(res.status, 200);
    const j = await res.json() as Record<string, any>;
    assert.equal(j.schema, "mbx.status/v1");
    assert.equal(j.identity.name, "probe-staff");
  } finally { s.close(); n.store.db.close?.(); }
});

test("/v1/status POST is still 405", async () => {
  const n = newNode();
  const s = await startServer(n, 0, "127.0.0.1");
  try {
    const { port } = s.address() as AddressInfo;
    const res = await fetch(`http://127.0.0.1:${port}/v1/status`, { method: "POST" });
    assert.equal(res.status, 405);
  } finally { s.close(); n.store.db.close?.(); }
});

test("T410: opt-in inbox summaries are bounded, session-scoped, body-free and read-only", async () => {
  const n = newNode();
  bindSession(n, "opencode", "ses_sidebar", "mine");
  bindSession(n, "opencode", "ses_other", "other");
  for (let i = 0; i < 5; i++) n.send({ from: "peer", to: ["mine"], subject: `own-${i}`, body: "NEVER EXPOSE BODY", needs_reply: i === 4 });
  n.send({ from: "peer", to: ["other"], subject: "NOT YOUR SUBJECT", body: "OTHER PRIVATE" });
  const s = await startServer(n, 0, "127.0.0.1");
  try {
    const { port } = s.address() as AddressInfo;
    const url = (sid: string) => `http://127.0.0.1:${port}/v1/status?cli=opencode&session=${sid}&schema=mbx.status%2Fv2`;
    const normal = await (await fetch(url("ses_sidebar"))).json() as { inbox: Record<string, unknown> };
    assert.equal(normal.inbox.recent, undefined, "existing v2 clients keep the same shape");
    const response = await fetch(url("ses_sidebar") + "&include=inbox");
    const detailed = await response.json() as { inbox: { unread: number; recent: { subject: string; sender: string; kind: string; ts: string; needs_reply: boolean }[] } };
    assert.equal(response.headers.get("cache-control"), "no-store");
    assert.equal(detailed.inbox.recent.length, 3);
    assert.ok(detailed.inbox.recent.every(m => m.subject.startsWith("own-") && m.sender.startsWith("peer@") && m.kind && m.ts));
    assert.ok(detailed.inbox.recent.some(m => m.needs_reply));
    assert.doesNotMatch(JSON.stringify(detailed), /NEVER EXPOSE BODY|NOT YOUR SUBJECT|OTHER PRIVATE/);
    assert.equal(detailed.inbox.unread, 5, "rendering never marks mail read or acknowledged");
    const unknown = await (await fetch(url("ses_missing") + "&include=inbox")).json() as { inbox: { unread: number; recent: unknown[] } };
    assert.equal(unknown.inbox.unread, 0);
    assert.deepEqual(unknown.inbox.recent, []);
  } finally { s.close(); n.close(); }
});

test("T1045 AC1: /v1/status for the id a resumed Claude reports reads bound through its hinted pid, births read off the loop", async (t) => {
  const { procReadSeams } = await import("../src/proc.ts");
  const { IdentityLeases } = await import("../src/identity-leases.ts");
  const { recordSessionHint } = await import("../src/registry.ts");
  const n = newNode();
  new IdentityLeases(n.store, { inspect: () => ({ alive: true, start: "fixture" }) })
    .claim("agentmbx-lead", { pid: process.pid, start: "fixture", keyFp: "aaaa-bbbb-cccc-1045", cli: "claude", sessionId: "68c3e237-old" });
  n.store.db.prepare("INSERT INTO sessions (agent,cli,session_id,pid,updated_at) VALUES ('agentmbx-lead','claude','68c3e237-old',72410,?)").run(new Date().toISOString());
  recordSessionHint(n.store, "claude", 72410, "ps-utc:Fri Dec 25 16:23:03 2026", "2406427c-new");
  // Injected birth evidence: only the async reader answers; a synchronous read would fail the test.
  const prior = { ...procReadSeams }, asked: number[][] = [];
  let birth: string | null = "ps-utc:Fri Dec 25 16:23:03 2026";
  procReadSeams.readAsync = async (pids) => { asked.push(pids); return new Map(pids.map((p) => [p, p === 72410 && birth ? { ppid: 1, start: birth } : "gone" as const])); };
  procReadSeams.readSync = () => { throw new Error("synchronous process read on the daemon loop"); };
  const s = await startServer(n, 0, "127.0.0.1");
  t.after(() => { Object.assign(procReadSeams, prior); s.close(); n.store.db.close?.(); });
  const { port } = s.address() as AddressInfo;
  const get = async () => await (await fetch(`http://127.0.0.1:${port}/v1/status?cli=claude&session=2406427c-new&schema=${encodeURIComponent("mbx.status/v2")}`)).json() as Record<string, any>;
  const bound = await get();
  assert.equal(bound.identity.state, "bound");
  assert.equal(bound.identity.name, "agentmbx-lead");
  assert.equal(bound.resolved_by, "pid");
  assert.deepEqual(asked, [[72410]]);
  birth = "ps-utc:Fri Dec 25 18:00:00 2026"; // the pid was reborn: another process
  assert.equal((await get()).identity.state, "unbound");
});

test("T1066: the v2 snapshot carries the session's mailbox, harness and CLEO ids, unread and threads_by_task of its own copies only", async (t) => {
  const { cleoSessionKey } = await import("../src/status-identity.ts");
  const { THREADS_BY_TASK_MAX } = await import("../src/hud.ts");
  const n = newNode();
  bindSession(n, "opencode", "ses_t1066", "probe-staff");
  const send = (to: string, subject: string, body: string, thread?: string) =>
    n.send({ from: "boss", to: [to], subject, body, kind: "message", ...(thread ? { thread, reply_to: thread } : {}) } as unknown as Parameters<MbxNode["send"]>[0]).envelope;
  const a = send("probe-staff", "first", "about T101 and T102");
  send("probe-staff", "re", "more on T101", a.id);
  send("probe-staff", "other thread", "T101 again");
  const acked = send("probe-staff", "done", "T103 handled");
  n.ack(acked.id, "probe-staff");
  for (let i = 0; i < 3; i++) send("someone-else", "theirs", "T101 T104"); // another mailbox's copies never count here
  for (let i = 0; i < THREADS_BY_TASK_MAX + 2; i++) send("probe-staff", `bulk ${i}`, `T${500 + i}`);
  n.store.set(cleoSessionKey("opencode", "ses_t1066"), JSON.stringify({ cleo_session_id: "ses_cleo_9", at: Date.now() }));
  const s = await startServer(n, 0, "127.0.0.1");
  t.after(() => { s.close(); n.close(); });
  const { port } = s.address() as AddressInfo;
  const get = async (sid: string) => await (await fetch(`http://127.0.0.1:${port}/v1/status?cli=opencode&session=${sid}&schema=${encodeURIComponent("mbx.status/v2")}`)).json() as Record<string, any>;
  const changesBefore = (n.store.db.prepare("SELECT total_changes() c").get() as { c: number }).c;
  const j = await get("ses_t1066");
  assert.deepEqual([j.mailbox, j.harness_session_id, j.cleo_session_id, j.unread], ["probe-staff", "ses_t1066", "ses_cleo_9", 3 + THREADS_BY_TASK_MAX + 2]);
  assert.equal(j.unread, j.inbox.unread);
  assert.equal(j.threads_by_task.length, THREADS_BY_TASK_MAX, "bounded");
  assert.deepEqual(j.threads_by_task[0], { task: "T101", unread: 3, threads: 2, last_activity: j.threads_by_task[0].last_activity });
  const rest = j.threads_by_task.slice(1) as { unread: number; last_activity: string }[];
  assert.ok(rest.every((x, i) => x.unread === 1 && (i === 0 || rest[i - 1].last_activity >= x.last_activity)), "then most recent first");
  assert.ok(!j.threads_by_task.some((x: { task: string }) => x.task === "T103" || x.task === "T104"), "acked mail and another mailbox's copies are not counted");
  assert.equal((n.store.db.prepare("SELECT total_changes() c").get() as { c: number }).c, changesBefore, "read-only");
  const unbound = await get("ses_nobody");
  assert.deepEqual([unbound.mailbox, unbound.harness_session_id, unbound.cleo_session_id, unbound.unread, unbound.threads_by_task], [null, "ses_nobody", null, 0, []]);
});
