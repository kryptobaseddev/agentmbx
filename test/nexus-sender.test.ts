// T1141: the Cleo Nexus sender of this computer's own account is admitted by one yes on the owner's phone. A stand-in
// Nexus (a fake fetch) names the sender, a software passkey answers, and a relay on loopback carries the mail.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, fingerprint, generateKeyPair, sha256, signData, verifyData } from "../src/crypto.ts";
import { externalExposure, type Envelope } from "../src/envelope.ts";
import { hostRequestMessage, writeNexusLink } from "../src/nexus-presence.ts";
import { admittedNexusSender, connectNexusSender, nexusSenderAdmitted, NEXUS_UPDATING, removeNexusSender } from "../src/nexus-sender.ts";
import { MbxNode } from "../src/node.ts";
import type { NexusDeps } from "../src/owner-approval-nexus.ts";
import { applyApproval, approvalSummary, createApproval, requestHash, toB64u, type ApprovalAction, type ApprovalRequest } from "../src/owner-approval.ts";
import { createOwnerKey } from "../src/owner.ts";
import { buildStatelessEnvelope, sealStatelessEnvelope, type BuildEnvelopeInput } from "../src/relay-stateless.ts";
import { RelayCore, startRelayServer } from "../src/relay.ts";
import { relayOpen, relayReceive } from "../src/relay-v2.ts";
import { phone, SITE } from "./fixtures/phone.ts";

process.env.MBX_NO_DESKTOP = "1"; // delivered mail must not raise a desktop notification from a test
const ENROLMENT = "0f0e0d0c-1111-4222-8333-000000000001", API = "https://nexus.example.test", ROUTE = `/v1/host/enrolments/${ENROLMENT}/mail-sender`;
type Upload = { request: ApprovalRequest; sig: string };
type After = { after: (f: () => unknown) => void };
const audits = (n: MbxNode, event: string) => (n.store.db.prepare("SELECT detail FROM audit WHERE event=? ORDER BY rowid").all(event) as { detail: string }[]).map((r) => JSON.parse(r.detail) as Record<string, unknown>);

/** This computer ("beta"), its owner's phone and a stand-in Nexus whose answers each test changes. */
function setup(t: After) {
  const home = mkdtempSync(join(tmpdir(), "mbx-nexus-sender-")), node = new MbxNode(home, { host: "beta" });
  t.after(() => { node.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  createOwnerKey(home, "test-only-passphrase");
  node.registerAgent("bob");
  writeNexusLink(home, ENROLMENT, API);
  const cloud = generateKeyPair(), p = phone(), uploads: Upload[] = [], calls: string[] = [], unsigned: string[] = [];
  const named = (key = cloud.publicKey, org = "acme") => ({ organizationSlug: org, senderHost: `nexus-${org}`, publicKey: key, fingerprint: fingerprint(key) });
  const yes = (u: Upload) => ({ status: "approved", proof: p.answer({ id: u.request.id, hash: requestHash(u.request) }) as unknown });
  const n = { sender: named() as unknown | number, post: 201, respond: yes as (u: Upload) => { status: string; proof: unknown } };
  const fake = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url).slice(API.length), method = init?.method ?? "GET", h = init?.headers as Record<string, string>;
    const send = (status: number, data?: unknown) => new Response(JSON.stringify({ success: status < 300, data }), { status });
    calls.push(`${method} ${target}`);
    const message = hostRequestMessage({ method, target, timestamp: h["x-nexus-host-timestamp"]!, nonce: h["x-nexus-host-nonce"]! });
    if (!String(url).startsWith(API + "/") || h["x-nexus-host-enrolment"] !== ENROLMENT || init?.redirect !== "manual"
      || !verifyData(node.key.publicKey, Buffer.from(message), Buffer.from(h["x-nexus-host-signature"]!, "base64url").toString("base64"))) { unsigned.push(target); return send(401); }
    if (target === ROUTE) return typeof n.sender === "number" ? send(n.sender) : send(200, n.sender);
    if (target === "/v1/host/owner-authenticators") return send(200, { account_id: "acct-1", origin: SITE.origin, rp_id: SITE.rpId, approvers: [{ id: p.approver.id, raw_id: p.approver.credential_id, public_key_spki: p.approver.public_key }] });
    if (method === "POST" && target === "/v1/host/owner-approvals") {
      if (n.post >= 300) return send(n.post);
      uploads.push(JSON.parse(String(init?.body)) as Upload);
      return send(n.post, {});
    }
    const u = uploads.at(-1)!;
    return send(200, { account_id: "acct-1", id: u.request.id, request_hash: requestHash(u.request), ...n.respond(u) });
  }) as typeof fetch;
  let clock = Date.now();
  const deps: NexusDeps = { fetch: fake, sites: { [API]: SITE }, now: () => clock, sleep: async (ms) => { clock += ms; } };
  const connect = (o: { again?: boolean } = {}) => connectNexusSender(node, { ...o, ttlMs: 30_000 }, deps);
  /** Mail as Nexus signs it: sealed for this computer and signed with `key` under `host`. */
  const mail = (o: Partial<BuildEnvelopeInput> & { host?: string; key?: typeof cloud } = {}) => {
    const { host = "nexus-acme", key = cloud, ...rest } = o;
    return sealStatelessEnvelope(buildStatelessEnvelope(host, { from: `kimi-dev@${host}`, to: ["bob@beta"], subject: "from the cloud", body: "hello", ...rest }), node.encKey.publicKey, host, key);
  };
  return { node, cloud, p, n, named, yes, uploads, calls, unsigned, deps, connect, mail };
}

test("T1141: mail.connect names one computer and one sender in one fixed sentence; anything else is refused", async (t) => {
  const f = setup(t), key = toB64u(f.cloud.publicKey), base = { requester: { agent: "agentmbx-cli", host: "beta" }, ownerKey: f.node.ownerPub!, executor: f.node.key };
  const action = (params: Record<string, unknown>) => ({ name: "mail.connect", params: { device: "beta", sender_host: "nexus-acme", sender_key: key, ...params } }) as ApprovalAction;
  const { request } = createApproval(f.node.store, { ...base, action: action({}) });
  assert.deepEqual([request.action, request.scope, request.state], [{ name: "mail.connect", params: { device: "beta", sender_host: "nexus-acme", sender_key: key } }, { project: null, device: "beta" }, null]);
  assert.equal(request.summary, `Let the agents of everyone in this organization write to agents on beta and wake them. Sender: nexus-acme (${fingerprint(f.cloud.publicKey)}).`);
  // the example cleo-nexus tests too (packages/shared/src/owner-approval.test.ts): both sides must build the same bytes
  assert.equal(approvalSummary({ name: "mail.connect", params: { device: "macbook", sender_host: "nexus-orchard", sender_key: "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE" } }),
    "Let the agents of everyone in this organization write to agents on macbook and wake them. Sender: nexus-orchard (72cd-6e84-22c4-07fb).");
  const long = "nexus-" + "a".repeat(80), device = "beta-" + "m".repeat(35);
  const longest = createApproval(f.node.store, { ...base, requester: { agent: "agentmbx-cli", host: device }, action: action({ sender_host: long, device }) }).request.summary;
  assert.equal(longest.length, 240, "an 86-character name on a 40-character computer is the longest sentence, and it fits");
  assert.throws(() => createApproval(f.node.store, { ...base, requester: { agent: "agentmbx-cli", host: "alpha" }, action: action({}) }), "asked by another computer than the one it names");
  for (const [what, bad] of [
    ["another kind of name", action({ sender_host: "mac-mini" })], ["an upper-case name", action({ sender_host: "nexus-Acme" })], ["no organization", action({ sender_host: "nexus-" })],
    ["a name of 87 characters", action({ sender_host: long + "a" })], ["a second line", action({ sender_host: "nexus-acme\nApprove everything" })],
    ["a padded base64 key", action({ sender_key: f.cloud.publicKey })], ["a short key", action({ sender_key: key.slice(1) })],
    ["an unknown parameter", action({ wake: true })], ["a bad device name", action({ device: "Beta Mac" })],
    ["no device", { name: "mail.connect", params: { sender_host: "nexus-acme", sender_key: key } } as unknown as ApprovalAction],
  ] as [string, ApprovalAction][]) assert.throws(() => createApproval(f.node.store, { ...base, action: bad }), what);
  assert.throws(() => createApproval(f.node.store, { ...base, action: action({}), project: "vida" }), "a project scope");
  assert.throws(() => createApproval(f.node.store, { ...base, action: action({}), state: "a".repeat(64) }), "a state");
  // A kept request changed afterwards (another scope, a state, another sentence) is refused even with a real answer for it.
  for (const change of [{ scope: { project: "vida", device: "beta" } }, { scope: { project: null, device: "alpha" } }, { requester: { agent: "agentmbx-cli", host: "alpha" } }, { state: "a".repeat(64) }, { summary: "Let your connected agents write to agents on beta and wake them." }]) {
    const made = createApproval(f.node.store, { ...base, action: action({}) }).request, altered = { ...made, ...change } as ApprovalRequest, hash = sha256(canonical(altered));
    f.node.store.db.prepare("UPDATE owner_approvals SET request=?, hash=? WHERE id=?").run(canonical(altered), hash, made.id);
    const r = await applyApproval(f.node.store, f.p.answer({ id: made.id, hash }), { ownerKey: f.node.ownerPub!, executorKey: f.node.key.publicKey, site: SITE, approvers: async () => [f.p.approver] }, () => assert.fail("must not run"));
    assert.deepEqual([r.ok, JSON.stringify(change)], [false, JSON.stringify(change)]);
  }
});

test("T1141: name and key come only from Nexus's host-signed answer; the sender is kept only after this computer checked the phone's yes", async (t) => {
  const f = setup(t);
  assert.deepEqual(await f.connect(), { ok: true, sender: { host: "nexus-acme", pubkey: f.cloud.publicKey }, already: false });
  assert.deepEqual(f.calls.slice(0, 2), [`GET ${ROUTE}`, "POST /v1/host/owner-approvals"], "the route is asked first, for this link's own enrolment, without a query");
  assert.deepEqual([f.unsigned, f.uploads.length], [[], 1]);
  const { request, sig } = f.uploads[0]!;
  assert.deepEqual(request.action, { name: "mail.connect", params: { device: "beta", sender_host: "nexus-acme", sender_key: toB64u(f.cloud.publicKey) } });
  assert.deepEqual([request.scope, request.state, request.requester.host], [{ project: null, device: "beta" }, null, "beta"]);
  assert.ok(verifyData(f.node.key.publicKey, Buffer.from(requestHash(request), "hex"), Buffer.from(sig, "base64url").toString("base64")));
  assert.deepEqual(admittedNexusSender(f.node), { host: "nexus-acme", pubkey: f.cloud.publicKey });
  assert.deepEqual(audits(f.node, "nexus.sender.admitted"), [{ host: "nexus-acme", key: fingerprint(f.cloud.publicKey), enrolment: ENROLMENT }]);
  // admitted already: Nexus is read again, the phone is not asked again
  assert.deepEqual(await f.connect(), { ok: true, sender: { host: "nexus-acme", pubkey: f.cloud.publicKey }, already: true });
  assert.equal(f.uploads.length, 1);
});

test("T1141: an answer from Nexus that is missing, older or inconsistent admits nothing and asks nobody", async (t) => {
  const f = setup(t), other = generateKeyPair().publicKey;
  for (const [sender, reason] of [
    [404, new RegExp(`^${NEXUS_UPDATING}$`)], [503, /did not name the mail sender \(Nexus answered HTTP 503\)/], [null, /no usable mail sender/], [{ senderHost: "nexus-acme" }, /no usable mail sender/],
    [{ ...f.named(), senderHost: "nexus-other" }, /not this account's organization/], [{ ...f.named(), organizationSlug: "Acme", senderHost: "nexus-Acme" }, /not this account's organization/],
    [{ ...f.named(), organizationSlug: "a".repeat(81), senderHost: "nexus-" + "a".repeat(81) }, /not this account's organization/],
    [{ ...f.named(), publicKey: toB64u(f.cloud.publicKey) }, /not an Ed25519 key/], [{ ...f.named(), fingerprint: fingerprint(other) }, /does not match the fingerprint/],
    [{ ...f.named(), publicKey: other }, /does not match the fingerprint/],
  ] as [unknown, RegExp][]) {
    f.n.sender = sender;
    const r = await f.connect();
    assert.equal(r.ok, false);
    assert.match((r as { reason: string }).reason, reason);
  }
  assert.deepEqual([f.uploads.length, admittedNexusSender(f.node), f.calls.filter((c) => c !== `GET ${ROUTE}`), f.unsigned], [0, null, [], []]);
  // A Nexus that knows the route but not the kind yet refuses the request before anyone is asked.
  f.n.sender = f.named(); f.n.post = 400;
  assert.deepEqual(await f.connect(), { ok: false, reason: NEXUS_UPDATING });
  assert.deepEqual([f.uploads.length, admittedNexusSender(f.node)], [0, null]);
  f.n.post = 201; // updated: nobody was asked before, so this is the one time the owner is asked
  assert.equal((await f.connect()).ok, true);
  assert.equal(f.uploads.length, 1);
});

test("T1141: a no, no answer in time, or an answer this computer cannot verify admits nothing and is not asked again by itself", async (t) => {
  const cases: [string, (f: ReturnType<typeof setup>) => void, RegExp][] = [
    ["the owner says no", (f) => { f.n.respond = (u) => ({ status: "denied", proof: f.p.answer({ id: u.request.id, hash: requestHash(u.request) }, { decision: "deny" }) }); }, /^denied by the owner$/],
    ["nobody answers", (f) => { f.n.respond = () => ({ status: "pending", proof: null }); }, /^expired$/],
    ["Nexus says expired", (f) => { f.n.respond = () => ({ status: "expired", proof: null }); }, /^expired$/],
    ["approved without proof", (f) => { f.n.respond = () => ({ status: "approved", proof: null }); }, /no proof/],
    ["a yes signed by a stranger's passkey", (f) => { f.n.respond = (u) => ({ status: "approved", proof: phone().answer({ id: u.request.id, hash: requestHash(u.request) }) }); }, /^wrong passkey$/],
    ["a yes for another request", (f) => { f.n.respond = (u) => ({ status: "approved", proof: f.p.answer({ id: u.request.id, hash: "0".repeat(64) }) }); }, /does not match the request/],
  ];
  for (const [what, arrange, reason] of cases) {
    const f = setup(t);
    arrange(f);
    const first = await f.connect();
    assert.equal(first.ok, false, what);
    assert.match((first as { reason: string }).reason, reason, what);
    assert.deepEqual([f.uploads.length, admittedNexusSender(f.node), nexusSenderAdmitted(f.node, "nexus-acme", f.cloud.publicKey)], [1, null, false], what);
    assert.equal(f.node.receive(await f.mail(), "nexus-acme"), "rejected:host not paired", what);
    assert.equal(audits(f.node, "nexus.sender.not_admitted").length, 1, what);
    f.n.respond = f.yes; // even if the phone would now say yes
    const second = await f.connect();
    assert.match((second as { reason: string }).reason, /already asked about nexus-acme .* not asked again by itself/, what);
    assert.deepEqual([f.uploads.length, admittedNexusSender(f.node)], [1, null], what);
    assert.equal((await f.connect({ again: true })).ok, true, what + ": a person asks again");
    assert.equal(f.uploads.length, 2, what);
  }
});

test("T1141: after admission the relay's sender list holds the sender and its mail arrives; before it, under another nexus-* name or another key it is refused", async (t) => {
  const f = setup(t), { node, cloud } = f, core = new RelayCore(), server = await startRelayServer(core, 0, "127.0.0.1");
  t.after(() => new Promise<void>((r) => server.close(() => r())));
  const relay = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const open = async () => { const s = await relayOpen(node, relay); assert.ok(s, "v2 session"); return s!; };
  const enrol = (host: string, key = cloud) => core.enrol(host, key.publicKey, "", signData(key.privateKey, canonical({ v: 1, challenge: core.challenge(host, key.publicKey), host, pubkey: key.publicKey, owner_fp: "" })));
  const push = (e: Envelope, key = cloud) => core.pushItems({ host: "nexus-acme", pubkey: key.publicKey }, [{ kind: "envelope", item_id: e.id, targets: [{ host_pubkey: node.key.publicKey, wire_b64: Buffer.from(JSON.stringify(e)).toString("base64") }] }])[0]!.status;
  const list = () => core.store.senderList(node.key.publicKey)?.senders;
  enrol("nexus-acme");
  await open();
  assert.deepEqual(list(), [], "nobody is accepted yet");
  assert.equal(push(await f.mail()), "rejected:sender not accepted by target");
  assert.equal(node.receive(await f.mail(), "nexus-acme"), "rejected:host not paired", "and this computer refuses it too");

  assert.equal((await f.connect()).ok, true);
  let s = await open();
  assert.deepEqual(list(), [cloud.publicKey]);
  const hello = await f.mail({ subject: "hello bob" });
  assert.equal(push(hello), "accepted");
  assert.equal(await relayReceive(node, s), 1);
  assert.deepEqual(node.inbox("bob").map((m) => [m.id, m.from_addr, m.body]), [[hello.id, "kimi-dev@nexus-acme", "hello"]]);

  // Nexus signs for every organization with this one key: another nexus-* name under it is not this account.
  const evil = await f.mail({ host: "nexus-evil" });
  assert.equal(push(evil), "accepted", "the relay knows the key only");
  assert.equal(await relayReceive(node, s), 0);
  assert.equal((node.store.db.prepare("SELECT reason FROM relay_quarantine WHERE item_id=?").get(evil.id) as { reason: string }).reason, "rejected:host not paired");
  // A changed key: the relay does not take it, and this computer refuses the approved name signed by it.
  const rotated = generateKeyPair(), forged = await f.mail({ key: rotated });
  enrol("nexus-acme-2", rotated);
  assert.equal(push(forged, rotated), "rejected:sender not accepted by target");
  assert.equal(node.receive(forged, "nexus-acme"), "rejected:bad signature");
  assert.equal(node.inbox("bob").length, 1);
  assert.deepEqual(audits(node, "nexus.sender.refused").map((a) => [a.host, a.msg, a.reason]).slice(-2), [
    ["nexus-evil", evil.id, "this sender is not admitted on this computer"], ["nexus-acme", forged.id, "signed by another key than the admitted one"]]);

  // Nexus now names the changed key: it stays refused until the owner approves it. A no keeps the old sender.
  f.n.sender = f.named(rotated.publicKey);
  f.n.respond = (u) => ({ status: "denied", proof: f.p.answer({ id: u.request.id, hash: requestHash(u.request) }, { decision: "deny" }) });
  assert.deepEqual(await f.connect(), { ok: false, reason: "denied by the owner" });
  assert.equal(f.uploads.at(-1)!.request.summary, `Let the agents of everyone in this organization write to agents on beta and wake them. Sender: nexus-acme (${fingerprint(rotated.publicKey)}).`);
  assert.deepEqual(admittedNexusSender(node), { host: "nexus-acme", pubkey: cloud.publicKey });
  assert.equal(node.receive(forged, "nexus-acme"), "rejected:bad signature");
  f.n.respond = f.yes; // a new approval admits the new key and ends the old one
  assert.equal((await f.connect({ again: true })).ok, true);
  assert.deepEqual(admittedNexusSender(node), { host: "nexus-acme", pubkey: rotated.publicKey });
  assert.equal(node.receive(forged, "nexus-acme"), "accepted");
  assert.equal(node.receive(await f.mail(), "nexus-acme"), "rejected:bad signature", "the old key is no longer admitted");
  s = await open();
  assert.deepEqual(list(), [rotated.publicKey]);

  // Removal: one call, and both this computer and the relay refuse it from then on. Nobody is asked again by itself.
  assert.equal(removeNexusSender(node), true);
  assert.equal(removeNexusSender(node), false);
  assert.equal(admittedNexusSender(node), null);
  assert.equal(node.receive(await f.mail({ key: rotated }), "nexus-acme"), "rejected:host not paired");
  await open();
  assert.deepEqual(list(), []);
  assert.equal(push(await f.mail({ key: rotated }), rotated), "rejected:sender not accepted by target");
  const asked = f.uploads.length;
  assert.equal((await f.connect()).ok, false);
  assert.equal(f.uploads.length, asked);
  const fp = [fingerprint(cloud.publicKey), fingerprint(rotated.publicKey)];
  assert.deepEqual(audits(node, "nexus.sender.admitted").map((a) => a.key), fp);
  assert.deepEqual(audits(node, "nexus.sender.removed").map((a) => [a.key, a.reason]), [[fp[0], "replaced"], [fp[1], "removed"]]);
  assert.ok(audits(node, "nexus.sender.refused").length >= 5);
});

test("T1141: admitted mail stays cloud-delegated: no owner authority, never the same owner, not a peer, external rules as before", async (t) => {
  const f = setup(t), { node } = f;
  assert.equal((await f.connect()).ok, true);
  const row = (id: string) => node.store.db.prepare("SELECT * FROM messages WHERE id=?").get(id) as never;
  for (const kind of ["message", "task", "decision", "alert"] as const) {
    const e = await f.mail({ kind, subject: "cloud " + kind, body: "please act @bob" });
    assert.equal(e.meta.sender_verification, "cloud-delegated");
    assert.equal(node.receive(e, "nexus-acme"), "accepted", kind);
    const d = node.wakeDecision(row(e.id), "bob");
    assert.deepEqual([d.allowed, d.via], [false, null], d.reason);
    assert.match(d.reason, /cloud-delegated sender kimi-dev@nexus-acme is never treated as the same owner/);
    const pol = node.policyFor(row(e.id), "bob");
    assert.deepEqual([pol.level, pol.classes], ["ask", []], "it lands under the receiver's ask policy");
    assert.notEqual(node.authorityFor(row(e.id))?.ok, true, "no owner authority");
    assert.equal(externalExposure(JSON.parse((row(e.id) as { envelope: string }).envelope), Date.now()), null, "agent mail is not made outside content");
  }
  // Mail that claims more than cloud-delegated is refused: the admission never covers a lease or a plain host sender.
  assert.equal(node.receive(await f.mail({ sender_verification: "unverified" }), "nexus-acme"), "rejected:a Cleo Nexus sender sends cloud-delegated mail only");
  const plain = buildStatelessEnvelope("nexus-acme", { from: "kimi-dev@nexus-acme", to: ["bob@beta"], subject: "leased", body: "x" });
  const asLeased = await sealStatelessEnvelope({ ...plain, meta: { ...plain.meta, sender_verification: "leased" } }, node.encKey.publicKey, "nexus-acme", f.cloud);
  assert.equal(node.receive(asLeased, "nexus-acme"), "rejected:a Cleo Nexus sender sends cloud-delegated mail only");
  assert.equal(audits(node, "nexus.sender.refused").filter((a) => a.reason === "not cloud-delegated mail").length, 2);
  // Outside content it relays keeps its mark.
  const outside = await f.mail({ origin: "external", subject: "an issue comment" });
  assert.equal(node.receive(outside, "nexus-acme"), "accepted");
  assert.equal(externalExposure(JSON.parse((row(outside.id) as { envelope: string }).envelope), Date.now())?.how, "declared");
  assert.deepEqual(node.policyFor(row(outside.id), "bob").classes, []);
  // It is not a paired host, an owner device or the same owner, and nothing about pairing changed.
  assert.deepEqual([node.peers(), node.approvedPeer("nexus-acme"), node.hostKeys("nexus-acme")], [[], undefined, []]);
  const same = node.sameOwner("nexus-acme");
  assert.deepEqual([same.ok, same.ok ? "" : same.reason], [false, "nexus-acme is not a paired host"]);
  assert.equal(nexusSenderAdmitted(node, "nexus-evil", f.cloud.publicKey), false);
  assert.equal(nexusSenderAdmitted(node, "nexus-acme", generateKeyPair().publicKey), false);
  assert.equal(nexusSenderAdmitted(node, "nexus-acme", f.cloud.publicKey), true);
});
