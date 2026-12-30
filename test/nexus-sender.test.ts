// T1141: the Cleo Nexus sender of this computer's own account is admitted by one yes on the owner's phone. A stand-in
// Nexus (a fake fetch) names the sender, a software passkey answers, and a relay on loopback carries the mail.
import { test } from "node:test";
import assert from "node:assert/strict";
import type { AddressInfo } from "node:net";
import { canonical, fingerprint, generateKeyPair, sha256, signData, verifyData } from "../src/crypto.ts";
import { externalExposure, type Envelope } from "../src/envelope.ts";
import { admittedNexusSender, nexusMailStatus, nexusSenderAdmitted, NEXUS_UPDATING, removeNexusSender } from "../src/nexus-sender.ts";
import { nexusStatus, readNexusLink, writeNexusLink } from "../src/nexus-presence.ts";
import type { MbxNode } from "../src/node.ts";
import { applyApproval, approvalSummary, createApproval, requestHash, toB64u, type ApprovalAction, type ApprovalRequest } from "../src/owner-approval.ts";
import { createOwnerKey } from "../src/owner.ts";
import { buildStatelessEnvelope, sealStatelessEnvelope } from "../src/relay-stateless.ts";
import { RelayCore, startRelayServer } from "../src/relay.ts";
import { relayOpen, relayReceive } from "../src/relay-v2.ts";
import { ENROLMENT, ROUTE, setup } from "./fixtures/nexus-sender.ts";
import { phone, SITE } from "./fixtures/phone.ts";

process.env.MBX_NO_DESKTOP = "1"; // delivered mail must not raise a desktop notification from a test
const audits = (n: MbxNode, event: string) => (n.store.db.prepare("SELECT detail FROM audit WHERE event=? ORDER BY rowid").all(event) as { detail: string }[]).map((r) => JSON.parse(r.detail) as Record<string, unknown>);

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

test("T1141: a no, no answer in time, or an answer this computer cannot verify admits nothing and is not asked again at once", async (t) => {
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
    assert.match(f.node.receive(await f.mail(), "nexus-acme"), /rejected:.*phone approval.*agentmbx nexus mail ask/, what);
    assert.equal(audits(f.node, "nexus.sender.not_admitted").length, 1, what);
    f.n.respond = f.yes; // even if the phone would now say yes
    const second = await f.connect();
    assert.match((second as { reason: string }).reason, what === "the owner says no" ? /already asked about nexus-acme .* not asked again by itself/ : /already asked about nexus-acme .* asked again a day after that/, what);
    assert.deepEqual([f.uploads.length, admittedNexusSender(f.node)], [1, null], what);
    assert.equal((await f.connect({ again: true })).ok, true, what + ": a person asks again");
    assert.equal(f.uploads.length, 2, what);
  }
});

const DAY = 86_400_000;
const noOwner = (t: { after: (f: () => unknown) => void }) => setup(t, undefined, undefined, false);

test("T1176: a computer without an owner key asks the phone under its own key, and the yes admits the sender and nothing more", async (t) => {
  const f = noOwner(t), { node } = f;
  assert.equal(node.ownerPub, null);
  assert.doesNotMatch(nexusMailStatus(node).detail, /owner key/);
  assert.equal((await f.connect()).ok, true);
  const { request, sig } = f.uploads[0]!, own = toB64u(node.key.publicKey);
  assert.deepEqual([request.owner_key, request.executor_key], [own, own]);
  assert.ok(verifyData(node.key.publicKey, Buffer.from(requestHash(request), "hex"), Buffer.from(sig, "base64url").toString("base64")));
  const e = await f.mail();
  assert.equal(node.receive(e, "nexus-acme"), "accepted");
  const row = node.store.db.prepare("SELECT * FROM messages WHERE id=?").get(e.id) as never;
  assert.deepEqual([node.wakeDecision(row, "bob").via, node.policyFor(row, "bob").level, node.policyFor(row, "bob").classes], ["nexus", "ask", []]);
  assert.equal(node.ownerPub, null, "no owner key was made");
});

test("T1176: without an owner key a changed, foreign or repeated answer admits nothing", async (t) => {
  const answered = (u: { request: ApprovalRequest }) => ({ id: u.request.id, hash: requestHash(u.request) });
  const cases: [string, (f: ReturnType<typeof setup>) => void, RegExp][] = [
    ["changed after it was signed", (f) => { f.n.respond = (u) => { const no = f.p.answer(answered(u), { decision: "deny" }); return { status: "approved", proof: { ...no, answer: { ...no.answer, decision: "approve" } } }; }; }, /^signed something else$/],
    ["another person's passkey", (f) => { f.n.respond = (u) => ({ status: "approved", proof: phone().answer(answered(u)) }); }, /^wrong passkey$/],
    ["another account", (f) => { f.n.respond = (u) => { f.n.account = "acct-2"; return f.yes(u); }; }, /^the owner's policy could not be synced$|^expired$/],
  ];
  for (const [what, arrange, reason] of cases) {
    const f = noOwner(t);
    f.node.store.set(`nexus.approval.account:${ENROLMENT}`, "acct-1");
    arrange(f);
    const r = await f.connect();
    assert.equal(r.ok, false, what);
    assert.match((r as { reason: string }).reason, reason, what);
    assert.equal(admittedNexusSender(f.node), null, what);
  }
  // The yes to one request answers no other one, runs once, and is good on no other computer.
  const f = noOwner(t);
  assert.equal((await f.connect()).ok, true);
  const first = f.p.answer(answered(f.uploads[0]!)), own = f.node.key.publicKey;
  removeNexusSender(f.node);
  f.n.respond = () => ({ status: "approved", proof: first });
  assert.deepEqual(await f.connect({ again: true }), { ok: false, reason: "the answer does not match the request" });
  const apply = (raw: unknown, key = own) => applyApproval(f.node.store, raw, { ownerKey: key, executorKey: key, site: SITE, approvers: async () => [f.p.approver] }, () => assert.fail("must not run"));
  assert.deepEqual(await apply(first), { ok: false, reason: "already used" });
  assert.deepEqual(await apply(f.p.answer(answered(f.uploads[1]!)), generateKeyPair().publicKey), { ok: false, reason: "made for another host or owner" });
  assert.equal(admittedNexusSender(f.node), null);
});

test("T1176: a request nobody answered is made again after a day, once a day, and a passkey added later answers it", async (t) => {
  const f = noOwner(t), wait = (ms: number) => f.deps.sleep!(ms);
  f.n.respond = () => ({ status: "pending", proof: null });
  assert.deepEqual(await f.connect(), { ok: false, reason: "expired" });
  await wait(DAY - 60_000);
  assert.match(((await f.connect()) as { reason: string }).reason, /asked again a day after that/);
  assert.equal(f.uploads.length, 1);
  await wait(60_000);
  assert.deepEqual(await f.connect(), { ok: false, reason: "expired" });
  assert.equal((await f.connect()).ok, false);
  assert.equal(f.uploads.length, 2, "one request a day");
  assert.notEqual(f.uploads[1]!.request.id, f.uploads[0]!.request.id);
  await wait(DAY);
  const late = phone("phone-2"); // the owner sets up approvals on a phone only now
  Object.assign(f.p.approver, late.approver);
  f.n.respond = (u) => ({ status: "approved", proof: late.answer({ id: u.request.id, hash: requestHash(u.request) }) });
  assert.equal((await f.connect()).ok, true);
  assert.equal(f.uploads.length, 3);
});

test("T1176: after seven requests without an answer the phone is left alone until a new passkey, a new link or a person starts it again", async (t) => {
  const f = noOwner(t), day = async () => { await f.deps.sleep!(DAY); return f.connect(); };
  const silent = async (from: number) => {
    for (let i = from; i <= 7; i++) await day();
    const n = f.uploads.length;
    for (let i = 0; i < 3; i++) assert.match(((await day()) as { reason: string }).reason, /did not answer 7 requests/);
    assert.equal(f.uploads.length, n, "nobody is asked any more");
    assert.match(nexusMailStatus(f.node).detail, /asked 7 times .* agentmbx nexus mail ask/);
    return n;
  };
  f.n.respond = () => ({ status: "pending", proof: null });
  await f.connect();
  assert.equal(await silent(2), 7);
  Object.assign(f.p.approver, phone("phone-2").approver); // a passkey made later
  assert.deepEqual(await day(), { ok: false, reason: "expired" });
  assert.equal(await silent(2), 14, "it is asked seven times again");
  writeNexusLink(f.node.home, ENROLMENT, "https://nexus.example.test", new Date(f.deps.now!())); // signed in again
  await day();
  assert.equal(await silent(2), 21);
  assert.equal((await f.connect({ again: true })).ok, false); // a person asks
  assert.equal(await silent(2), 28);
  // A passkey made after the seventh request, but before the daily look that would have stopped, counts as new too.
  await f.connect({ again: true });
  for (let i = 2; i <= 7; i++) await day();
  assert.equal(f.uploads.length, 35);
  const late = phone("phone-3");
  Object.assign(f.p.approver, late.approver);
  f.n.respond = (u) => ({ status: "approved", proof: late.answer({ id: u.request.id, hash: requestHash(u.request) }) });
  assert.equal((await day()).ok, true);
  assert.equal(f.uploads.length, 36);
});

test("T1176: a passkey list that cannot be read is unknown, not empty: the seventh request waits for it and goes out once", async (t) => {
  const f = noOwner(t), day = async () => { await f.deps.sleep!(DAY); return f.connect(); };
  f.n.respond = () => ({ status: "pending", proof: null });
  await f.connect();
  for (let i = 2; i <= 6; i++) await day();
  const kept = f.node.store.get("nexus.mail-asks");
  f.n.approversDown = true;
  for (let i = 0; i < 2; i++) assert.match(((await day()) as { reason: string }).reason, /HTTP 503/);
  assert.deepEqual([f.uploads.length, f.node.store.get("nexus.mail-asks")], [6, kept], "nothing sent, nothing kept");
  f.n.approversDown = false;
  assert.deepEqual(await f.connect(), { ok: false, reason: "expired" });
  assert.equal(f.uploads.length, 7);
  for (let i = 0; i < 9; i++) {
    f.n.approversDown = i === 1; // also a failed look during the silence changes nothing
    assert.match(((await day()) as { reason: string }).reason, i === 1 ? /HTTP 503/ : /did not answer 7 requests/);
  }
  assert.equal(f.uploads.length, 7, "the same passkey is not taken for a new one");
  Object.assign(f.p.approver, phone("phone-2").approver);
  assert.deepEqual(await day(), { ok: false, reason: "expired" });
  assert.equal(f.uploads.length, 8);
});

test("T1176: a yes still counts when an owner key was made while the request waited and AgentMBX restarted", async (t) => {
  const f = noOwner(t), { sleep } = f.deps;
  f.n.respond = () => ({ status: "pending", proof: null });
  f.deps.sleep = async () => { throw new Error("stopped"); };
  await assert.rejects(f.connect(), /stopped/);
  createOwnerKey(f.node.home, "test-only-passphrase");
  assert.ok(f.node.ownerPub);
  Object.assign(f.deps, { sleep });
  f.n.respond = f.yes;
  assert.equal((await f.connect()).ok, true);
  assert.equal(f.uploads.length, 1, "nobody is asked twice");
  assert.equal(f.uploads[0]!.request.owner_key, toB64u(f.node.key.publicKey));
});

test("T1176: after a no, also one that could not be checked, or after off, a later day asks nobody", async (t) => {
  const deny = (p: ReturnType<typeof phone>) => (u: { request: ApprovalRequest }) => ({ status: "denied", proof: p.answer({ id: u.request.id, hash: requestHash(u.request) }, { decision: "deny" }) as unknown });
  for (const [what, respond] of [["a no", (f: ReturnType<typeof setup>) => deny(f.p)], ["a no from an unknown passkey", () => deny(phone())], ["a no without proof", () => () => ({ status: "denied", proof: null })]] as const) {
    const f = noOwner(t);
    f.n.respond = respond(f);
    assert.equal((await f.connect()).ok, false, what);
    await f.deps.sleep!(3 * DAY);
    f.n.respond = f.yes;
    assert.match(((await f.connect()) as { reason: string }).reason, /not asked again by itself/, what);
    assert.deepEqual([f.uploads.length, admittedNexusSender(f.node)], [1, null], what);
  }
  const f = noOwner(t);
  f.n.respond = () => ({ status: "pending", proof: null });
  await f.connect();
  removeNexusSender(f.node); // agentmbx nexus mail off
  await f.deps.sleep!(3 * DAY);
  assert.equal((await f.connect()).ok, false);
  assert.equal(f.uploads.length, 1);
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
  assert.match(push(await f.mail()), /rejected:.*not listed.*agentmbx nexus mail ask/);
  assert.match(node.receive(await f.mail(), "nexus-acme"), /rejected:.*phone approval.*agentmbx nexus mail ask/, "and this computer refuses it too");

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
  assert.match((node.store.db.prepare("SELECT reason FROM relay_quarantine WHERE item_id=?").get(evil.id) as { reason: string }).reason, /rejected:.*phone approval.*nexus-evil/);
  // A changed key: the relay does not take it, and this computer refuses the approved name signed by it.
  const rotated = generateKeyPair(), forged = await f.mail({ key: rotated });
  enrol("nexus-acme-2", rotated);
  assert.match(push(forged, rotated), /rejected:.*not listed.*agentmbx nexus mail ask/);
  assert.match(node.receive(forged, "nexus-acme"), /rejected:.*signature.*agentmbx nexus mail ask/);
  assert.equal(node.inbox("bob").length, 1);
  assert.deepEqual(audits(node, "nexus.sender.refused").map((a) => [a.host, a.msg, a.reason]).slice(-2), [
    ["nexus-evil", evil.id, "this sender is not admitted on this computer"], ["nexus-acme", forged.id, "signed by another key than the admitted one"]]);

  // Nexus now names the changed key: it stays refused until the owner approves it. A no keeps the old sender.
  f.n.sender = f.named(rotated.publicKey);
  f.n.respond = (u) => ({ status: "denied", proof: f.p.answer({ id: u.request.id, hash: requestHash(u.request) }, { decision: "deny" }) });
  assert.deepEqual(await f.connect(), { ok: false, reason: "denied by the owner" });
  assert.equal(f.uploads.at(-1)!.request.summary, `Let the agents of everyone in this organization write to agents on beta and wake them. Sender: nexus-acme (${fingerprint(rotated.publicKey)}).`);
  assert.deepEqual(admittedNexusSender(node), { host: "nexus-acme", pubkey: cloud.publicKey });
  assert.match(node.receive(forged, "nexus-acme"), /rejected:.*signature.*agentmbx nexus mail ask/);
  f.n.respond = f.yes; // a new approval admits the new key and ends the old one
  assert.equal((await f.connect({ again: true })).ok, true);
  assert.deepEqual(admittedNexusSender(node), { host: "nexus-acme", pubkey: rotated.publicKey });
  assert.equal(node.receive(forged, "nexus-acme"), "accepted");
  assert.match(node.receive(await f.mail(), "nexus-acme"), /rejected:.*signature.*agentmbx nexus mail ask/, "the old key is no longer admitted");
  s = await open();
  assert.deepEqual(list(), [rotated.publicKey]);

  // Removal: one call, and both this computer and the relay refuse it from then on. Nobody is asked again by itself.
  assert.equal(removeNexusSender(node), true);
  assert.equal(removeNexusSender(node), false);
  assert.equal(admittedNexusSender(node), null);
  assert.match(node.receive(await f.mail({ key: rotated }), "nexus-acme"), /rejected:.*phone approval.*agentmbx nexus mail ask/);
  await open();
  assert.deepEqual(list(), []);
  assert.match(push(await f.mail({ key: rotated }), rotated), /rejected:.*not listed.*agentmbx nexus mail ask/);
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
    assert.deepEqual([d.allowed, d.via], [true, "nexus"], d.reason);
    assert.match(d.reason, /grants no other authority/);
    const pol = node.policyFor(row(e.id), "bob");
    assert.deepEqual([pol.level, pol.classes], ["ask", []], "it lands under the receiver's ask policy");
    assert.notEqual(node.authorityFor(row(e.id))?.ok, true, "no owner authority");
    assert.equal(externalExposure(JSON.parse((row(e.id) as { envelope: string }).envelope), Date.now()), null, "agent mail is not made outside content");
  }
  // Mail that claims more than cloud-delegated is refused: the admission never covers a lease or a plain host sender.
  assert.match(node.receive(await f.mail({ sender_verification: "unverified" }), "nexus-acme"), /rejected:.*Resend as cloud-delegated mail/);
  const plain = buildStatelessEnvelope("nexus-acme", { from: "kimi-dev@nexus-acme", to: ["bob@beta"], subject: "leased", body: "x" });
  const asLeased = await sealStatelessEnvelope({ ...plain, meta: { ...plain.meta, sender_verification: "leased" } }, node.encKey.publicKey, "nexus-acme", f.cloud);
  assert.match(node.receive(asLeased, "nexus-acme"), /rejected:.*Resend as cloud-delegated mail/);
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

test("T1178: the phone is asked under the name Nexus gave; without one, or with our own, everything is as before", async (t) => {
  const f = setup(t), { node, n } = f, devices = () => f.uploads.map((u) => (u.request.action.params as { device: string }).device);
  assert.ok((await f.connect()).ok);
  n.sender = { ...f.named(), hostName: "beta" };
  assert.deepEqual([(await f.connect()).ok, devices(), nexusStatus(node).nexus_host_name], [true, ["beta"], null]);
  for (const hostName of ["nexus-acme", "Beta 2", "", 7]) {
    n.sender = { ...f.named(), hostName };
    const r = await f.connect();
    assert.match(r.ok ? "" : r.reason, /a name that cannot be used/);
    assert.equal(admittedNexusSender(node), null, "Nexus no longer calls us by the approved name");
  }
  assert.deepEqual(devices(), ["beta"], "and nobody is asked about an unusable one");
  n.sender = { ...f.named(), hostName: "beta" };
  assert.ok((await f.connect()).ok);
  // a new name ends the approval at once, also when the phone does not answer
  n.sender = { ...f.named(), hostName: "beta-2" };
  n.respond = () => ({ status: "pending", proof: null });
  assert.equal((await f.connect()).ok, false);
  assert.deepEqual([admittedNexusSender(node), devices(), nexusStatus(node).nexus_host_name, nexusStatus(node).host_name], [null, ["beta", "beta", "beta-2"], "beta-2", "beta"]);
  const { request } = f.uploads[2]!;
  assert.deepEqual([request.scope.device, request.requester.host], ["beta-2", "beta-2"]);
  assert.match(request.summary, /agents on beta-2 and wake them/);
  n.respond = f.yes;
  assert.ok((await f.connect({ again: true })).ok);
  assert.match(nexusMailStatus(node).detail, /Cleo Nexus calls this computer beta-2\.$/);
  assert.deepEqual([await f.connect(), devices().length], [{ ok: true, sender: { host: "nexus-acme", pubkey: f.cloud.publicKey }, already: true }, 4]);
  // back to our own name: the first approval does not come back
  n.sender = f.named();
  n.respond = () => ({ status: "pending", proof: null });
  assert.equal((await f.connect()).ok, false);
  assert.deepEqual([admittedNexusSender(node), devices().at(-1), nexusStatus(node).nexus_host_name], [null, "beta", null]);
  // a no holds for every name, until a person asks again
  n.sender = { ...f.named(), hostName: "beta-3" };
  n.respond = (u) => ({ status: "denied", proof: f.p.answer({ id: u.request.id, hash: requestHash(u.request) }, { decision: "deny" }) });
  assert.equal((await f.connect()).ok, false);
  assert.equal(devices().length, 6);
  n.respond = f.yes;
  for (const hostName of ["beta-4", undefined, "beta-3"]) {
    n.sender = { ...f.named(), hostName };
    const r = await f.connect();
    assert.match(r.ok ? "" : r.reason, /not asked again by itself/);
  }
  assert.deepEqual([devices().length, admittedNexusSender(node)], [6, null]);
  assert.ok((await f.connect({ again: true })).ok);
});

test("T1178: new names do not start the seven requests without an answer over", async (t) => {
  const f = setup(t);
  f.n.respond = () => ({ status: "pending", proof: null });
  for (let i = 1; i <= 9; i++) {
    f.n.sender = { ...f.named(), hostName: `beta-${i}` };
    assert.equal((await f.connect()).ok, false);
  }
  assert.equal(f.uploads.length, 7);
});

test("T1181: a request that waits on the phone while AgentMBX is updated counts under the same name and never under another", async (t) => {
  for (const hostName of ["beta", "beta-2"]) {
    const f = setup(t), { sleep } = f.deps;
    f.n.respond = () => ({ status: "pending", proof: null });
    f.deps.sleep = async () => { throw new Error("stopped"); };
    await assert.rejects(f.connect(), /stopped/);
    const first = f.uploads[0]!.request.id;
    assert.equal(f.node.store.get("nexus.mail-pending"), `${first}:${JSON.stringify([readNexusLink(f.node.home), null, null])}`, "as versions before T1178 kept it");
    // the updated version reads the name; meanwhile the owner said yes to the first request
    Object.assign(f.deps, { sleep });
    f.n.sender = { ...f.named(), hostName };
    f.n.respond = (u) => u.request.id === first ? f.yes(u) : { status: "pending", proof: null };
    const same = hostName === "beta";
    assert.equal((await f.connect()).ok, same);
    assert.equal(!!admittedNexusSender(f.node), same);
    assert.deepEqual(f.uploads.map((u) => (u.request.action.params as { device: string }).device), same ? ["beta"] : ["beta", "beta-2"]);
    if (same) continue;
    assert.equal((await f.connect()).ok, false);
    assert.equal(f.uploads.length, 2, "one new question, not one a heartbeat");
  }
});
