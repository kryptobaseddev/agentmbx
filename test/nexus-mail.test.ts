// T1165: the phone fixture verifies the host request and the loopback relay verifies every hop and signed accept.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { generateEncKeyPair, openBody } from "../src/body-encryption.ts";
import { canonical, generateKeyPair, signData, type KeyPair } from "../src/crypto.ts";
import { signEncAd } from "../src/enc-ad.ts";
import { verifyEnvelope, type Envelope } from "../src/envelope.ts";
import { inboxJson } from "../src/cli-ops.ts";
import { flushOutbox, flushReceipts } from "../src/http.ts";
import { mailRelayUrl, nexusMailTick } from "../src/nexus-mail.ts";
import { HEARTBEAT_MS, nexusPresenceCheck, readNexusLink, removeNexusLink } from "../src/nexus-presence.ts";
import { admittedNexusSender, nexusMailStatus, removeNexusSender } from "../src/nexus-sender.ts";
import { formatFor, summaryLine } from "../src/node.ts";
import { call } from "../src/owner-approval-nexus.ts";
import { requestHash } from "../src/owner-approval.ts";
import { deliveryReceipts } from "../src/receipts.ts";
import { RelayCore, startRelayServer } from "../src/relay.ts";
import { relayTick } from "../src/relay-pace.ts";
import { relaySettle } from "../src/relay-v2.ts";
import { explainWake } from "../src/wake-explain.ts";
import { API, ENROLMENT, setup } from "./fixtures/nexus-sender.ts";

process.env.MBX_NO_DESKTOP = "1";
const project = "mail-0123456789abcdef01234567", host = "nexus-acme";
const origin = "https://relay.example.test", relay = origin + "/p/" + project;
const encode = (v: unknown) => Buffer.from(JSON.stringify(v)).toString("base64url");

/** Certainly sent after the last change of the name, whatever the two clocks say. */
const later = () => new Date(Date.now() + 360_000);

function world(t: TestContext) {
  const f = setup(t), { node, n } = f, api = f.deps.fetch!;
  const requests: string[] = [];
  let now = Date.now() + 1000;
  n.sender = { ...f.named(), relayBaseUrl: origin, mailRoute: project };
  const mint = (over: Record<string, unknown> = {}) => {
    const iat = Math.floor(now / 1000);
    return [encode({ typ: "grant_v1", alg: "EdDSA" }), encode({ iat, exp: iat + 3600, project_ids: [project],
      host_name: node.host, ed25519_pub: node.key.publicKey, ...over }), "private-signature"].join(".");
  };
  n.grant = () => Response.json({ data: { grant: mint() } });
  const seen: string[] = [];
  const w = { respond: (async () => new Response(null, { status: 503 })) as typeof fetch };
  const tick = async (ms = 0) => {
    now += ms;
    await nexusMailTick(node, { now: () => now, fetch: async (input, init) => {
      if (String(input).startsWith(API + "/")) return api(input, init);
      requests.push(String(input));
      seen.push(init?.redirect === "error" ? new Headers(init.headers).get("x-mbx-grant") ?? "missing" : "redirect allowed");
      return w.respond(input, init);
    } });
  };
  return { ...f, mint, tick, requests, seen, w, now: () => now, grants: () => f.calls.filter(x => x.endsWith("/mail-grant")).length };
}

test("only the exact secure mail route, this host and a one-day grant pass", async t => {
  const { tick, requests, grants, n, node, connect, mint, unsigned } = world(t);
  for (const base of ["http://relay.test", origin + "/extra", origin + "?x", origin + "#x", "https://user:pass@relay.test"])
    assert.equal(mailRelayUrl(base, project), null);
  for (const id of ["cleo", project.toUpperCase(), project.slice(1), project + "a", project + "/other"]) assert.equal(mailRelayUrl(origin, id), null);
  assert.equal(mailRelayUrl("http://127.0.0.1:1234", project), "http://127.0.0.1:1234/p/" + project);
  await tick();
  assert.equal(grants(), 0);
  assert.ok((await connect()).ok);
  n.grant = () => new Response(null, { status: 404 });
  await tick();
  await tick(HEARTBEAT_MS - 1);
  assert.equal(grants(), 1);
  for (const over of [{ project_ids: ["other"] }, { project_ids: [project, "extra"] }, { project_ids: [project, 1] },
    { host_name: "other" }, { host_name: undefined }, { ed25519_pub: generateKeyPair().publicKey },
    { exp: 0 }, { nbf: 4_000_000_000 }, { exp: 4_000_000_000 }]) {
    n.grant = () => Response.json({ data: { grant: mint(over) } });
    await tick(HEARTBEAT_MS);
  }
  assert.deepEqual([unsigned, requests, node.store.get("nexus.mail-grant")], [[], [], undefined]);
  n.grant = () => Response.json({ data: { grant: mint() } });
  await tick(HEARTBEAT_MS);
  assert.deepEqual(requests, [relay + "/v2/relay/info"]);
});

test("the host renews with a quarter left, never puts the grant in configuration or diagnostics, and stops when Nexus requires approval", async t => {
  const f = world(t), { node, n, tick, grants, seen, requests } = f;
  assert.ok((await f.connect()).ok);
  await tick();
  const first = node.store.get("nexus.mail-grant");
  assert.ok(first && seen[0] === first);
  await tick(2698_000);
  assert.equal(grants(), 1);
  await tick(3000);
  assert.equal(grants(), 2);
  assert.ok(seen.at(-1) === node.store.get("nexus.mail-grant") && seen.at(-1) !== first);
  assert.deepEqual(f.unsigned, []);
  const publicData = JSON.stringify([node.config, node.store.db.prepare("SELECT * FROM audit").all(),
    node.store.db.prepare("SELECT * FROM kv WHERE k<>'nexus.mail-grant'").all(), readFileSync(join(node.home, "nexus.json"), "utf8")]);
  assert.ok(!publicData.includes("private-signature"));
  n.grant = () => Response.json({ error: { details: { reason: "mail-approval-required" } } }, { status: 403 });
  const before = requests.length;
  await tick(2700_000);
  await tick(3600_000);
  assert.deepEqual([grants(), requests.length, admittedNexusSender(node), node.store.get("nexus.mail-grant")], [3, before, null, undefined]);
  assert.equal((await f.connect()).ok, false);
  assert.ok((await f.connect({ again: true })).ok);
  n.sender = Response.json({ error: { details: { reason: "host-revoked" } } }, { status: 401 });
  assert.equal((await f.connect()).ok, false);
  await tick(HEARTBEAT_MS);
  assert.deepEqual([grants(), requests.length, admittedNexusSender(node)], [3, before, null]);
});

test("only a bounded Nexus error reason accompanies the HTTP status", async t => {
  const f = world(t), link = readNexusLink(f.node.home)!;
  for (const [reason, padding, expected] of [
    ["host-signature-expired", "", "host-signature-expired"], ["host-revoked", "x".repeat(16 * 1024), undefined],
    ["host-revoked ", "", undefined], ["host_revoked", "", undefined], ["x".repeat(65), "", undefined],
  ] as const) {
    f.n.grant = () => Response.json({ error: { message: "private text" + padding, details: { reason } } }, { status: 401 });
    await assert.rejects(call(f.node, link, "GET", `/v1/host/enrolments/${ENROLMENT}/mail-grant`, undefined, f.now() + 10000, f.deps),
      (err: Error & { status?: number; reason?: string }) => {
        assert.deepEqual([err.message, err.status, err.reason], ["Nexus answered HTTP 401", 401, expected]);
        assert.doesNotMatch(JSON.stringify(err), /private text/);
        return true;
      });
  }
});

for (const [source, status] of [["relay", 401], ["relay", 403], ["mail-grant", 401], ["mail-sender", 403]] as const) {
  test(`${source} HTTP ${status} pauses only the grant until the next heartbeat`, async t => {
    const f = world(t), { node, n, tick, grants, requests } = f, org = await loopback(t, f);
    assert.ok((await f.connect()).ok);
    await tick();
    const first = node.store.get("nexus.mail-grant"), sender = admittedNexusSender(node), issue = n.grant, named = n.sender;
    assert.ok(first && sender);
    if (source === "mail-sender") {
      f.deps.now = f.now;
      n.sender = status;
      assert.equal((await f.connect()).ok, false);
    } else if (source === "mail-grant") {
      n.grant = () => new Response(null, { status });
      await tick(2700_000);
    } else {
      f.w.respond = async () => new Response(null, { status });
      await tick(30_000);
    }
    assert.deepEqual(admittedNexusSender(node), sender);
    assert.equal(node.store.get("nexus.mail-grant"), undefined);
    const message = (source === "relay" ? "The relay" : "Cleo Nexus") + " is refusing mail for this computer at the moment.";
    assert.equal(nexusMailStatus(node).detail, message);
    assert.equal(nexusPresenceCheck(node).label, message);
    assert.ok(explainWake(node, "bob", "kimi-dev@" + host).if_cloud_delegated?.reason.includes(message));
    const before = grants(), sent = requests.length;
    n.grant = issue;
    n.sender = named;
    f.w.respond = org.serve;
    org.send(await f.mail());
    await tick(HEARTBEAT_MS - 1);
    assert.deepEqual([grants(), requests.length], [before, sent]);
    assert.ok((await f.connect()).ok);
    await tick(1);
    assert.deepEqual([grants(), f.uploads.length, node.inbox("bob").length], [before + 1, 1, 1]);
    assert.ok(node.store.get("nexus.mail-grant") && node.store.get("nexus.mail-grant") !== first);
    assert.match(nexusMailStatus(node).detail, /Phone approval/);
    assert.notEqual(nexusPresenceCheck(node).label, message);
  });
}

test("unlink, off even during issuance, and a changed sender stop the old route", async t => {
  const f = world(t), { node, n, tick, connect, mint } = f;
  assert.ok((await connect()).ok);
  n.grant = () => { removeNexusSender(node); return Response.json({ data: { grant: mint() } }); };
  await tick();
  await tick(HEARTBEAT_MS);
  assert.deepEqual([f.requests.length, f.grants(), node.store.get("nexus.mail-grant")], [0, 1, undefined]);
  n.grant = () => Response.json({ data: { grant: mint() } });
  assert.ok((await connect({ again: true })).ok);
  await tick();
  assert.ok(node.store.get("nexus.mail-grant"));
  n.sender = { ...f.named(generateKeyPair().publicKey), relayBaseUrl: origin, mailRoute: project };
  n.respond = u => ({ status: "denied", proof: f.p.answer({ id: u.request.id, hash: requestHash(u.request) }, { decision: "deny" }) });
  assert.equal((await connect()).ok, false);
  await tick(HEARTBEAT_MS);
  assert.deepEqual([f.requests.length, f.grants(), node.store.get("nexus.mail-grant")], [1, 2, undefined]);
  n.sender = { ...f.named(), relayBaseUrl: origin, mailRoute: project };
  assert.ok((await connect()).ok);
  await tick();
  assert.ok(node.store.get("nexus.mail-grant"));
  removeNexusLink(node);
  await tick(HEARTBEAT_MS);
  assert.deepEqual([f.requests.length, f.grants(), node.store.get("nexus.mail-grant")], [2, 3, undefined]);
});

async function loopback(t: TestContext, f: ReturnType<typeof world>, name = f.node.host) {
  const core = new RelayCore(), server = await startRelayServer(core, 0, "127.0.0.1");
  t.after(() => new Promise<void>(resolve => server.close(() => resolve())));
  const url = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const enrol = (host: string, key: KeyPair) => {
    const pubkey = key.publicKey;
    core.enrol(host, pubkey, "", signData(key.privateKey, canonical({ v: 1, challenge: core.challenge(host, pubkey), host, pubkey, owner_fp: "" })));
  };
  enrol(name, f.node.key);
  enrol(host, f.cloud);
  const sender = core.store.getEnrolment(f.cloud.publicKey)!;
  const enc = generateEncKeyPair(), { ad, sig } = signEncAd(host, f.cloud, enc.publicKey);
  core.publishEncAdRecord(sender, ad, sig);
  const push = (kind: "envelope" | "receipt", id: string, value: unknown) => {
    const wire_b64 = Buffer.from(JSON.stringify(value)).toString("base64");
    assert.equal(core.pushItems(sender, [{ kind, item_id: id, targets: [{ host_pubkey: f.node.key.publicKey, wire_b64 }] }])[0].status, "accepted");
  };
  const send = (e: Envelope) => push("envelope", e.id, e);
  const pending = () => core.pullItems(f.cloud.publicKey).items;
  const serve: typeof fetch = async (input, init) => {
    const res = await fetch(String(input).replace(relay, url), init);
    if (!String(input).endsWith("/info")) return res;
    const info = await res.json() as { limits: { min_poll_ms: number } };
    info.limits.min_poll_ms = 30_000;
    return Response.json(info);
  };
  return { core, url, pending, enc, send, push, serve, enrol };
}

test("each relay can finish while the other is stalled. Only one idle poll per floor regardless of projects", async t => {
  const f = world(t), { node, tick } = f, org = await loopback(t, f), configured = await loopback(t, f);
  assert.ok((await f.connect()).ok);
  const slow = Promise.withResolvers<Response>();
  f.w.respond = () => slow.promise;
  const waiting = tick();
  const regular = await f.mail({ body: "configured" });
  configured.send(regular);
  const main = () => relayTick(node, configured.url, { now: f.now(), env: {} });
  await main();
  assert.equal(node.inbox("bob")[0]?.body, "configured");
  assert.equal(configured.core.pullItems(node.key.publicKey).items.length, 0);
  slow.resolve(new Response(null, { status: 503 }));
  await waiting;
  f.w.respond = org.serve;
  const delayed = Promise.withResolvers<Response>();
  const blocked = relayTick(node, configured.url, { now: f.now() + 60000, f: () => delayed.promise });
  org.send(await f.mail({ body: "organization" }));
  await tick(30_000);
  assert.equal(node.inbox("bob").length, 2);
  assert.equal(org.core.pullItems(node.key.publicKey).items.length, 0);
  delayed.resolve(new Response(null, { status: 503 }));
  await blocked;
  await tick(30_000);
  await tick(30_000);
  await main();
  for (const [box, parent] of [[configured, regular.id], [org, node.inbox("bob").find(m => m.id !== regular.id)!.id]] as const) {
    const receipts = box.pending().filter(x => x.kind === "receipt");
    assert.ok(receipts.length && receipts.every(x => x.item_id.startsWith("receipt:" + parent + ":")));
  }
  f.requests.length = 0;
  for (let i = 0; i < 50; i++) node.store.db.prepare("INSERT INTO identity_projects(name,project,first_seen,last_seen) VALUES ('bob',?,'','')").run("/repo/" + i);
  for (let i = 0; i < 45; i++) await tick(2000);
  assert.equal(f.requests.filter(x => x.endsWith("/info")).length, 3);
  assert.equal(f.requests.filter(x => x.includes("/items?")).length, 3);
  assert.ok(f.requests.every(x => x.startsWith(relay + "/")));
  assert.equal(f.grants(), 1);
});

test("mail and replies bypass LAN, seal for the approved sender, and settle only on its signed receipt for that address", async t => {
  const f = world(t), { node, tick } = f, org = await loopback(t, f), configured = await loopback(t, f);
  f.w.respond = org.serve;
  assert.ok((await f.connect()).ok);
  const parent = await f.mail({ project: "axiom", project_key: "real-id" });
  org.send(parent);
  org.send(await f.mail({ key: generateKeyPair() }));
  await tick();
  assert.equal(node.inbox("bob").length, 1);
  assert.equal(org.core.pullItems(node.key.publicKey).items.length, 0);
  assert.ok(node.store.db.prepare("SELECT 1 FROM relay_quarantine WHERE relay=?").get(relay));
  const draft = { from: "bob", to: [parent.from], subject: "mail", body: "a private response" };
  assert.throws(() => node.send({ ...draft, to: ["alice@nexus-other"] }), /No approved/);
  const reply = node.send({ ...draft, reply_to: parent.id.slice(0, 20), thread: "other", project: "wrong", project_key: "wrong" }).envelope;
  assert.deepEqual([reply.thread, reply.reply_to, reply.meta.project, reply.meta.project_key], [parent.thread, parent.id, "axiom", "real-id"]);
  const direct = node.send({ ...draft, project: "elsewhere" }).envelope;
  const status = () => deliveryReceipts(node, node.message(reply.id)!)[0].state;
  assert.equal(status(), "queued");
  await flushOutbox(node); await flushReceipts(node);
  assert.deepEqual(node.store.db.prepare("SELECT attempts FROM outbox").all().map(x => x.attempts), [0, 0]);
  await relayTick(node, configured.url, { now: f.now(), env: {} });
  assert.equal(configured.pending().length, 0);
  const wrong = signEncAd(host, generateKeyPair(), generateEncKeyPair().publicKey);
  f.w.respond = (input, init) => String(input).includes("/enc-key?")
    ? Promise.resolve(Response.json({ ad: wrong.ad, ad_sig: wrong.sig })) : org.serve(input, init);
  await tick(2000);
  assert.equal(status(), "queued");
  assert.ok(!org.pending().some(x => x.kind === "envelope"));
  f.w.respond = org.serve;
  await tick(30_000);
  assert.equal(status(), "handed-over");
  for (const msg of [reply, direct]) {
    const item = org.pending().find(x => x.item_id === msg.id)!;
    const wire = JSON.parse(Buffer.from(item.wire_b64, "base64").toString()) as Envelope;
    assert.ok(verifyEnvelope(wire, node.key.publicKey) && wire.enc && wire.body !== draft.body);
    assert.equal(openBody(wire.enc, org.enc.privateKey, wire.id), draft.body);
  }
  const receipt = (recipient: string, state: string, seq: number) => {
    const rec = { v: 1, type: "receipt", msg: reply.id, recipient, state, at: new Date().toISOString(), seq };
    org.push("receipt", `receipt:${reply.id}:${recipient}:${seq}`, { rec, sig: signData(f.cloud.privateKey, canonical(rec)) });
  };
  receipt("other@" + host, "acked", 1);
  await tick(30_000);
  assert.equal(status(), "handed-over");
  for (const [i, state] of ["delivered", "notified", "read", "acked"].entries()) {
    receipt(parent.from, state, i + 2);
    await tick(30_000);
    assert.equal(status(), state);
  }
  assert.equal(relaySettle(node).settled, 1);
  assert.ok(f.seen.every(x => x === node.store.get("nexus.mail-grant")));
  assert.equal(node.approvedPeer(host), undefined);
  node.addApprovedPeer({ host, pubkey: generateKeyPair().publicKey, owner_pubkey: null, addr: "unused" }, "fixture");
  assert.throws(() => node.send(draft), /Conflicting paired host/);
});

test("T1178: the name Nexus gave is used towards Nexus only, also beside a paired computer of that name; a new name starts over", async t => {
  const f = world(t), { node, n, tick, mint } = f, org = await loopback(t, f, "beta-2"), names: (string | null)[] = [];
  const called = (hostName: string) => {
    n.sender = { ...f.named(), relayBaseUrl: origin, mailRoute: project, hostName };
    n.grant = () => Response.json({ data: { grant: mint({ host_name: hostName }) } });
  };
  f.w.respond = (input, init) => { names.push(new Headers(init?.headers).get("x-mbx-host")); return org.serve(input, init); };
  node.addApprovedPeer({ host: "beta-2", pubkey: generateKeyPair().publicKey, owner_pubkey: null, addr: "unused" }, "fixture");
  called("beta-2");
  assert.ok((await f.connect()).ok);
  const parent = await f.mail({ to: ["bob@beta-2", "carol@beta"], body: "@bob@beta-2 please look", ts: later() }), other = await f.mail({ to: ["bob@beta"], body: "for the other beta" });
  org.send(parent);
  org.send(other);
  await tick();
  assert.deepEqual(node.inbox("bob").map(m => m.id), [parent.id], "Nexus means the other computer by our own name");
  assert.ok(node.wantsWake("bob", node.inbox("bob")[0]!));
  assert.deepEqual(deliveryReceipts(node, node.message(parent.id)!).map(r => r.address), ["bob@beta"]);
  // no reader sees an address of the paired computer: not in the inbox, the message or a list line
  const row = node.inbox("bob")[0]!, seen = ["bob@beta", "carol@beta (another computer in Cleo Nexus)"];
  assert.deepEqual(inboxJson(node, "bob", {})[0]!.to, seen);
  assert.ok(formatFor(node, row, "bob").includes(`  to: ${seen.join(", ")}  kind: `));
  assert.ok(summaryLine(row, undefined, node).includes(` → ${seen.join(",")}  [`));
  // Nexus gets no address of the paired computer either: under that name it would answer to us
  node.registerAgent("carol");
  const reply = node.send({ from: "bob", to: [parent.from, "bob@beta-2", "carol@beta"], subject: "mail", body: "answer for @bob@beta-2 and @carol@beta", reply_to: parent.id }).envelope;
  assert.deepEqual([reply.from, reply.sig?.host], ["bob@beta", "beta"], "the copy kept here has our own name");
  await tick(30_000);
  const wires = org.pending().map(x => JSON.parse(Buffer.from(x.wire_b64, "base64").toString()) as Envelope & { rec: { recipient: string } });
  const sent = wires.find(x => x.id === reply.id)!;
  assert.deepEqual([sent.to, sent.meta.mentions], [[parent.from, "carol@beta-2"], ["carol@beta-2"]]);
  assert.deepEqual([sent.from, sent.sig?.host, verifyEnvelope(sent, node.key.publicKey)], ["bob@beta-2", "beta-2", true]);
  const receipts = wires.filter(x => x.rec);
  assert.ok(receipts.length && receipts.every(x => x.rec.recipient === "bob@beta-2"));
  assert.deepEqual([...new Set(names)], ["beta-2"]);

  // the paired computer of that name is still the one we write to, and the one it writes as
  const lan = node.send({ from: "bob", to: ["bob@beta-2"], subject: "lan", body: "to the paired one" });
  assert.deepEqual([lan.local, lan.remote, lan.envelope.from], [[], ["beta-2"], "bob@beta"]);
  await tick(30_000);
  assert.ok(!org.pending().some(x => x.item_id === lan.envelope.id));

  // another name: no route, no mail and nothing signed under the old name until the phone says yes again
  const late = node.send({ from: "bob", to: [parent.from], subject: "late", body: "waits" }).envelope;
  // the relay hands out mail but takes none, so what we signed stays here
  f.w.respond = (input, init) => init?.method === "POST" && String(input).endsWith("/items") ? Promise.resolve(new Response(null, { status: 503 })) : org.serve(input, init);
  org.send(await f.mail({ to: ["bob@beta-2"], body: "one more" }));
  await tick(30_000);
  await tick(30_000);
  const kept = () => [node.store.db.prepare("SELECT count(*) n FROM relay_wire WHERE msg_id=?").get(late.id)!.n, node.store.db.prepare("SELECT count(*)>0 n FROM relay_receipt_wire").get()!.n];
  assert.deepEqual(kept(), [1, 1]);
  called("beta-3");
  n.respond = () => ({ status: "pending", proof: null });
  assert.equal((await f.connect()).ok, false);
  assert.deepEqual([admittedNexusSender(node), node.store.get("nexus.mail-route"), node.store.get("nexus.mail-grant")], [null, undefined, undefined]);
  assert.deepEqual(kept(), [0, 0], "nothing signed under the old name is left");
  assert.match(node.receive(await f.mail({ to: ["bob@beta-3"] }), host), /no phone approval/);
  n.respond = f.yes;
  assert.ok((await f.connect({ again: true })).ok);
  assert.deepEqual(f.uploads.map(u => u.request.action.params).map(p => "device" in p && p.device), ["beta-2", "beta-3", "beta-3"]);
  org.enrol("beta-3", node.key);
  names.length = 0;
  f.w.respond = (input, init) => { names.push(new Headers(init?.headers).get("x-mbx-host")); return org.serve(input, init); };
  await tick(HEARTBEAT_MS);
  await tick(30_000);
  const again = org.pending().find(x => x.item_id === late.id)!;
  assert.equal((JSON.parse(Buffer.from(again.wire_b64, "base64").toString()) as Envelope).from, "bob@beta-3");
  assert.deepEqual([...new Set(names)], ["beta-3"]);
});

test("T1178: a message keeps the addresses it came with when Nexus gives another name or none", async t => {
  const f = world(t), { node, n } = f, paired = "beta-2";
  node.addApprovedPeer({ host: paired, pubkey: generateKeyPair().publicKey, owner_pubkey: null, addr: "unused" }, "fixture");
  const came: { id: string; to: string[] }[] = [];
  const under = async (hostName: string | undefined, to: string[], shown: string[]) => {
    n.sender = { ...f.named(), relayBaseUrl: origin, mailRoute: project, hostName };
    assert.ok((await f.connect({ again: true })).ok);
    const mail = await f.mail({ to, body: `@${to[0]} please look`, ts: later() });
    assert.equal(node.receive(mail, host, relay), "accepted");
    came.push({ id: mail.id, to: shown });
    // every message so far, under whatever name it came
    for (const m of came) {
      const row = node.read(m.id, "bob");
      assert.deepEqual(inboxJson(node, "bob", {}).find(x => x.id === m.id)!.to, m.to);
      assert.ok(formatFor(node, row, "bob").includes(`  to: ${m.to.join(", ")}  kind: `));
      assert.ok(summaryLine(row, undefined, node).includes(` → ${m.to.join(",")}  [`));
      assert.ok(node.wantsWake("bob", row), "the mention still means bob here");
      assert.ok(!deliveryReceipts(node, node.message(m.id)!).some(r => r.address.endsWith("@" + paired)));
    }
  };
  const other = "carol@beta (another computer in Cleo Nexus)";
  await under(undefined, ["bob@beta"], ["bob@beta"]);
  await under(paired, ["bob@beta-2", "carol@beta"], ["bob@beta", other]);
  await under("beta-3", ["bob@beta-3", "carol@beta"], ["bob@beta", other]);
  await under(undefined, ["bob@beta"], ["bob@beta"]);
});

/** From now on Nexus calls this computer `hostName`, in its answers and in its grants. */
function calls(f: ReturnType<typeof world>, hostName: string) {
  f.n.sender = { ...f.named(), relayBaseUrl: origin, mailRoute: project, hostName };
  f.n.grant = () => Response.json({ data: { grant: f.mint({ host_name: hostName }) } });
}
const alerts = (f: ReturnType<typeof world>) => f.node.store.db.prepare("SELECT envelope FROM messages WHERE origin='local' ORDER BY rowid").all()
  .map(r => JSON.parse(String(r.envelope)) as Envelope).filter(e => e.from === "mbx@beta" && e.kind === "alert");

test("T1181: mail queued under a former name is refused and its sender told once; only mail that is certainly ours is delivered", async t => {
  const f = world(t), { node, tick } = f, org = await loopback(t, f, "beta-2");
  f.w.respond = org.serve;
  node.registerAgent("carol");
  calls(f, "beta-2");
  assert.ok((await f.connect()).ok);
  await tick();
  // sent before the change, collected after it
  const old = await f.mail({ to: ["bob@beta-2"], subject: "old name" });
  // beta-3 was another computer when this was sent, and is our name when it is read
  const swapped = await f.mail({ to: ["bob@beta-2", "carol@beta-3"], subject: "both names" });
  org.send(old);
  org.send(swapped);
  calls(f, "beta-3");
  assert.ok((await f.connect()).ok);
  org.enrol("beta-3", node.key);
  // sent after it: the former name is another computer now
  const fresh = await f.mail({ to: ["bob@beta-3", "carol@beta-2"], ts: later() });
  org.send(fresh);
  await tick(HEARTBEAT_MS);
  assert.deepEqual([node.inbox("bob").map(m => m.id), node.inbox("carol").length], [[fresh.id], 0]);
  assert.deepEqual([node.message(old.id), node.message(swapped.id)], [undefined, undefined], "nothing is stored without a mailbox");
  const told = alerts(f);
  assert.deepEqual(told.map(e => [e.to, e.subject]), [[[old.from], "Not delivered: old name"], [[swapped.from], "Not delivered: both names"]]);
  assert.ok(told[0]!.body.includes(old.id) && told[0]!.body.includes("<agent>@beta-3"));
  await tick(30_000);
  assert.ok(told.every(e => org.pending().some(x => x.item_id === e.id)), "the refusal reaches Nexus");
  // handed out again after a relay restore: refused again, told once
  assert.match(node.receive(old, host, relay), /^rejected:/);
  assert.equal(alerts(f).length, 2);

  // the former name comes back: mail for it alone was ours, mail that also names beta-3 may not be
  calls(f, "beta-2");
  assert.ok((await f.connect()).ok);
  assert.equal(node.receive(await f.mail({ to: ["bob@beta-2"] }), host, relay), "accepted");
  assert.match(node.receive(await f.mail({ to: ["bob@beta-2", "carol@beta-3"] }), host, relay), /^rejected:/);
  assert.match(node.receive(await f.mail({ to: ["bob@beta-2", "role:reviewer"] }), host, relay), /^rejected:/);
  assert.equal(node.receive(await f.mail({ to: ["bob@beta-2", "kimi@" + host] }), host, relay), "accepted", "a cloud agent is no computer");
  assert.equal(alerts(f).length, 4);
});

test("T1181: a grant refused because of a new name asks the phone under it; a refusal under the same name, an off or a no does not", async t => {
  const f = world(t), { node, n, tick } = f;
  const refuse = () => { n.grant = () => Response.json({ error: { details: { reason: "mail-approval-required" } } }, { status: 403 }); };
  const devices = () => f.uploads.map(u => (u.request.action.params as { device: string }).device);
  calls(f, "beta-2");
  assert.ok((await f.connect()).ok);
  calls(f, "beta-3");
  refuse(); // the mail pass hears of it before the heartbeat reads the name
  await tick();
  assert.equal(admittedNexusSender(node), null, "no approval survives");
  assert.ok((await f.connect()).ok);
  assert.deepEqual(devices(), ["beta-2", "beta-3"]);
  // the same name: the owner ended it, and a later name changes nothing
  await tick(HEARTBEAT_MS);
  assert.equal(admittedNexusSender(node), null);
  assert.equal((await f.connect()).ok, false);
  calls(f, "beta-4");
  assert.equal((await f.connect()).ok, false);
  assert.equal(devices().length, 2);
  // a person turned it off after the refusal
  assert.ok((await f.connect({ again: true })).ok);
  calls(f, "beta-5");
  refuse();
  await tick(HEARTBEAT_MS);
  removeNexusSender(node);
  assert.equal((await f.connect()).ok, false);
  assert.equal(devices().length, 3);
  // a no to the new question stays a no
  assert.ok((await f.connect({ again: true })).ok);
  calls(f, "beta-6");
  refuse();
  await tick(HEARTBEAT_MS);
  n.respond = u => ({ status: "denied", proof: f.p.answer({ id: u.request.id, hash: requestHash(u.request) }, { decision: "deny" }) });
  assert.equal((await f.connect()).ok, false);
  calls(f, "beta-7");
  n.respond = f.yes;
  assert.equal((await f.connect()).ok, false);
  assert.deepEqual(devices(), ["beta-2", "beta-3", "beta-4", "beta-5", "beta-6"]);
});

test("T1181: a message the relay took without its answer arriving ends with one notice after a new name, not in a conflict", async t => {
  const f = world(t), { node, tick } = f, org = await loopback(t, f, "beta-2");
  calls(f, "beta-2");
  assert.ok((await f.connect()).ok);
  const lost = node.send({ from: "bob", to: ["kimi@" + host], subject: "lost answer", body: "one" }).envelope;
  f.w.respond = async (input, init) => {
    const res = await org.serve(input, init);
    return init?.method === "POST" && String(input).endsWith("/items") ? new Response(null, { status: 503 }) : res;
  };
  await tick();
  const copies = () => org.pending().filter(x => x.item_id === lost.id).map(x => (JSON.parse(Buffer.from(x.wire_b64, "base64").toString()) as Envelope).from);
  const queued = () => node.store.db.prepare("SELECT count(*) n FROM outbox WHERE msg_id=?").get(lost.id)!.n;
  assert.deepEqual([copies(), queued()], [["bob@beta-2"], 1]);
  calls(f, "beta-3");
  assert.ok((await f.connect()).ok);
  org.enrol("beta-3", node.key);
  f.w.respond = org.serve;
  // a relay lease is signed over our own addresses, so it does not go along under another name
  const leased = node.send({ from: "bob", to: ["kimi@" + host], subject: "leased", body: "two" }).envelope;
  node.store.db.prepare("UPDATE messages SET envelope=json_set(envelope,'$.meta.relay_lease',json('{\"v\":1}')) WHERE id=?").run(leased.id);
  await tick(HEARTBEAT_MS);
  await tick(30_000);
  assert.deepEqual([copies(), queued()], [["bob@beta-2"], 0], "the copy that went out stays the only one");
  const told = alerts(f);
  assert.deepEqual(told.map(e => [e.to, e.subject]), [[["bob"], `Unconfirmed to ${host}: lost answer`]]);
  assert.ok(told[0]!.body.includes(lost.id));
  const wire = JSON.parse(Buffer.from(org.pending().find(x => x.item_id === leased.id)!.wire_b64, "base64").toString()) as Envelope;
  assert.deepEqual([wire.from, "relay_lease" in wire.meta, verifyEnvelope(wire, node.key.publicKey)], ["bob@beta-3", false, true]);
});
