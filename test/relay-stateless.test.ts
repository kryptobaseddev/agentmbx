// agentmbx/relay (P0 stateless relay client), R9 cloud-delegated senders, P1a signed metadata and P1b cloud broadcasts.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";
import { canonical, generateKeyPair, signData } from "../src/crypto.ts";
import { generateEncKeyPair } from "../src/body-encryption.ts";
import { checkMetadata, checkShape, verifyEnvelope, type Envelope, MAX_METADATA_BYTES } from "../src/envelope.ts";
import { MbxNode } from "../src/node.ts";
import { noteProject } from "../src/registry.ts";
import { setSessionPresence } from "../src/presence.ts";
import {
  createStatelessRelayClient, normalizeOutboundKind, signRelayRequest, relayRequestPayload, ed25519KeyPair, x25519KeyPair,
  buildStatelessEnvelope, checkRecipient, relayBase, RelayError, type CostFooterMetadata, type PulledItem,
} from "../src/relay-stateless.ts";
import { fakeRelay, canonical as cfCanonical, verifyData as cfVerify } from "./helpers/fake-relay-cf.ts";

const PROJECT = "vida";
const footer: CostFooterMetadata = { runtime: "durable-agent", model: "kimi-k2", sandbox_hours: 0.25, input_tokens: 1200, output_tokens: 340, cached_tokens: 800, wall_sec: 61.5, cost_usd: 0.0123, trace_id: "tr_01J0ABC" };

function cloud(extra: { grant?: string } = {}) {
  const host = "nexus-acme", hostKey = generateKeyPair(), encKey = generateEncKeyPair(), relayKey = generateKeyPair();
  const peers = [1, 2, 3].map((i) => ({ host: "peer" + i, key: generateKeyPair(), enc: generateEncKeyPair() }));
  const enrolled: Record<string, string> = Object.fromEntries(peers.map((p) => [p.key.publicKey, p.host]));
  if (!extra.grant) enrolled[hostKey.publicKey] = host;
  const relay = fakeRelay({ project: PROJECT, relayKey, enrolled, grants: extra.grant ? { [extra.grant]: { ed25519_pub: hostKey.publicKey, host_name: host } } : {} });
  const client = createStatelessRelayClient({ relayUrl: "https://relay.example.dev", project: PROJECT, host, hostKey, encKey, grant: extra.grant, fetch: relay.fetch, relayPubkey: relayKey.publicKey });
  const peerClient = (i: number) => createStatelessRelayClient({ relayUrl: "https://relay.example.dev/p/" + PROJECT + "/", project: PROJECT, host: peers[i]!.host, hostKey: peers[i]!.key, encKey: peers[i]!.enc, fetch: relay.fetch, relayPubkey: relayKey.publicKey });
  return { host, hostKey, encKey, relayKey, peers, relay, client, peerClient };
}

// ---- R9 + P1a: envelope shape ------------------------------------------------------------------------------------------------
test("R9: checkShape accepts sender_verification cloud-delegated beside unverified/leased and still refuses anything else", () => {
  const e = buildStatelessEnvelope("nexus-acme", { from: "kimi-dev@nexus-acme", to: ["worker@beta"], subject: "hi", body: "hello" });
  assert.equal(e.meta.sender_verification, "cloud-delegated", "stateless sends default to cloud-delegated");
  assert.equal(checkShape(e), null);
  for (const sv of ["unverified", "leased", "cloud-delegated"]) assert.equal(checkShape({ ...e, meta: { ...e.meta, sender_verification: sv } }), null, sv);
  for (const sv of ["relay-leased", "grant", "owner", "", 1, null]) assert.equal(checkShape({ ...e, meta: { ...e.meta, sender_verification: sv } }), "bad sender verification", String(sv));
  assert.throws(() => buildStatelessEnvelope("nexus-acme", { from: "kimi-dev@nexus-acme", to: ["worker@beta"], subject: "s", body: "b", sender_verification: "leased" }), /no identity lease/);
});

test("P1a: metadata accepts a cost footer and plain JSON; refuses >4096 bytes, depth >4, >64 keys, arrays, null and non-JSON values", () => {
  assert.equal(checkMetadata(footer), null);
  assert.equal(checkMetadata({}), null);
  assert.equal(checkMetadata({ a: { b: { c: { d: 1, e: "x" } } }, f: [1, [2, { g: null, h: true }]] }), null, "depth 4 with leaf values");
  assert.equal(checkMetadata(Object.fromEntries(Array.from({ length: 64 }, (_, i) => ["k" + i, i]))), null, "exactly 64 keys");
  // the byte cap counts canonical JSON: {"x":"..."} is 8 bytes of framing
  assert.equal(checkMetadata({ x: "a".repeat(MAX_METADATA_BYTES - 8) }), null, "exactly 4096 bytes");
  assert.match(checkMetadata({ x: "a".repeat(MAX_METADATA_BYTES - 7) })!, /over 4096 bytes/);
  assert.match(checkMetadata({ x: "é".repeat(2045) })!, /over 4096 bytes/, "bytes, not characters");
  assert.match(checkMetadata({ a: { b: { c: { d: { e: 1 } } } } })!, /deeper than 4/);
  assert.match(checkMetadata({ a: { b: { c: [[1]] } } })!, /deeper than 4/, "arrays count as a level");
  assert.match(checkMetadata(Object.fromEntries(Array.from({ length: 65 }, (_, i) => ["k" + i, i])))!, /more than 64 keys/);
  assert.match(checkMetadata({ a: Object.fromEntries(Array.from({ length: 40 }, (_, i) => ["k" + i, i])), b: Object.fromEntries(Array.from({ length: 24 }, (_, i) => ["j" + i, i])) })!, /more than 64 keys/, "keys count across nesting");
  for (const bad of [null, [], [1], "x", 1, true, new Date(), new Map()]) assert.match(checkMetadata(bad)!, /plain JSON object/, String(bad));
  for (const v of [undefined, () => 1, Number.NaN, Number.POSITIVE_INFINITY, -Infinity, 1n, Symbol("s"), new Date()]) assert.notEqual(checkMetadata({ v }), null, String(typeof v));
  assert.notEqual(checkMetadata(JSON.parse('{"__proto__":{"x":1}}')), null, "reserved key");
  const e = buildStatelessEnvelope("nexus-acme", { from: "kimi-dev@nexus-acme", to: ["worker@beta"], subject: "s", body: "b" });
  assert.equal(checkShape({ ...e, metadata: footer }), null);
  assert.match(checkShape({ ...e, metadata: [] })!, /bad metadata/);
  assert.match(checkShape({ ...e, metadata: null })!, /bad metadata/);
  assert.match(checkShape({ ...e, metadata: { x: "a".repeat(5000) } })!, /over 4096 bytes/);
  assert.throws(() => buildStatelessEnvelope("nexus-acme", { from: "kimi-dev@nexus-acme", to: ["wk@beta"], subject: "s", body: "b", metadata: { a: { b: { c: { d: { e: 1 } } } } } }), /deeper than 4/);
});

test("P1a: metadata is covered by the host signature (tampering fails) and survives seal/open", async () => {
  const c = cloud();
  const e = await c.client.buildAndSignEnvelope({ from: "kimi-dev@nexus-acme", to: ["worker@peer1"], subject: "cost", body: "done", metadata: footer });
  assert.deepEqual(e.metadata, footer);
  assert.equal(verifyEnvelope(e, c.hostKey.publicKey), true);
  assert.equal(verifyEnvelope({ ...e, metadata: { ...footer, cost_usd: 0 } }, c.hostKey.publicKey), false, "changed value");
  assert.equal(verifyEnvelope({ ...e, metadata: { ...footer, extra: 1 } }, c.hostKey.publicKey), false, "added key");
  const { metadata: _m, ...stripped } = e;
  assert.equal(verifyEnvelope(stripped as Envelope, c.hostKey.publicKey), false, "stripped metadata");
  const sealed = await c.client.sealForTarget(e, c.peers[0]!.enc.publicKey);
  assert.deepEqual(sealed.metadata, footer);
  assert.equal(verifyEnvelope({ ...sealed, metadata: { trace_id: "forged" } }, c.hostKey.publicKey), false);
  const opened = await c.peerClient(0).openItem({ seq: 1, kind: "envelope", item_id: e.id, sender_pubkey: c.hostKey.publicKey, wire_b64: Buffer.from(JSON.stringify(sealed)).toString("base64") });
  assert.equal(opened.ok, true, JSON.stringify(opened));
  if (opened.ok) { assert.deepEqual(opened.envelope.metadata, footer); assert.equal(opened.envelope.body, "done"); }
});

// ---- hop signing ---------------------------------------------------------------------------------------------------------------
test("signRelayRequest matches relay-cf byte for byte: payload, query on /v2 paths, x-mbx-key and x-mbx-grant", async () => {
  const k = generateKeyPair(), ts = "1765600000000";
  const path = "/v2/relay/items?after=5&limit=100&epoch=6f1c1c9e-0000-4000-8000-000000000001";
  const h = await signRelayRequest({ method: "GET", pathAndQuery: path, host: "nexus-acme", hostKey: k, ts, grant: "eyJhbGciOiJFZERTQSJ9.e30.sig" });
  assert.deepEqual(Object.keys(h).sort(), ["content-type", "x-mbx-grant", "x-mbx-host", "x-mbx-key", "x-mbx-sig", "x-mbx-ts"]);
  assert.deepEqual([h["x-mbx-host"], h["x-mbx-key"], h["x-mbx-ts"], h["x-mbx-grant"]], ["nexus-acme", k.publicKey, ts, "eyJhbGciOiJFZERTQSJ9.e30.sig"]);
  const expected = cfCanonical({ method: "GET", path, ts, body: "GET:" + path + ":" + ts + ":" });
  assert.equal(relayRequestPayload("GET", path, ts, ""), expected);
  assert.equal(expected, '{"body":"GET:' + path + ':' + ts + ':","method":"GET","path":"' + path + '","ts":"' + ts + '"}');
  assert.equal(h["x-mbx-sig"], signData(k.privateKey, expected), "Ed25519 is deterministic: identical bytes signed");
  assert.equal(await cfVerify(k.publicKey, expected, h["x-mbx-sig"]!), true, "relay-cf verifyData (Web Crypto) accepts it");
  assert.equal(await cfVerify(k.publicKey, cfCanonical({ method: "GET", path: "/v2/relay/items", ts, body: "GET:/v2/relay/items:" + ts + ":" }), h["x-mbx-sig"]!), false, "the query is signed");
  const body = JSON.stringify({ epoch: "e", through: 3 });
  const p = await signRelayRequest({ method: "POST", pathAndQuery: "/v2/relay/ack", body, host: "nexus-acme", hostKey: k, ts });
  assert.equal(await cfVerify(k.publicKey, cfCanonical({ method: "POST", path: "/v2/relay/ack", ts, body: "POST:/v2/relay/ack:" + ts + ":" + body }), p["x-mbx-sig"]!), true);
  assert.equal(p["x-mbx-grant"], undefined, "no grant header without a grant");
  // the signed path is what WHATWG URL parsing hands relay-cf (url.search), so odd characters cannot split the bytes
  const odd = await signRelayRequest({ method: "GET", pathAndQuery: "/v2/relay/directory?owner_fp=a b", host: "h1", hostKey: k, ts });
  const seenPath = new URL("https://r/p/vida/v2/relay/directory?owner_fp=a b"); const sp = "/v2/relay/directory" + seenPath.search;
  assert.equal(await cfVerify(k.publicKey, cfCanonical({ method: "GET", path: sp, ts, body: "GET:" + sp + ":" + ts + ":" }), odd["x-mbx-sig"]!), true);
  await assert.rejects(signRelayRequest({ method: "GET", pathAndQuery: path, host: "bad host", hostKey: k }), /bad host/);
  await assert.rejects(signRelayRequest({ method: "GET", pathAndQuery: path, host: "h", hostKey: k, grant: "x".repeat(4097) }), /4096/);
});

test("hostKey accepts raw base64, base64url, bytes, PEM, KeyObject, JWK and an external signer callback, all signing the same bytes", async () => {
  const ed = generateKeyPairSync("ed25519"), x = generateKeyPairSync("x25519");
  const pemPriv = ed.privateKey.export({ format: "pem", type: "pkcs8" }) as string, jwk = ed.privateKey.export({ format: "jwk" });
  const base = ed25519KeyPair({ privateKey: ed.privateKey });
  const forms = [{ privateKey: base.privateKey }, { privateKey: Buffer.from(base.privateKey, "base64").toString("base64url") }, { privateKey: new Uint8Array(Buffer.from(base.privateKey, "base64")) },
    { privateKey: pemPriv, publicKey: ed.publicKey.export({ format: "pem", type: "spki" }) as string }, { privateKey: ed.privateKey, publicKey: ed.publicKey }, { privateKey: jwk }];
  for (const f of forms) assert.deepEqual(ed25519KeyPair(f), base);
  assert.throws(() => ed25519KeyPair({ privateKey: ed.privateKey, publicKey: generateKeyPair().publicKey }), /does not match/);
  const xp = x25519KeyPair({ privateKey: x.privateKey, publicKey: x.publicKey });
  assert.equal(xp.publicKey, Buffer.from(x.publicKey.export({ format: "jwk" }).x!, "base64url").toString("base64"));
  let calls = 0;
  const signer = { publicKey: base.publicKey, sign: async (d: string) => { calls++; return signData(base.privateKey, d); } };
  const ts = "1765600000000";
  const a = await signRelayRequest({ method: "GET", pathAndQuery: "/v2/relay/info", host: "h1", hostKey: signer, ts });
  const b = await signRelayRequest({ method: "GET", pathAndQuery: "/v2/relay/info", host: "h1", hostKey: { privateKey: pemPriv }, ts });
  assert.equal(a["x-mbx-sig"], b["x-mbx-sig"]); assert.equal(calls, 1);
  // an opener callback for the X25519 half works the same as the raw key
  const enc = generateEncKeyPair(), relay = fakeRelay({ project: PROJECT, relayKey: generateKeyPair(), enrolled: { [base.publicKey]: "h1" } });
  const cl = createStatelessRelayClient({ relayUrl: "https://r.example", project: PROJECT, host: "h1", hostKey: signer, encKey: { privateKey: enc.privateKey }, fetch: relay.fetch });
  const e = await cl.buildAndSignEnvelope({ from: "a1@h1", to: ["b1@h2"], subject: "s", body: "secret" });
  const sealed = await cl.sealForTarget(e, enc.publicKey);
  const item = { seq: 1, kind: "envelope", item_id: e.id, sender_pubkey: base.publicKey, wire_b64: Buffer.from(JSON.stringify(sealed)).toString("base64") };
  const viaOpener = createStatelessRelayClient({ relayUrl: "https://r.example", project: PROJECT, host: "h1", hostKey: signer, fetch: relay.fetch,
    encKey: { publicKey: enc.publicKey, open: async (b, id) => (await import("../src/body-encryption.ts")).openBody(b, enc.privateKey, id) } });
  const o = await viaOpener.openItem(item);
  assert.equal(o.ok && o.envelope.body, "secret");
  // T971: without senderKeys the host is self-asserted; with a matching pin it is pinned
  assert.equal(o.ok && o.host_pinned, false);
  const pinned = await viaOpener.openItem(item, { senderKeys: (h) => h === "h1" ? [base.publicKey] : undefined });
  assert.equal(pinned.ok && pinned.host_pinned, true);
});

test("normalizeOutboundKind maps needs_reply and passes every envelope kind through; recipients cover name@host, *, role: and task:", () => {
  assert.deepEqual(normalizeOutboundKind("needs_reply"), { kind: "message", needs_reply: true });
  assert.deepEqual(normalizeOutboundKind(undefined), { kind: "message", needs_reply: false });
  for (const k of ["message", "request", "reply", "status", "decision", "alert", "task"] as const) {
    assert.deepEqual(normalizeOutboundKind(k), { kind: k, needs_reply: false });
    assert.deepEqual(normalizeOutboundKind(k, true), { kind: k, needs_reply: true });
  }
  assert.throws(() => normalizeOutboundKind("plan"), /unknown message kind/);
  for (const ok of ["worker@beta", "owner@nexus-acme", "*", "role:lead", "task:T14845", "task:cleo.T1"]) assert.equal(checkRecipient(ok), null, ok);
  for (const bad of ["worker", "Worker@beta", "role:", "role:Lead!", "task:", "@beta", "a@b c", "**"]) assert.notEqual(checkRecipient(bad), null, bad);
  assert.equal(relayBase("https://relay.example.dev", "vida"), "https://relay.example.dev/p/vida");
  assert.equal(relayBase("https://relay.example.dev/p/vida/", "vida"), "https://relay.example.dev/p/vida");
  assert.throws(() => relayBase("http://relay.example.dev", "vida"), /https/);
  assert.throws(() => relayBase("https://relay.example.dev", "Vida"), /project/);
});

// ---- full stateless round trip ------------------------------------------------------------------------------------------------
test("round trip: sendEnvelope (metadata, cloud-delegated, broadcast, 3 targets) -> relay-cf hop checks -> pull -> openItem -> ack", async () => {
  const grant = "eyJ0eXAiOiJncmFudF92MSJ9.eyJob3N0X25hbWUiOiJuZXh1cy1hY21lIn0.c2ln";
  const c = cloud({ grant });
  // peers advertise their X25519 keys at the relay; the cloud sender verifies each ad against the pinned host key
  for (let i = 0; i < 3; i++) await c.peerClient(i).publishEncKey();
  const info = await c.client.relayInfo();
  assert.equal(info.you?.host, "nexus-acme", "the grant admitted the cloud host");
  const sent = await c.client.sendEnvelope({ from: "kimi-dev@nexus-acme", to: ["worker@peer1", "*", "role:lead", "task:T14845"], kind: "needs_reply", subject: "Cost report", body: "Run finished @worker", metadata: footer, thread_id: "01J0000000000000000000THRD", refs: ["https://example.dev/run/1"] },
    c.peers.map((p) => ({ host_pubkey: p.key.publicKey, host: p.host })));
  assert.equal(sent.targets.length, 3);
  for (const t of sent.targets) { assert.equal(t.status, "accepted"); assert.equal(t.seq, 1); assert.equal(t.accept_verified, true, "relay accept verified against the pinned relay key"); }
  assert.deepEqual([sent.envelope.kind, sent.envelope.needs_reply, sent.envelope.meta.sender_verification], ["message", true, "cloud-delegated"]);
  const push = c.relay.seen.find((s) => s.method === "POST" && s.path === "/v2/relay/items")!;
  assert.equal(push.headers["x-mbx-grant"], grant); assert.equal(push.who, c.hostKey.publicKey, "relay-cf authenticate() accepted the hop");
  assert.equal(c.relay.seen.filter((s) => s.who === null && s.path !== "/v2/relay/info").length, 0, "no hop was refused");
  // every wire is sealed for its own target: no plaintext body crosses the relay
  for (const p of c.peers) { const w = JSON.parse(Buffer.from(c.relay.items.get(p.key.publicKey)![0]!.wire_b64, "base64").toString()); assert.notEqual(w.body, "Run finished @worker"); assert.ok(w.enc); }
  for (let i = 0; i < 3; i++) {
    const pc = c.peerClient(i);
    const page = await pc.pull({ after: 0, limit: 10 });
    assert.equal(page.items.length, 1);
    const o = await pc.openItem(page.items[0]!, { senderKeys: (h) => h === "nexus-acme" ? [c.hostKey.publicKey] : undefined });
    assert.equal(o.ok, true, JSON.stringify(o));
    if (!o.ok) continue;
    assert.equal(o.host_pinned, true);
    assert.equal(o.envelope.body, "Run finished @worker"); assert.deepEqual(o.envelope.metadata, footer);
    assert.deepEqual(o.envelope.to, ["worker@peer1", "*", "role:lead", "task:T14845"]);
    assert.deepEqual([o.sender_host, o.sender_agent, o.envelope.meta.sender_verification], ["nexus-acme", "kimi-dev", "cloud-delegated"]);
    assert.equal(checkShape(o.envelope), null); assert.equal(verifyEnvelope(o.envelope, c.hostKey.publicKey), true);
    // wrong enc key: another peer's key cannot open this target's wire
    const other = await c.peerClient((i + 1) % 3).openItem(page.items[0]!);
    assert.deepEqual(other.ok ? null : other.reason, "undecryptable body");
    // tampered signature and tampered sealed fields are refused before decryption
    const wire = JSON.parse(Buffer.from(page.items[0]!.wire_b64, "base64").toString()) as Envelope;
    const re = (x: unknown): PulledItem => ({ ...page.items[0]!, wire_b64: Buffer.from(JSON.stringify(x)).toString("base64") });
    for (const [label, bad] of [["sig", { ...wire, sig: { ...wire.sig!, value: signData(generateKeyPair().privateKey, "x") } }], ["subject", { ...wire, subject: "Pay me" }],
      ["metadata", { ...wire, metadata: { ...footer, cost_usd: 99 } }], ["sender_verification", { ...wire, meta: { ...wire.meta, sender_verification: "leased" } }]] as const) {
      const r = await pc.openItem(re(bad)); assert.deepEqual(r.ok ? null : r.reason, "bad signature", label);
    }
    const unpinned = await pc.openItem(page.items[0]!, { senderKeys: () => [generateKeyPair().publicKey] });
    assert.match(unpinned.ok ? "" : unpinned.reason, /not pinned/);
    const plain = await pc.openItem(re({ ...wire, enc: null, body: "x" })); assert.equal(plain.ok ? null : plain.reason, "envelope body is not sealed");
    const ack = await pc.ackThrough({ epoch: page.epoch, through: page.last_seq });
    assert.deepEqual([ack.acked_through, ack.deleted], [1, 1]);
    assert.equal((await pc.pull({ after: page.last_seq, epoch: page.epoch })).items.length, 0);
    await assert.rejects(pc.pull({ epoch: "stale" }), (e: Error & { status?: number; code?: string }) => e.status === 409 && e.code === "EPOCH");
  }
  // sealing is randomized: re-sending the same envelope makes new wire bytes, which relay-cf refuses as a conflict for the same
  // (sender, item, target). Retries must re-push the exact items sendEnvelope returned (store them with the outbox row).
  const resealed = await c.client.sendEnvelope(sent.envelope, c.peers.map((p) => ({ host_pubkey: p.key.publicKey, host: p.host })));
  assert.ok(resealed.targets.every((t) => t.status === "rejected:conflict" && !t.accept_verified));
  const retry = await c.client.repush(sent.items);
  assert.ok(retry.targets.every((t) => t.status === "duplicate" && t.seq === 1 && t.accept_verified), JSON.stringify(retry.targets));
  // directory reads, signed with the grant
  assert.deepEqual(await c.client.getDirectory({ owner_fp: "abcd-abcd-abcd-abcd" }), { v: 1, type: "owner-directory-cache", derived_cache: true, gen: 0, owner_fp: "abcd-abcd-abcd-abcd" });
  assert.equal(((await c.client.getOwnerDirectory()) as { type: string }).type, "owner-directory-cache");
  assert.equal(c.relay.seen.filter((s) => s.path.includes("directory")).every((s) => s.search === "" || s.search === "?owner_fp=abcd-abcd-abcd-abcd"), true);
});

test("sendEnvelope refuses unverifiable enc keys, never pushes plaintext, and fans out over 16 targets in several items", async () => {
  const c = cloud();
  await assert.rejects(c.client.sendEnvelope({ from: "kimi-dev@nexus-acme", to: ["*"], subject: "s", body: "b" }, [{ host_pubkey: c.peers[0]!.key.publicKey }]), /no usable enc key/);
  // a relay-served ad signed by another key is refused
  const evil = generateKeyPair();
  await c.peerClient(1).publishEncKey();
  await assert.rejects(c.client.sendEnvelope({ from: "kimi-dev@nexus-acme", to: ["*"], subject: "s", body: "b" }, [{ host_pubkey: evil.publicKey }]), /no usable enc key/);
  await assert.rejects(c.client.sendEnvelope({ from: "other@elsewhere", to: ["*"], subject: "s", body: "b" }, [{ host_pubkey: c.peers[1]!.key.publicKey }]), /from must be/);
  await assert.rejects(c.client.sendEnvelope({ from: "kimi-dev@nexus-acme", to: ["worker"], subject: "s", body: "b" }, [{ host_pubkey: c.peers[1]!.key.publicKey }]), /bad recipient/);
  assert.equal(c.relay.seen.filter((s) => s.path === "/v2/relay/items").length, 0, "nothing was pushed");
  // 20 enrolled targets -> two items (16 + 4) with the same item id in one batch
  const many = Array.from({ length: 20 }, (_, i) => ({ key: generateKeyPair(), enc: generateEncKeyPair(), host: "fan" + i }));
  for (const m of many) c.relay.hosts.set(m.key.publicKey, m.host);
  const r = await c.client.sendEnvelope({ from: "kimi-dev@nexus-acme", to: ["*"], subject: "fan", body: "b" }, many.map((m) => ({ host_pubkey: m.key.publicKey, enc_pub: m.enc.publicKey })));
  const push = JSON.parse(c.relay.seen.filter((s) => s.path === "/v2/relay/items").at(-1)!.body);
  assert.deepEqual(push.items.map((i: { targets: unknown[] }) => i.targets.length), [16, 4]);
  assert.ok(r.targets.every((t) => t.status === "accepted" && t.accept_verified));
});

// ---- receiver policy: cloud-delegated is never the same owner (R9/D5) and broadcasts land under ask (P1b) --------------------------
test("P1b/R9: cloud-delegated mail to *, role: and task: passes checkShape + signature on a real host and is never same-owner (ask)", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-cloud-r9-"));
  const owner = generateKeyPair();
  writeFileSync(join(home, "owner.json"), JSON.stringify({ backend: "keychain", public_key: owner.publicKey }), { mode: 0o600 });
  const prev = process.env.MBX_NO_DESKTOP; process.env.MBX_NO_DESKTOP = "1";
  const n = new MbxNode(home, { host: "beta" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); if (prev === undefined) delete process.env.MBX_NO_DESKTOP; else process.env.MBX_NO_DESKTOP = prev; });
  n.registerAgent("worker"); n.registerAgent("lead");
  const bind = (agent: string, key: string, task = "T14845") => {
    const cwd = join(home, agent);
    mkdirSync(join(cwd, ".cleo"), { recursive: true });
    writeFileSync(join(cwd, ".cleo", "project-id"), key);
    n.bindSession({ agent, cli: "grok", session_id: agent, pid: process.pid, cwd });
    noteProject(n.store, agent, cwd, true);
    setSessionPresence(n, { cli: "grok", sessionId: agent, task });
  };
  bind("worker", "held-001");
  const cloudKey = generateKeyPair();
  // worst case: the cloud host is paired here under THIS host's own owner key, which would make ordinary mail same-owner
  n.addApprovedPeer({ host: "nexus-acme", pubkey: cloudKey.publicKey, owner_pubkey: owner.publicKey, addr: "unused" }, "fixture");
  const relay = fakeRelay({ project: PROJECT, relayKey: generateKeyPair(), enrolled: { [cloudKey.publicKey]: "nexus-acme", [n.key.publicKey]: "beta" } });
  const cl = createStatelessRelayClient({ relayUrl: "https://relay.example.dev", project: PROJECT, host: "nexus-acme", hostKey: cloudKey, encKey: generateEncKeyPair(), fetch: relay.fetch });
  const row = (id: string) => n.store.db.prepare("SELECT * FROM messages WHERE id=?").get(id) as never;

  // control: the same paired host, sender_verification unverified -> same-owner default wakes
  const control = await cl.buildAndSignEnvelope({ from: "kimi-dev@nexus-acme", to: ["worker@beta"], subject: "control", body: "hi", sender_verification: "unverified" });
  assert.equal(n.receive(control, "nexus-acme"), "accepted");
  assert.equal(n.wakeDecision(row(control.id), "worker").via, "same-owner", "fixture sanity: ordinary mail from this paired host is same-owner");

  for (const to of [["worker@beta"], ["*"], ["role:lead"], ["task:T14845"], ["worker@beta", "*", "role:lead", "task:T14845"]]) {
    for (const kind of ["message", "task", "decision", "alert"] as const) {
      const e = await cl.buildAndSignEnvelope({ from: "kimi-dev@nexus-acme", to, kind, subject: "cloud " + kind + " " + to.join(","), body: "please act @worker", metadata: footer });
      assert.equal(checkShape(e), null); assert.equal(verifyEnvelope(e, cloudKey.publicKey), true);
      // relayed form too: sealed for this host's enc key through the stateless push and the relay
      const sent = await cl.sendEnvelope(e, [{ host_pubkey: n.key.publicKey, enc_pub: n.encKey.publicKey }]);
      const wire = JSON.parse(Buffer.from(relay.items.get(n.key.publicKey)!.at(-1)!.wire_b64, "base64").toString()) as Envelope;
      assert.equal(sent.targets[0]!.status, "accepted");
      assert.equal(n.receive(wire, "nexus-acme"), "accepted", to.join(",") + " " + kind);
      if (to[0] === "task:T14845") assert.ok(n.inbox("worker").some(m => m.id === e.id));
      for (const agent of ["worker", "lead"]) {
        const d = n.wakeDecision(row(e.id), agent);
        assert.equal(d.allowed, false, agent + ": " + d.reason);
        assert.notEqual(d.via, "same-owner");
        assert.match(d.reason, /cloud-delegated sender kimi-dev@nexus-acme is never treated as the same owner/);
        const p = n.policyFor(row(e.id), agent);
        assert.deepEqual([p.level, p.classes], ["ask", []], "lands under the receiver's ask policy");
        assert.notEqual(n.authorityFor(row(e.id))?.ok, true, "no owner authority, never an owner broadcast");
      }
    }
  }
  const taskMail = (project_key?: string, to = ["task:T14845"]) => cl.buildAndSignEnvelope({
    from: "kimi-dev@nexus-acme", to, subject: "task", body: "x", project: PROJECT, project_key,
  });
  assert.equal(n.receive(await taskMail("wrong-003"), "nexus-acme"), "rejected:TASK_PROJECT_NO_MATCH");
  assert.equal(n.receive(await taskMail(undefined, ["task:T100"]), "nexus-acme"), "rejected:TASK_PROJECT_NO_MATCH");
  bind("lead", "held-002");
  const ambiguous = await taskMail();
  for (let i = 0; i < 2; i++) assert.equal(n.receive(ambiguous, "nexus-acme"), "rejected:TASK_PROJECT_AMBIGUOUS");
  assert.equal(row(ambiguous.id), undefined);
  const alerts = n.store.db.prepare("SELECT envelope FROM messages JOIN outbox ON id=msg_id WHERE host='nexus-acme'").all();
  assert.equal(alerts.length, 1);
  const alert = JSON.parse(String(alerts[0]!.envelope));
  assert.deepEqual([alert.to, alert.kind, alert.subject], [["kimi-dev@nexus-acme"], "alert", "TASK_PROJECT_AMBIGUOUS"]);
  assert.ok(alert.body.includes(ambiguous.id));
  const scoped = await taskMail("held-001");
  assert.equal(n.receive(scoped, "nexus-acme"), "accepted");
  assert.ok(n.inbox("worker").some(m => m.id === scoped.id));
  assert.ok(!n.inbox("lead").some(m => m.id === scoped.id));
  setSessionPresence(n, { cli: "grok", sessionId: "lead", task: "T123" });
  assert.equal(n.receive(ambiguous, "nexus-acme"), "rejected:TASK_PROJECT_AMBIGUOUS", "replay cannot retarget a rejected send");
  assert.equal(n.receive(await taskMail(), "nexus-acme"), "accepted", "new message has one live project");
  const mixed = await taskMail(undefined, ["worker@beta", "task:T14845", "task:T123"]);
  assert.equal(n.receive(mixed, "nexus-acme"), "rejected:TASK_PROJECT_AMBIGUOUS");
  assert.equal(row(mixed.id), undefined);
  // a relay lease never upgrades a cloud-delegated sender either
  const leased = await cl.buildAndSignEnvelope({ from: "kimi-dev@nexus-acme", to: ["*"], kind: "task", subject: "with lease", body: "x" });
  const withLease = await (await import("../src/relay-stateless.ts")).signStatelessEnvelope({ ...leased, meta: { ...leased.meta, relay_lease: { v: 1 } } as Envelope["meta"] }, "nexus-acme", cloudKey);
  assert.equal(n.receive(withLease, "nexus-acme"), "accepted");
  assert.equal(n.policyFor(row(withLease.id), "worker").level, "ask");
});

// ---- built output ---------------------------------------------------------------------------------------------------------------
test("dist/relay-stateless.js imports cleanly without SQLite or the filesystem, and package.json exports agentmbx/relay with types", () => {
  const pkg = JSON.parse(spawnSync(process.execPath, ["-e", "process.stdout.write(require('fs').readFileSync('package.json','utf8'))"], { encoding: "utf8" }).stdout);
  assert.deepEqual(pkg.exports["./relay"], { types: "./dist/types/relay-stateless.d.ts", default: "./dist/relay-stateless.js" });
  assert.ok(existsSync("dist/relay-stateless.js") && existsSync("dist/types/relay-stateless.d.ts"), "run npm run build first");
  const url = pathToFileURL(resolve("dist/relay-stateless.js")).href;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", [
    "import { registerHooks } from 'node:module';",
    "const seen = [];",
    "registerHooks({ resolve(s, c, next) { seen.push(s); return next(s, c); } });",
    "const m = await import(" + JSON.stringify(url) + ");",
    "const bad = seen.filter((s) => /sqlite|^(node:)?fs(\\/promises)?$|store\\.js|node\\.js$/.test(s));",
    "console.log(JSON.stringify({ bad, n: seen.length, exports: Object.keys(m).sort(), builtin: process.getBuiltinModule ? 'ok' : 'no' }));",
  ].join("\n")], { encoding: "utf8", timeout: 20_000 });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout.trim().split("\n").at(-1)!);
  assert.deepEqual(out.bad, [], "no SQLite, fs, store or node module is loaded");
  for (const name of ["signRelayRequest", "relayInfo", "pushItems", "pullItems", "ackThrough", "getEncKey", "getDirectory", "getOwnerDirectory", "createStatelessRelayClient", "normalizeOutboundKind", "checkMetadata"])
    assert.ok(out.exports.includes(name), name);
  const dts = spawnSync(process.execPath, ["-e", "process.stdout.write(require('fs').readFileSync('dist/types/relay-stateless.d.ts','utf8'))"], { encoding: "utf8" }).stdout;
  assert.match(dts, /export declare function createStatelessRelayClient/);
  assert.match(dts, /CostFooterMetadata/);
});

test("T1197: a refused call carries the relay's Retry-After, and a fetch without headers still works", async () => {
  const key = generateKeyPair(), target = generateKeyPair();
  const client = (headers?: { get(name: string): string | null }) => createStatelessRelayClient({ relayUrl: "https://relay.example.dev", project: PROJECT, host: "nexus-acme", hostKey: key, encKey: generateEncKeyPair(),
    fetch: async () => ({ status: 429, json: async () => ({ error: "rate limited" }), ...(headers ? { headers } : {}) }) });
  const waits = async (c: ReturnType<typeof client>) => {
    const out: (number | null)[] = [];
    for (const run of [
      () => c.relayInfo(),
      () => c.sendEnvelope({ from: "kimi-dev@nexus-acme", to: ["worker@beta"], subject: "s", body: "b" }, [{ host_pubkey: target.publicKey }]), // asks for the enc key first
      () => c.repush([{ kind: "envelope", item_id: "01J0000000000000000000ITEM", targets: [{ host_pubkey: target.publicKey, wire_b64: "e30=" }] }]),
    ]) await assert.rejects(run(), (e: unknown) => { assert.ok(e instanceof RelayError); assert.equal(e.status, 429); out.push(e.retryAfterMs); return true; });
    return out;
  };
  assert.deepEqual(await waits(client(new Headers({ "Retry-After": "7" }))), [7_000, 7_000, 7_000]);
  assert.deepEqual(await waits(client(new Headers({ "Retry-After": "99999" }))), [3_600_000, 3_600_000, 3_600_000], "at most 1 h");
  assert.deepEqual(await waits(client(new Headers())), [null, null, null]);
  assert.deepEqual(await waits(client()), [null, null, null]);
  assert.deepEqual(await waits(client({ "retry-after": "7" } as never)), [null, null, null], "plain-object headers are ignored, as before");
});
