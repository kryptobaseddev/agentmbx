// T827: Cleo Nexus host presence. A fake Nexus checks every request the way cleo-nexus does (apps/api/src/http/host-auth.ts:
// headers, 300 s window, single-use nonce, Ed25519 over the canonical message) and validates the body against a copy of
// HostPresenceBody (apps/api/src/mbx/host-presence.ts, cleo-nexus origin/main 2026-12-17).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createPublicKey, verify } from "node:crypto";
import { createServer, type Server } from "node:http";
import { mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import { keyPairFromPrivate } from "../src/crypto.ts";
import { MbxNode } from "../src/node.ts";
import { version } from "../src/version.ts";
import {
  DEBOUNCE_MS, HEARTBEAT_MS, RECENT_RELEASE_MS, NEXUS_LINK_FILE, PROJECT_IDS_FIELD, hostRequestMessage, nexusPresenceCheck, postPresence, presenceAgents,
  presenceTick, newPresenceTimer, enrolProof, readNexusLink, readPresenceState, removeNexusLink, signHostRequest, writeNexusLink,
} from "../src/nexus-presence.ts";

// ---- the cleo-nexus contract, copied ----
const HARNESS_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/;
const agentShape = {
  name: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,63}$/),
  harness: z.string().regex(HARNESS_RE).optional(),
  status: z.enum(["online", "busy", "idle", "away"]),
  note: z.string().max(140).regex(/^[^\p{Cc}]*$/u).optional(),
  ttl_seconds: z.number().int().min(30).max(3600).default(300),
};
const bodyOf = (agent: z.ZodType<{ name: string }>) => z.object({
  agents: z.array(agent).max(50).refine((a) => new Set(a.map((x) => x.name)).size === a.length, "duplicate agent names"),
  agentmbx: z.object({ version: z.string().nullable(), daemon: z.enum(["running", "stopped"]) }).strict().optional(), // T172
}).strict();
/** What is deployed today: unknown keys are 400. */
const HostPresenceBody = bodyOf(z.object(agentShape).strict());
/** What cleo-nexus will accept once it adds the field. */
const WithProjectIds = bodyOf(z.object({ ...agentShape, [PROJECT_IDS_FIELD]: z.array(z.string()).max(32).optional() }).strict());

const ENROLMENT = "0190f5c2-7b1e-7a00-8000-000000000001";

interface Seen { target: string; body: { agents: Record<string, unknown>[]; agentmbx?: unknown }; headers: Record<string, string | string[] | undefined> }
async function fakeNexus(t: { after: (fn: () => unknown) => void }, o: { hostPub: () => string; acceptsProjectIds: boolean; refusesHostStatus?: boolean; status?: () => number | undefined }) {
  const seen: Seen[] = [], nonces = new Set<string>();
  const server: Server = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => { raw += c; });
    req.on("end", () => {
      const reply = (status: number, body: unknown) => { res.writeHead(status, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
      const forced = o.status?.();
      if (forced) return reply(forced, { error: { code: "E_UNAUTHENTICATED", details: { reason: "host-revoked" } } });
      const h = (k: string) => String(req.headers[k] ?? "");
      const ts = h("x-nexus-host-timestamp"), nonce = h("x-nexus-host-nonce");
      if (req.method !== "POST" || !req.url || req.url.split("?")[0] !== "/v1/host/presence") return reply(404, {});
      if (h("x-nexus-host-enrolment") !== ENROLMENT || !/^\d{1,12}$/.test(ts) || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce)) return reply(401, { error: { details: { reason: "host-signature-malformed" } } });
      if (Math.abs(Date.now() / 1000 - Number(ts)) > 300) return reply(401, { error: { details: { reason: "host-signature-expired" } } });
      const message = Buffer.from(["nexus-host-request/v1", "POST", req.url, ts, nonce].join("\n"), "utf8");
      const key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: o.hostPub() }, format: "jwk" });
      if (!verify(null, message, key, Buffer.from(h("x-nexus-host-signature"), "base64url"))) return reply(401, { error: { details: { reason: "host-signature-invalid" } } });
      if (nonces.has(nonce)) return reply(401, { error: { details: { reason: "host-signature-replayed" } } });
      nonces.add(nonce);
      const body = JSON.parse(raw) as Seen["body"];
      seen.push({ target: req.url, body, headers: req.headers });
      if (o.refusesHostStatus && body.agentmbx) return reply(400, { error: { code: "E_VALIDATION", details: { issues: [{ path: "", message: 'Unrecognized key: "agentmbx"' }] } } });
      const parsed = (o.acceptsProjectIds ? WithProjectIds : HostPresenceBody).safeParse(body);
      if (!parsed.success) return reply(400, { error: { code: "E_VALIDATION", details: { issues: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })) } } });
      reply(200, { success: true, data: { host_name: "alpha", mailboxes: body.agents.map((a) => `${a.name}@alpha`), accepted: body.agents.length } });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(() => new Promise((r) => server.close(r)));
  return { url: `http://127.0.0.1:${(server.address() as { port: number }).port}`, seen };
}

function home(t: { after: (fn: () => unknown) => void }) {
  const dir = mkdtempSync(join(tmpdir(), "mbx-nexus-")), node = new MbxNode(dir, { host: "alpha" });
  t.after(() => { node.close(); rmSync(dir, { recursive: true, force: true }); });
  return node;
}
const hostPubOf = (node: MbxNode) => () => Buffer.from(node.key.publicKey, "base64").toString("base64url");

function addMailbox(node: MbxNode, name: string, o: { cli?: string; live?: boolean; released?: boolean; releasedAgoMs?: number; project?: string; description?: string } = {}) {
  const db = node.store.db, now = Date.now();
  db.prepare("INSERT INTO identities (name, role, description, registered_at, registered_by) VALUES (?, 'dev', ?, ?, NULL)").run(name, o.description ?? null, new Date().toISOString());
  if (o.cli) {
    db.prepare("INSERT INTO identity_leases (name, token, holder_pid, holder_start, key_fp, cli, session_id, claimed_at, heartbeat_at, idle_ttl, released_at, release_reason) VALUES (?, 't', 1, 's', 'fp', ?, 'sess', ?, ?, 60000, ?, NULL)")
      .run(name, o.cli, now - (o.releasedAgoMs ?? 0), o.live === false ? now - 600_000 : now - (o.releasedAgoMs ?? 0), o.released ? now - (o.releasedAgoMs ?? 0) : null);
  }
  if (o.project) db.prepare("INSERT INTO identity_projects (name, project, project_key, first_seen, last_seen) VALUES (?, ?, ?, ?, ?)").run(name, "/work/" + o.project, o.project, new Date().toISOString(), new Date().toISOString());
}

test("canonical message and signature follow docs/ops/host-enrolments.md (fixed vector)", () => {
  assert.equal(hostRequestMessage({ method: "post", target: "/v1/host/presence", timestamp: "1800000000", nonce: "AAAAAAAAAAAAAAAAAAAAAAAA" }),
    "nexus-host-request/v1\nPOST\n/v1/host/presence\n1800000000\nAAAAAAAAAAAAAAAAAAAAAAAA");
  const key = keyPairFromPrivate(Buffer.alloc(32, 7).toString("base64"));
  const h = signHostRequest(key, { enrolmentId: ENROLMENT, method: "POST", target: "/v1/host/presence", nowMs: 1_800_000_000_999, nonce: "AAAAAAAAAAAAAAAAAAAAAAAA" });
  assert.deepEqual(h, {
    "x-nexus-host-enrolment": ENROLMENT, "x-nexus-host-timestamp": "1800000000", "x-nexus-host-nonce": "AAAAAAAAAAAAAAAAAAAAAAAA",
    "x-nexus-host-signature": "MPyA0USsJQjT9kyk4OmjpySoLfwwGG8ef-9z8RgRxLNdEVE11v4Oj-vjmlBZIVrVu5ik7d-Fq2uxppsEd9FABg",
  });
  // verified the way cleo-nexus verifyHostSignature does: a raw 32-byte public key as a base64url JWK x
  const pub = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: "6kpsY-KcUgq-9VB7Ey7F-ZVHdq6-vnuSQh7qaRRG0iw" }, format: "jwk" });
  assert.ok(verify(null, Buffer.from(hostRequestMessage({ method: "POST", target: "/v1/host/presence", timestamp: "1800000000", nonce: "AAAAAAAAAAAAAAAAAAAAAAAA" })), pub, Buffer.from(h["x-nexus-host-signature"]!, "base64url")));
  const fresh = signHostRequest(key, { enrolmentId: ENROLMENT, method: "POST", target: "/v1/host/presence", nowMs: Date.now() });
  assert.match(fresh["x-nexus-host-nonce"]!, /^[A-Za-z0-9_-]{16,128}$/);
});

test("T1087: legacy and scoped presence interoperate; a proxy cannot add or strip task scope", async (t) => {
  const node = home(t), nexus = await fakeNexus(t, { hostPub: hostPubOf(node), acceptsProjectIds: true });
  const legacy = "/v1/host/presence", scoped = legacy + "?task_scope=1";
  const post = async (signed: string, sent: string) => {
    const headers = signHostRequest(node.key, { enrolmentId: ENROLMENT, method: "POST", target: signed, nowMs: Date.now() });
    const res = await fetch(nexus.url + sent, { method: "POST", headers, body: JSON.stringify({ agents: [] }) });
    await res.text();
    return res.status;
  };
  assert.equal(await post(legacy, legacy), 200);
  assert.equal(await post(legacy, scoped), 401);
  assert.equal(await post(scoped, legacy), 401);
  writeNexusLink(node.home, ENROLMENT, nexus.url);
  assert.equal(await presenceTick(node, newPresenceTimer()), "posted");
  assert.deepEqual(nexus.seen.map(s => s.target), [legacy, scoped]);
});

test("link file: private, validated, removable; core export", async (t) => {
  const node = home(t);
  assert.equal(readNexusLink(node.home), null);
  assert.throws(() => writeNexusLink(node.home, "not-a-uuid", "https://api.cleocode.dev"), /enrolment/);
  assert.throws(() => writeNexusLink(node.home, ENROLMENT, "http://api.cleocode.dev"), /https/);
  assert.throws(() => writeNexusLink(node.home, ENROLMENT, "https://api.cleocode.dev/v1"), /origin only/);
  assert.equal(writeNexusLink(node.home, ENROLMENT, "https://api.staging.cleocode.dev").api_url, "https://api.staging.cleocode.dev");
  writeNexusLink(node.home, ENROLMENT, "https://api.cleocode.dev/");
  assert.equal(statSync(join(node.home, NEXUS_LINK_FILE)).mode & 0o777, 0o600);
  assert.deepEqual({ ...readNexusLink(node.home)!, linked_at: "" }, { enrolment_id: ENROLMENT, api_url: "https://api.cleocode.dev", linked_at: "" });
  const core = await import("../src/core.ts");
  const st = core.nexusStatus(node);
  assert.equal(st.linked, true);
  assert.equal(st.host_name, "alpha");
  assert.equal(Buffer.from(st.ed25519_pub, "base64url").length, 32);
  assert.equal(Buffer.from(st.x25519_pub, "base64url").toString("base64"), node.encKey.publicKey);
  assert.equal(removeNexusLink(node), true);
  assert.equal(core.nexusStatus(node).linked, false);
});

test("T857 Nexus CLI reports only the current link across processes, relink and unlink", async (t) => {
  const node = home(t), timer = newPresenceTimer();
  const first = await fakeNexus(t, { hostPub: hostPubOf(node), acceptsProjectIds: true });
  const second = await fakeNexus(t, { hostPub: hostPubOf(node), acceptsProjectIds: true });
  addMailbox(node, "reviewer", { cli: "codex", project: "019a1b2c3d4e" });
  const nexusCli = (...args: string[]) => {
    const r = spawnSync(process.execPath, ["bin/agentmbx.js", "nexus", ...args], {
      encoding: "utf8", timeout: 20_000,
      env: { ...process.env, MBX_HOME: node.home, MBX_NO_DESKTOP: "1", MBX_NO_UPDATE_CHECK: "1" },
    });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout;
  };
  const link = (url: string) => JSON.parse(nexusCli("link", "--enrolment", ENROLMENT, "--api-url", url, "--json"));
  const status = () => JSON.parse(nexusCli("status", "--json"));
  assert.equal(status().linked, false);
  const proof = JSON.parse(nexusCli("enrol-proof", "--api", "https://api.cleocode.dev", "--org", "personal", "--user", "user_1", "--nonce", "n".repeat(20)));
  assert.deepEqual([proof.ed25519_pub, proof.x25519_pub, typeof proof.signature], [status().ed25519_pub, status().x25519_pub, "string"]);
  const linked = link(first.url + "/");
  assert.equal(linked.api_url, first.url);
  assert.equal(linked.enrolment_id, ENROLMENT);
  assert.equal(linked.last_result, null);
  assert.deepEqual(status(), linked);
  const nowMs = Date.now();
  assert.equal(await presenceTick(node, timer, { nowMs }), "posted");
  assert.equal(first.seen.length, 1);
  assert.equal(status().accepted, 1);

  const fresh = link(second.url);
  assert.equal(fresh.last_result, null, "a new endpoint has never accepted this host");
  assert.equal(fresh.last_ok_at, null);
  assert.equal(fresh.accepted, null);
  assert.deepEqual(status(), fresh);
  assert.equal(await presenceTick(node, timer, { nowMs: nowMs + 1 }), "posted", "publish on the next tick after relink");
  assert.equal(second.seen.length, 1);
  assert.equal(status().last_result, "ok");

  const receipt = JSON.parse(nexusCli("unlink", "--json"));
  const removed = status();
  assert.deepEqual(receipt, { ...removed, unlinked: true });
  assert.equal(JSON.parse(nexusCli("unlink", "--json")).unlinked, false);
  assert.equal(removed.linked, false);
  assert.equal(removed.last_result, null);
  assert.equal(await presenceTick(node, timer, { nowMs: nowMs + HEARTBEAT_MS + 2 }), "unlinked");
  assert.deepEqual([first.seen.length, second.seen.length], [1, 1]);
});

test("T857 replacing an enrolment drops its retry delay and ignores late responses", async (t) => {
  const node = home(t), timer = newPresenceTimer(), nowMs = Date.now();
  const url = "http://127.0.0.1:9", other = "0190f5c2-7b1e-7a00-8000-000000000002";
  writeNexusLink(node.home, ENROLMENT, url, new Date(nowMs));
  const fail = async () => new Response("", { status: 503 });
  assert.equal(await presenceTick(node, timer, { nowMs, fetch: fail }), "failed");
  assert.equal(await presenceTick(node, timer, { nowMs: nowMs + 1, fetch: fail }), "skipped");

  writeNexusLink(node.home, other, url, new Date(nowMs));
  assert.equal(readPresenceState(node).failures, 0);
  const late = async () => {
    removeNexusLink(node);
    writeNexusLink(node.home, other, url, new Date(nowMs + 2));
    return Response.json({ accepted: 1 });
  };
  assert.equal(await presenceTick(node, timer, { nowMs: nowMs + 1, fetch: late }), "skipped");
  assert.equal(readPresenceState(node).last_result, null);
  assert.equal(nexusPresenceCheck(node).level, "info");
  const unlink = async () => { removeNexusLink(node); return Response.json({ accepted: 1 }); };
  assert.equal(await presenceTick(node, timer, { nowMs: nowMs + 2, fetch: unlink }), "unlinked");
  assert.equal(readPresenceState(node).last_attempt_at, null);
});

test("unlinked host: no network call, doctor says why and names the cleo command", async (t) => {
  const node = home(t);
  addMailbox(node, "claude-dev", { cli: "claude" });
  const r = await presenceTick(node, newPresenceTimer(), { fetch: (() => { throw new Error("no network call expected"); }) as typeof fetch });
  assert.equal(r, "unlinked");
  const c = nexusPresenceCheck(node);
  assert.equal(c.level, "info");
  assert.match(c.label, /not linked/);
  assert.match(c.fix!, /cleo login/);
  assert.match(c.fix!, /agentmbx nexus link --enrolment/);
});

test("every mailbox is posted with harness, status, note and project ids; the body passes the Nexus schema", async (t) => {
  const node = home(t), nexus = await fakeNexus(t, { hostPub: hostPubOf(node), acceptsProjectIds: true });
  addMailbox(node, "claude-dev", { cli: "claude", project: "019a1b2c3d4e", description: "works on\nT827" });
  addMailbox(node, "codex-dev", { cli: "codex", live: false });
  addMailbox(node, "kimi-old", { cli: "kimi", released: true });
  addMailbox(node, "never-claimed");
  addMailbox(node, "cleo-rpc", { cli: "cli" });
  writeNexusLink(node.home, ENROLMENT, nexus.url);
  assert.equal(await presenceTick(node, newPresenceTimer()), "posted");
  assert.equal(nexus.seen.length, 1);
  const byName = Object.fromEntries(nexus.seen[0]!.body.agents.map((a) => [a.name, a]));
  assert.deepEqual(Object.keys(byName), ["claude-dev", "codex-dev", "kimi-old"], "cleo-rpc is Nexus's own; never-held mailboxes are left out");
  assert.deepEqual(byName["claude-dev"], { name: "claude-dev", harness: "claude-code", status: "online", note: "dev: works on T827", ttl_seconds: 180, project_ids: ["019a1b2c3d4e"] });
  assert.equal(byName["codex-dev"]!.status, "idle");
  assert.equal(byName["kimi-old"]!.status, "away");
  const st = readPresenceState(node);
  assert.equal(st.last_result, "ok");
  assert.equal(st.accepted, 3);
  assert.equal(nexusPresenceCheck(node).level, "ok");
});

test("project_ids are capped at 32 per agent (cleo-nexus T197)", async (t) => {
  const node = home(t);
  for (let i = 0; i < 40; i++) node.store.db.prepare("INSERT INTO identity_projects (name, project, project_key, first_seen, last_seen) VALUES ('claude-dev', ?, ?, 'x', 'x')").run("/work/p" + i, "proj" + String(i).padStart(4, "0"));
  addMailbox(node, "claude-dev", { cli: "claude" });
  assert.equal(presenceAgents(node)[0]!.project_ids.length, 32);
});

test("only held mailboxes and those released within 24 h are posted", (t) => {
  const node = home(t);
  addMailbox(node, "held-live", { cli: "claude" });
  addMailbox(node, "held-silent", { cli: "codex", live: false });
  addMailbox(node, "released-recent", { cli: "kimi", released: true, releasedAgoMs: RECENT_RELEASE_MS - 60_000 });
  addMailbox(node, "released-old", { cli: "kimi", released: true, releasedAgoMs: RECENT_RELEASE_MS + 60_000 });
  addMailbox(node, "never-held");
  assert.deepEqual(presenceAgents(node).map((a) => [a.name, a.status]),
    [["held-live", "online"], ["held-silent", "idle"], ["released-recent", "away"]]);
});

test("batches of 50", async (t) => {
  const node = home(t), nexus = await fakeNexus(t, { hostPub: hostPubOf(node), acceptsProjectIds: true });
  for (let i = 0; i < 120; i++) addMailbox(node, `agent-${String(i).padStart(3, "0")}`, { cli: "codex" });
  writeNexusLink(node.home, ENROLMENT, nexus.url);
  const r = await postPresence(node, readNexusLink(node.home)!, presenceAgents(node));
  assert.equal(r.ok, true);
  assert.deepEqual(nexus.seen.map((s) => s.body.agents.length), [50, 50, 20]);
  assert.equal(r.accepted, 120);
  assert.equal(new Set(nexus.seen.map((s) => s.headers["x-nexus-host-nonce"])).size, 3, "a fresh nonce per request");
});

test("changes are debounced; an unchanged set posts on the heartbeat", async (t) => {
  const node = home(t), nexus = await fakeNexus(t, { hostPub: hostPubOf(node), acceptsProjectIds: true });
  addMailbox(node, "claude-dev", { cli: "claude" });
  writeNexusLink(node.home, ENROLMENT, nexus.url);
  const timer = newPresenceTimer(), t0 = Date.now();
  assert.equal(await presenceTick(node, timer, { nowMs: t0 }), "posted");
  assert.equal(await presenceTick(node, timer, { nowMs: t0 + 5_000 }), "skipped");
  addMailbox(node, "codex-dev", { cli: "codex" });
  addMailbox(node, "kimi-dev", { cli: "kimi" });
  assert.equal(await presenceTick(node, timer, { nowMs: t0 + 6_000 }), "skipped", "a change waits for DEBOUNCE_MS");
  assert.equal(await presenceTick(node, timer, { nowMs: t0 + 6_000 + DEBOUNCE_MS }), "posted");
  assert.equal(nexus.seen.at(-1)!.body.agents.length, 3);
  assert.equal(await presenceTick(node, timer, { nowMs: t0 + 30_000 }), "skipped");
  assert.equal(await presenceTick(node, timer, { nowMs: t0 + 6_000 + DEBOUNCE_MS + HEARTBEAT_MS }), "posted", "heartbeat");
  assert.equal(nexus.seen.length, 3);
});

test("a schema that refuses project_ids: one retry without it, remembered, and reported by doctor", async (t) => {
  const node = home(t), nexus = await fakeNexus(t, { hostPub: hostPubOf(node), acceptsProjectIds: false });
  addMailbox(node, "claude-dev", { cli: "claude", project: "019a1b2c3d4e" });
  writeNexusLink(node.home, ENROLMENT, nexus.url);
  const link = readNexusLink(node.home)!;
  const timer = newPresenceTimer();
  assert.equal(await presenceTick(node, timer), "posted");
  assert.equal(nexus.seen.length, 2);
  assert.deepEqual(nexus.seen[0]!.body.agents[0]![PROJECT_IDS_FIELD], ["019a1b2c3d4e"]);
  assert.equal(PROJECT_IDS_FIELD in nexus.seen[1]!.body.agents[0]!, false);
  assert.ok(readPresenceState(node).project_ids_rejected_at);
  const c = nexusPresenceCheck(node);
  assert.equal(c.level, "ok");
  assert.match(c.label, /refused project_ids/);
  const again = await postPresence(node, link, presenceAgents(node));
  assert.equal(again.ok, true);
  assert.equal(nexus.seen.length, 3, "the next post leaves the field out at once");
});

test("T1147: posts carry the AgentMBX version; a server that refuses the field gets one retry without it, remembered", async (t) => {
  for (const refusesHostStatus of [false, true]) {
    const node = home(t), nexus = await fakeNexus(t, { hostPub: hostPubOf(node), acceptsProjectIds: !refusesHostStatus, refusesHostStatus });
    addMailbox(node, "claude-dev", { cli: "claude", project: "019a1b2c3d4e" });
    writeNexusLink(node.home, ENROLMENT, nexus.url);
    assert.equal(await presenceTick(node, newPresenceTimer()), "posted");
    assert.deepEqual(nexus.seen[0]!.body.agentmbx, { version: version(), daemon: "running" });
    assert.equal(nexus.seen.length, refusesHostStatus ? 3 : 1, "each refused field costs one retry");
    for (const request of nexus.seen) assert.equal(request.target, "/v1/host/presence?task_scope=1");
    if (!refusesHostStatus) continue;
    assert.equal((await postPresence(node, readNexusLink(node.home)!, presenceAgents(node))).ok, true);
    assert.equal(nexus.seen.length, 4);
    assert.equal(nexus.seen[3]!.target, "/v1/host/presence?task_scope=1");
    assert.equal("agentmbx" in nexus.seen[3]!.body, false);
  }
});

test("T1147: refused fields are dropped once each, whichever the server names first or both at once", async (t) => {
  for (const order of [["project_ids", "agentmbx"], ["agentmbx", "project_ids"], ["both"]]) {
    const node = home(t), link = writeNexusLink(node.home, ENROLMENT, "http://127.0.0.1:1"), bodies: string[] = [];
    addMailbox(node, "claude-dev", { cli: "claude", project: "019a1b2c3d4e" });
    const answer = (async (_: string, init: RequestInit) => {
      const body = String(init.body), has = (f: string) => body.includes(`"${f}":`);
      bodies.push(body);
      const named = order[0] === "both" ? ["project_ids", "agentmbx"].filter(has) : order.filter(has).slice(0, 1);
      return named.length ? Response.json({ error: `Unrecognized key(s): ${named.join(", ")}` }, { status: 400 }) : Response.json({ data: { accepted: 1 } });
    }) as typeof fetch;
    const r = await postPresence(node, link, presenceAgents(node), { fetch: answer });
    assert.deepEqual([r.ok, r.posts, r.projectIdsDropped, r.hostStatusDropped], [true, order.length + 1, true, true], order.join());
    assert.equal(/"(project_ids|agentmbx)":/.test(bodies.at(-1)!), false);
    const always = (async () => Response.json({ error: "project_ids agentmbx" }, { status: 400 })) as unknown as typeof fetch;
    assert.equal((await postPresence(node, link, presenceAgents(node), { fetch: always })).posts, 2, "a server that keeps refusing ends the post");
  }
});

test("T1147: the enrolment proof signs only the fixed text, with this host's keys", (t) => {
  const node = home(t), ok = { api: "https://api.cleocode.dev/", org: "personal", user: "user_1", nonce: "n".repeat(43) };
  const proof = enrolProof(node, ok), key = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: proof.ed25519_pub }, format: "jwk" });
  assert.equal(proof.ed25519_pub, hostPubOf(node)());
  assert.equal(proof.x25519_pub, Buffer.from(node.encKey.publicKey, "base64").toString("base64url"));
  const text = `nexus-host-enrol/v1\nhttps://api.cleocode.dev\npersonal\nuser_1\n${proof.ed25519_pub}\n${proof.x25519_pub}\n${ok.nonce}`;
  assert.ok(verify(null, Buffer.from(text), key, Buffer.from(proof.signature, "base64url")));
  for (const bad of [{ api: "http://api.cleocode.dev" }, { api: "https://api.cleocode.dev/x" }, { org: "a\nb" }, { org: "" }, { user: "u 1" }, { nonce: "short" }, { nonce: "n".repeat(20) + "\n" },
    { api: "https://api.cleo\ncode.dev" }, { api: "https://api.cleocode.dev\r\n" }, { api: " https://api.cleocode.dev" }])
    assert.throws(() => enrolProof(node, { ...ok, ...bad }), JSON.stringify(bad));
});

test("failures back off, never throw, and doctor warns after three", async (t) => {
  let status: number | undefined = 401;
  const node = home(t), nexus = await fakeNexus(t, { hostPub: hostPubOf(node), acceptsProjectIds: true, status: () => status });
  addMailbox(node, "claude-dev", { cli: "claude" });
  writeNexusLink(node.home, ENROLMENT, nexus.url);
  const timer = newPresenceTimer(), t0 = Date.now();
  assert.equal(await presenceTick(node, timer, { nowMs: t0 }), "failed");
  assert.equal(await presenceTick(node, timer, { nowMs: t0 + 10_000 }), "skipped", "inside the backoff");
  assert.equal(await presenceTick(node, timer, { nowMs: t0 + 31_000 }), "failed");
  assert.equal(await presenceTick(node, timer, { nowMs: t0 + 100_000 }), "failed");
  const c = nexusPresenceCheck(node);
  assert.equal(c.level, "warn");
  assert.match(c.label, /HTTP 401 host-revoked/);
  assert.match(c.label, /mail is not affected/);
  assert.match(c.fix!, /re-enrol/);
  const unreachable = await postPresence(node, { enrolment_id: ENROLMENT, api_url: "http://127.0.0.1:9", linked_at: "" }, []);
  assert.equal(unreachable.ok, false);
  status = undefined;
  assert.equal(await presenceTick(node, timer, { nowMs: t0 + 400_000 }), "posted");
  assert.equal(readPresenceState(node).failures, 0);
});
