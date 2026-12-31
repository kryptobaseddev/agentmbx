// T16034 (cleocode): ask over a stand-in Nexus on loopback, answer with a software passkey. Nexus cannot sign for a phone.
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPair, verifyData } from "../src/crypto.ts";
import { hostRequestMessage, writeNexusLink } from "../src/nexus-presence.ts";
import { MbxNode } from "../src/node.ts";
import { approveOnPhone, sessionPresenceConsentCandidate, type NexusDeps } from "../src/owner-approval-nexus.ts";
import { requestHash, toB64u, type ApprovalAction, type ApprovalRequest } from "../src/owner-approval.ts";
import { createOwnerKey } from "../src/owner.ts";
import { phone, SITE } from "./fixtures/phone.ts";

const ENROLMENT = "0f0e0d0c-1111-4222-8333-000000000001";
type Upload = { request: ApprovalRequest; sig: string };
/** What the stand-in Nexus does; each test changes one thing. */
interface Behaviour { candidate?: unknown; account: string; origin: string; revoked: boolean; failPosts: number; policyDown: boolean; respond: (u: Upload) => { status: string; proof: unknown } | number }

async function setup(t: { after: (f: () => unknown) => void }, owner = true) {
  const home = mkdtempSync(join(tmpdir(), "mbx-phone-")), node = new MbxNode(home, { host: "alpha" });
  if (owner) createOwnerKey(home, "test-only-passphrase");
  const p = phone(), uploads: Upload[] = [], unsigned: string[] = [];
  const yes = (u: Upload) => ({ status: "approved", proof: p.answer({ id: u.request.id, hash: requestHash(u.request) }) as unknown });
  const n: Behaviour = { account: "acct-1", origin: SITE.origin, revoked: false, failPosts: 0, policyDown: false, respond: yes };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c)).on("end", () => {
      const send = (code: number, data?: unknown) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify({ success: code < 300, data })); };
      const h = (k: string) => String(req.headers[`x-nexus-host-${k}`]), target = req.url!;
      const message = hostRequestMessage({ method: req.method!, target, timestamp: h("timestamp"), nonce: h("nonce") });
      if (h("enrolment") !== ENROLMENT || !verifyData(node.key.publicKey, Buffer.from(message), Buffer.from(h("signature"), "base64url").toString("base64"))) { unsigned.push(target); return send(401); }
      if (target === `/v1/host/enrolments/${ENROLMENT}/session-presence-consent`) return send(200,n.candidate);
      if (target === "/v1/host/owner-authenticators") return n.policyDown ? send(503)
        : send(200, { account_id: n.account, origin: n.origin, rp_id: SITE.rpId, approvers: n.revoked ? [] : [{ id: p.approver.id, raw_id: p.approver.credential_id, public_key_spki: p.approver.public_key }] });
      if (req.method === "POST" && target === "/v1/host/owner-approvals") {
        uploads.push(JSON.parse(Buffer.concat(chunks).toString()) as Upload);
        return n.failPosts-- > 0 ? send(503) : send(201, {});
      }
      const u = uploads.at(-1)!, r = n.respond(u);
      if (typeof r === "number") return send(r);
      send(200, { account_id: n.account, id: u.request.id, request_hash: requestHash(u.request), ...r });
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  t.after(async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); node.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const api = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  writeNexusLink(home, ENROLMENT, api);
  let clock = Date.now();
  const deps: NexusDeps = { sites: { [api]: SITE }, now: () => clock, sleep: async (ms) => { clock += ms; } };
  const ran: string[] = [];
  const ask = (d: NexusDeps = deps) => approveOnPhone(node, { action: { name: "device.add", params: { device: "studio-linux", device_key: toB64u(generateKeyPair().publicKey) } },
    agent: "trial-lead", ttlMs: 30_000 }, (a) => { ran.push(a.name); return "added"; }, d);
  return { node, p, n, yes, uploads, unsigned, ran, ask, api, deps };
}

test("T16034: the phone says yes after a while; the device is added once and every call was signed by this host", async (t) => {
  const f = await setup(t);
  let polls = 0;
  f.n.respond = (u) => ++polls < 3 ? { status: "pending", proof: null } : f.yes(u);
  assert.deepEqual(await f.ask(), { ok: true, value: "added" });
  assert.deepEqual([f.ran, f.uploads.length, f.unsigned], [["device.add"], 1, []]);
  const { request, sig } = f.uploads[0]!;
  assert.deepEqual([request.requester, request.scope], [{ agent: "trial-lead", host: "alpha" }, { project: null, device: "studio-linux" }]);
  assert.ok(verifyData(f.node.key.publicKey, Buffer.from(requestHash(request), "hex"), Buffer.from(sig, "base64url").toString("base64")));
});

test("T16034: a lost upload is sent again with the same signed bytes", async (t) => {
  const f = await setup(t);
  f.n.failPosts = 2;
  assert.equal((await f.ask()).ok, true);
  assert.equal(f.uploads.length, 3);
  assert.deepEqual(f.uploads[1], f.uploads[0]); assert.deepEqual(f.uploads[2], f.uploads[0]);
});

test("T16034: whatever Nexus says, without a valid answer from a current phone nothing happens", async (t) => {
  const cases: [string, (f: Awaited<ReturnType<typeof setup>>) => void, string][] = [
    ["the owner says no", (f) => { f.n.respond = (u) => ({ status: "denied", proof: f.p.answer({ id: u.request.id, hash: requestHash(u.request) }, { decision: "deny" }) }); }, "denied by the owner"],
    ["approved without proof", (f) => { f.n.respond = () => ({ status: "approved", proof: null }); }, "Nexus sent no proof of the approval"],
    ["a no reported as a yes", (f) => { f.n.respond = (u) => ({ status: "approved", proof: f.p.answer({ id: u.request.id, hash: requestHash(u.request) }, { decision: "deny" }) }); }, "the answer does not match the request"],
    ["a yes reported as a no", (f) => { f.n.respond = (u) => ({ ...f.yes(u), status: "denied" }); }, "the answer does not match the request"],
    ["an answer to another request", (f) => { f.n.respond = (u) => ({ status: "approved", proof: f.p.answer({ id: u.request.id, hash: "0".repeat(64) }) }); }, "the answer does not match the request"],
    ["a status for other content", (f) => { f.n.respond = (u) => ({ ...f.yes(u), request_hash: "0".repeat(64) }); }, "expired"],
    ["an endless body", (f) => { f.n.respond = (u) => ({ ...f.yes(u), pad: "x".repeat(300_000) }); }, "expired"],
    ["a stranger's passkey", (f) => { f.n.respond = (u) => ({ status: "approved", proof: phone().answer({ id: u.request.id, hash: requestHash(u.request) }) }); }, "wrong passkey"],
    ["a revoked phone", (f) => { f.n.revoked = true; }, "not a current approver"],
    ["approvers unreachable", (f) => { f.n.policyDown = true; }, "the owner's policy could not be synced"],
    ["another site", (f) => { f.n.origin = "https://evil.test"; }, "the owner's policy could not be synced"],
    ["cancelled", (f) => { f.n.respond = () => ({ status: "cancelled", proof: null }); }, "cancelled"],
    ["refused by Nexus", (f) => { f.n.respond = () => 403; }, "Nexus answered HTTP 403"],
    ["nobody answers", (f) => { f.n.respond = () => ({ status: "pending", proof: null }); }, "expired"],
    ["Nexus is down until it expires", (f) => { f.n.failPosts = 1000; }, "expired"],
  ];
  for (const [name, change, reason] of cases) await t.test(name, async (t) => {
    const f = await setup(t);
    change(f);
    assert.deepEqual(await f.ask(), { ok: false, reason });
    assert.deepEqual(f.ran, []);
  });
});

test("T16034: nothing waits past the expiry: not the pause, the upload, the poll or the approver list", async (t) => {
  const f = await setup(t), start = Date.now();
  let clock = start;
  const sleeps: number[] = [];
  // The first poll ends 29.5 of the 30 seconds in, so only half a second is left to pause.
  const slow = { ...f.deps, now: () => clock, sleep: async (ms: number) => { sleeps.push(ms); clock += ms; },
    fetch: (async (url: string, init: RequestInit) => { const r = await fetch(url, init); if (init.method === "GET") clock = start + 29_500; return r; }) as typeof fetch };
  f.n.respond = () => ({ status: "pending", proof: null });
  assert.deepEqual(await f.ask(slow), { ok: false, reason: "expired" });
  assert.deepEqual([sleeps, clock], [[500], start + 30_000]);
  // An upload that ends at the expiry is not followed by a poll.
  clock = start;
  const methods: string[] = [];
  assert.deepEqual(await f.ask({ ...slow, fetch: (async (url: string, init: RequestInit) => { methods.push(init.method!); const r = await fetch(url, init); clock = start + 30_000; return r; }) as typeof fetch }), { ok: false, reason: "expired" });
  assert.deepEqual(methods, ["POST"]);
  // A server that never finishes its answer is dropped at the expiry, for each of the three calls.
  for (const stuck of ["POST", "/owner-approvals/", "/owner-authenticators"]) {
    f.n.respond = f.yes;
    clock = start;
    let cut = false;
    const hang = (async (url: string, init: RequestInit) => {
      if (init.method !== stuck && !url.includes(stuck)) { const r = await fetch(url, init); clock = start + 29_950; return r; }
      clock = Math.max(clock, start + 29_950);
      return new Response(new ReadableStream({ start(c) { init.signal!.addEventListener("abort", () => { cut = true; clock = start + 30_000; c.error(init.signal!.reason); }); } }));
    }) as typeof fetch;
    if (stuck === "POST") clock = start + 1; // its own request starts now; the timeout is at most 10 seconds
    const began = Date.now(), r = await f.ask({ ...slow, fetch: hang });
    assert.equal(r.ok, false); assert.ok(cut, stuck);
    assert.ok(Date.now() - began < 12_000, stuck);
  }
  assert.deepEqual(f.ran, []);
});

test("T1176: without an owner key everything but connecting mail still refuses, before anyone is asked", async (t) => {
  const f = await setup(t, false), key = toB64u(generateKeyPair().publicKey), project = { project_id: "p1", project: "Trial", mode: "replace" as const };
  const refused = { ok: false, reason: "this computer has no owner" };
  assert.deepEqual(await f.ask(), refused);
  for (const action of [
    { name: "account-key.takeover", params: { old_key: key, new_key: toB64u(generateKeyPair().publicKey) } },
    { name: "project-store.replace", params: { ...project, source: "backup", source_sha256: "a".repeat(64), changes_lost: 0 } },
    { name: "project-cloud-key.replace", params: { ...project, old_fp: "a".repeat(64), new_fp: "b".repeat(64), sealed_items: 1, unreadable_after: 0 } },
  ] as ApprovalAction[]) assert.deepEqual(await approveOnPhone(f.node, { action, agent: "trial-lead" }, () => assert.fail("must not run"), f.deps), refused, action.name);
  assert.deepEqual([f.uploads, f.ran], [[], []]);
});

test("T16034: another account than the first one is refused, and an unlinked host makes no call", async (t) => {
  const f = await setup(t);
  assert.equal((await f.ask()).ok, true);
  f.n.account = "acct-2";
  assert.deepEqual(await f.ask(), { ok: false, reason: "expired" });
  assert.deepEqual(f.ran, ["device.add"]);
  const before = f.uploads.length;
  assert.deepEqual(await f.ask({ sites: {} }), { ok: false, reason: "this computer is not signed in to CLEO" });
  assert.equal(f.uploads.length, before);
});

test("session status consent discovery signs exact GET, validates identity/generation and never creates an approval", async (t) => {
  const f = await setup(t);
  const expected = { organization_id:randomUUID(), owner_id:randomUUID(), device_id:randomUUID(), minimum_epoch:2 };
  const observed=f.deps.now!();
  const {minimum_epoch:_min,...identity}=expected;
  const candidate={status:"eligible",...identity,api_url:f.api,enrolment_id:ENROLMENT,host_name:"alpha",
    host_key:toB64u(f.node.key.publicKey),key_epoch:2,enabled:false,can_bind:false,can_disable:false,
    observed_at:new Date(observed).toISOString(),expires_at:new Date(observed+30_000).toISOString()};
  f.n.candidate=candidate;
  assert.deepEqual(await sessionPresenceConsentCandidate(f.node,expected,f.deps),candidate);
  for (const altered of [{owner_id:randomUUID()},{organization_id:randomUUID()},{device_id:randomUUID()},{enrolment_id:randomUUID()},
    {host_key:toB64u(generateKeyPair().publicKey)},{api_url:"https://other.test"},{host_name:"elsewhere"},{key_epoch:1},
    {expires_at:new Date(observed-1).toISOString()},{enabled:true,can_disable:false},{extra:"not accepted"}]) {
    f.n.candidate={...candidate,...altered};
    assert.equal((await sessionPresenceConsentCandidate(f.node,expected,f.deps)).status,"unknown",JSON.stringify(altered));
  }
  f.n.candidate={...candidate,key_epoch:2147483647,enabled:false,can_bind:false,can_disable:false};
  assert.deepEqual(await sessionPresenceConsentCandidate(f.node,expected,f.deps),f.n.candidate);
  f.n.candidate={...candidate,key_epoch:2147483647,enabled:false,can_bind:true,can_disable:false};
  assert.equal((await sessionPresenceConsentCandidate(f.node,expected,f.deps)).status,"unknown");
  f.n.candidate={status:"ambiguous",reason:"duplicate-host-or-device"};
  assert.deepEqual(await sessionPresenceConsentCandidate(f.node,expected,f.deps),f.n.candidate);
  assert.deepEqual([f.uploads,f.unsigned,f.ran],[[],[],[]]);
  assert.equal((f.node.store.db.prepare("SELECT count(*) AS n FROM owner_approvals").get() as {n:number}).n,0);
});
