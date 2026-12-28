// 0.5.64: owner-signed relay move (LEGACY-RELAY-REPOINTER section 2.2 B).
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprint, generateKeyPair, signData, type KeyPair } from "../src/crypto.ts";
import { MbxNode } from "../src/node.ts";
import { applyRelayMove, lastRelayMove, parseRelayMove, relayMoveBody, relayMovePass, RELAY_MOVE_ROWS_SQL, relayMoveTargetError, type RelayMoveNotice } from "../src/relay-move.ts";
import { relayFor } from "../src/relay-client.ts";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const LEGACY = "https://relay.agentmbx.com";
const TARGET = "https://relay.cleocode.dev/p/cleo";

function world(t: { after: (fn: () => void) => void }, o: { receiverOwner?: KeyPair } = {}) {
  const homes: string[] = [], nodes: MbxNode[] = [];
  t.after(() => { nodes.forEach(n => n.close()); homes.forEach(h => rmSync(h, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); });
  const owner = generateKeyPair();
  const make = (name: string, ownerKey: KeyPair) => {
    const home = mkdtempSync(join(tmpdir(), "mbx-relay-move-")); homes.push(home);
    writeFileSync(join(home, "owner.json"), JSON.stringify({ backend: "keychain", public_key: ownerKey.publicKey }), { mode: 0o600 });
    const n = new MbxNode(home, { host: name }); nodes.push(n);
    return n;
  };
  const alpha = make("alpha", owner), beta = make("beta", o.receiverOwner ?? owner);
  alpha.addApprovedPeer({ host: "beta", pubkey: beta.key.publicKey, owner_pubkey: beta.ownerPub, addr: "unused" }, "fixture");
  beta.addApprovedPeer({ host: "alpha", pubkey: alpha.key.publicKey, owner_pubkey: alpha.ownerPub, addr: "unused" }, "fixture");
  beta.registerAgent("worker", { role: "dev" });
  // beta is on the legacy relay with its key pinned
  const cfg = join(beta.home, "config.json");
  writeFileSync(cfg, JSON.stringify({ ...JSON.parse(readFileSync(cfg, "utf8")), relay: LEGACY }, null, 2) + "\n", { mode: 0o600 });
  (beta.config as { relay?: string }).relay = LEGACY;
  beta.store.set(`relay-key:${LEGACY}`, generateKeyPair().publicKey);
  return { owner, alpha, beta };
}

const relayKey = generateKeyPair().publicKey, RELAY_FP = fingerprint(relayKey);
const fetchServing = (pub: string, calls: string[] = []) => (async (url: string | URL) => {
  calls.push(String(url));
  if (String(url) === `${TARGET}/v2/relay/info`) return new Response(JSON.stringify({ v: 2, relay_pubkey: pub, epoch: "e1", limits: { max_batch: 50, max_pull: 50, retention_days: 14, max_item_bytes: 65536, min_poll_ms: 30000 } }), { status: 200 });
  return new Response("not found", { status: 404 });
}) as typeof fetch;

const notice = (over: Partial<RelayMoveNotice> = {}): RelayMoveNotice => ({ v: 1, type: "relay-move", from: LEGACY, to: TARGET, to_key_fp: RELAY_FP, reason: "legacy relay retires",
  iat: new Date(Date.now() - 1000).toISOString(), expires: new Date(Date.now() + 7 * 86_400_000).toISOString(), seq: 100, ...over });

/** Owner-signed on alpha, delivered to beta over the LAN path (same receive code the relay uses). */
async function deliverOwnerSigned(w: ReturnType<typeof world>, body: string, o: { signer?: KeyPair; kind?: "decision" | "task" } = {}) {
  const r = await w.alpha.sendAsOwner({ from: "owner", to: ["worker@beta"], subject: "[mbx-relay-move] move", body, kind: o.kind ?? "decision" },
    async payload => ({ sig: signData((o.signer ?? w.owner).privateKey, payload) }));
  assert.equal(w.beta.receive(r.envelope, "alpha"), "accepted");
  return w.beta.message(r.envelope.id)!;
}

test("a valid owner-signed move pins the named key, backs up config.json, writes it atomically and switches the running daemon", async t => {
  const w = world(t), calls: string[] = [];
  const row = await deliverOwnerSigned(w, relayMoveBody(notice()));
  const [r] = await relayMovePass(w.beta, { f: fetchServing(relayKey, calls), env: {} });
  assert.equal(r!.status, "moved", JSON.stringify(r));
  assert.equal(relayFor(w.beta), TARGET, "the running node switches without a restart");
  const cfg = JSON.parse(readFileSync(join(w.beta.home, "config.json"), "utf8"));
  assert.equal(cfg.relay, TARGET);
  assert.equal(cfg.host, "beta", "the rest of config.json is kept");
  const backups = readdirSync(w.beta.home).filter(f => f.startsWith("config.json.bak-pre-move-"));
  assert.equal(backups.length, 1);
  assert.equal(JSON.parse(readFileSync(join(w.beta.home, backups[0]!), "utf8")).relay, LEGACY, "the backup holds the old relay");
  assert.equal(readdirSync(w.beta.home).some(f => f.includes(".tmp-move-")), false, "no temp file is left");
  assert.equal(w.beta.store.get(`relay-key:${TARGET}`), relayKey, "the owner-named key is pinned");
  assert.equal(w.beta.store.get(`relay-key-src:${TARGET}`), "owner-move");
  assert.ok(w.beta.store.get(`relay-key:${LEGACY}`), "the old pin is kept for rollback");
  assert.equal(lastRelayMove(w.beta)?.msg, row.id);
  assert.ok(calls.some(c => c.endsWith("/v2/relay/info")));
  const audit = w.beta.store.db.prepare("SELECT detail FROM audit WHERE event='relay.moved'").get() as { detail: string } | undefined;
  assert.ok(audit, "the move is audited");
});

test("repeating the same notice (or a re-send) is an idempotent no-op", async t => {
  const w = world(t);
  const body = relayMoveBody(notice());
  await deliverOwnerSigned(w, body);
  assert.equal((await relayMovePass(w.beta, { f: fetchServing(relayKey), env: {} }))[0]!.status, "moved");
  assert.deepEqual(await relayMovePass(w.beta, { f: fetchServing(relayKey), env: {} }), [], "a handled message is not looked at again");
  const again = await deliverOwnerSigned(w, relayMoveBody(notice({ seq: 101 })));
  const r = await applyRelayMove(w.beta, again, { f: fetchServing(relayKey), env: {} });
  assert.deepEqual(r, { status: "already", to: TARGET });
  assert.equal(readdirSync(w.beta.home).filter(f => f.startsWith("config.json.bak-pre-move-")).length, 1, "no second backup or write");
});

test("non-owner notices never move a host: plain agent mail, another owner's key, a forged owner signature, a non-decision kind, a tampered body", async t => {
  const w = world(t);
  const body = relayMoveBody(notice());
  // 1. an agent (not the owner) sends the same text
  const plain = w.alpha.send({ from: "mallory", to: ["worker@beta"], subject: "[mbx-relay-move] move", body, kind: "decision" }).envelope;
  assert.equal(w.beta.receive(plain, "alpha"), "accepted");
  const r1 = await applyRelayMove(w.beta, w.beta.message(plain.id)!, { f: fetchServing(relayKey), env: {} });
  assert.equal(r1.status, "rejected"); assert.match((r1 as { reason: string }).reason, /owner directly/);
  // 2. signed by a key that is not the owner pinned for alpha
  const forged = await w.alpha.sendAsOwner({ from: "owner", to: ["worker@beta"], subject: "x", body, kind: "decision" }, async p => ({ sig: signData(generateKeyPair().privateKey, p) }));
  assert.equal(w.beta.receive(forged.envelope, "alpha"), "accepted");
  const r2 = await applyRelayMove(w.beta, w.beta.message(forged.envelope.id)!, { f: fetchServing(relayKey), env: {} });
  assert.equal(r2.status, "rejected"); assert.match((r2 as { reason: string }).reason, /does not verify/);
  // 3. owner-signed but as a task, not a decision
  const task = await deliverOwnerSigned(w, body, { kind: "task" });
  assert.equal((await applyRelayMove(w.beta, task, { f: fetchServing(relayKey), env: {} })).status, "rejected");
  // 4. a tampered body after signing
  const good = await w.alpha.sendAsOwner({ from: "owner", to: ["worker@beta"], subject: "x", body, kind: "decision" }, async p => ({ sig: signData(w.owner.privateKey, p) }));
  const tampered = { ...good.envelope, body: body.replace(TARGET, "https://evil.cleocode.dev/p/cleo") };
  assert.match(String(w.beta.receive(tampered, "alpha")), /^rejected/);
  // the pass rejects them all and the relay is unchanged
  for (const r of await relayMovePass(w.beta, { f: fetchServing(relayKey), env: {} })) assert.equal(r.status, "rejected");
  assert.equal(relayFor(w.beta), LEGACY);
  assert.equal(readdirSync(w.beta.home).some(f => f.startsWith("config.json.bak-pre-move-")), false);
});

test("a host under another owner ignores a notice signed by this owner", async t => {
  const w = world(t, { receiverOwner: generateKeyPair() });
  const row = await deliverOwnerSigned(w, relayMoveBody(notice()));
  const r = await applyRelayMove(w.beta, row, { f: fetchServing(relayKey), env: {} });
  assert.equal(r.status, "rejected"); assert.match((r as { reason: string }).reason, /not this host's owner/);
});

test("targets off *.cleocode.dev (or not https, or not /p/<project>) are refused before any fetch", async t => {
  for (const [url, why] of [["https://relay.agentmbx.com/p/cleo", /cleocode\.dev/], ["https://cleocode.dev.evil.com/p/cleo", /cleocode\.dev/], ["https://evilcleocode.dev/p/cleo", /cleocode\.dev/],
    ["http://relay.cleocode.dev/p/cleo", /https/], ["https://relay.cleocode.dev/admin", /\/p\/<project>/], ["https://u:p@relay.cleocode.dev/p/cleo", /credentials/],
    ["https://relay.cleocode.dev:8443/p/cleo", /port/], ["https://relay.cleocode.dev/p/cleo?x=1", /query/]] as const) assert.match(relayMoveTargetError(url) ?? "", why, url);
  assert.equal(relayMoveTargetError(TARGET), null);
  const w = world(t), calls: string[] = [];
  const row = await deliverOwnerSigned(w, relayMoveBody(notice({ to: "https://relay.example.com/p/cleo" })));
  const r = await applyRelayMove(w.beta, row, { f: fetchServing(relayKey, calls), env: {} });
  assert.equal(r.status, "rejected"); assert.equal(calls.length, 0, "nothing is fetched for a refused host");
  assert.equal(relayFor(w.beta), LEGACY);
});

test("a key mismatch fails closed: nothing pinned, config unchanged", async t => {
  const w = world(t);
  const row = await deliverOwnerSigned(w, relayMoveBody(notice()));
  const [r] = await relayMovePass(w.beta, { f: fetchServing(generateKeyPair().publicKey), env: {} });
  assert.equal(r!.status, "rejected"); assert.match((r as { reason: string }).reason, /not the owner-named/);
  assert.equal(relayFor(w.beta), LEGACY);
  assert.equal(w.beta.store.get(`relay-key:${TARGET}`), undefined);
  assert.equal(JSON.parse(readFileSync(join(w.beta.home, "config.json"), "utf8")).relay, LEGACY);
  assert.equal(w.beta.store.get(`relay-move-seen:${row.id}`), "rejected");
});

test("an unreachable target is retried later, not applied and not dropped", async t => {
  const w = world(t);
  const row = await deliverOwnerSigned(w, relayMoveBody(notice()));
  const down = (async () => { throw new Error("offline"); }) as typeof fetch;
  const [r] = await relayMovePass(w.beta, { f: down, env: {} });
  assert.equal(r!.status, "retry");
  assert.equal(w.beta.store.get(`relay-move-seen:${row.id}`), undefined);
  assert.deepEqual(await relayMovePass(w.beta, { f: fetchServing(relayKey), env: {} }), [], "backs off for 5 minutes");
  const [later] = await relayMovePass(w.beta, { f: fetchServing(relayKey), env: {}, now: Date.now() + 6 * 60_000 });
  assert.equal(later!.status, "moved");
});

test("expired, stale-seq, wrong-from and MBX_RELAY_URL-overridden notices are refused", async t => {
  const w = world(t);
  const expired = await deliverOwnerSigned(w, relayMoveBody(notice({ iat: new Date(Date.now() - 10 * 86_400_000).toISOString(), expires: new Date(Date.now() - 1000).toISOString() })));
  assert.match((await applyRelayMove(w.beta, expired, { f: fetchServing(relayKey), env: {} }) as { reason: string }).reason, /expired/);
  const from = await deliverOwnerSigned(w, relayMoveBody(notice({ from: "https://relay.other.example" })));
  assert.match((await applyRelayMove(w.beta, from, { f: fetchServing(relayKey), env: {} }) as { reason: string }).reason, /this host uses/);
  const env = await deliverOwnerSigned(w, relayMoveBody(notice()));
  assert.match((await applyRelayMove(w.beta, env, { f: fetchServing(relayKey), env: { MBX_RELAY_URL: LEGACY } }) as { reason: string }).reason, /MBX_RELAY_URL/);
  w.beta.store.set("relay-move-seq", "500");
  assert.match((await applyRelayMove(w.beta, env, { f: fetchServing(relayKey), env: {} }) as { reason: string }).reason, /not newer/);
});

test("a notice this host only sent never moves the sender", async t => {
  const w = world(t);
  // alpha is the sending host; give it a relay so a self-apply would be visible
  (w.alpha.config as { relay?: string }).relay = LEGACY;
  await w.alpha.sendAsOwner({ from: "owner", to: ["worker@beta"], subject: "x", body: relayMoveBody(notice()), kind: "decision" }, async p => ({ sig: signData(w.owner.privateKey, p) }));
  assert.deepEqual(await relayMovePass(w.alpha, { f: fetchServing(relayKey), env: {} }), []);
  assert.equal(relayFor(w.alpha), LEGACY);
});

test("a broadcast (*) to a host with no live session is stored without a delivery and still applies", async t => {
  const w = world(t);
  const r = await w.alpha.sendAsOwner({ from: "owner", to: ["*"], subject: "[mbx-relay-move] move", body: relayMoveBody(notice()), kind: "decision" },
    async p => ({ sig: signData(w.owner.privateKey, p) }));
  assert.equal(w.beta.receive(r.envelope, "alpha"), "accepted");
  assert.equal((w.beta.store.db.prepare("SELECT COUNT(*) AS n FROM deliveries WHERE msg_id=?").get(r.envelope.id) as { n: number }).n, 0, "no live session: no delivery");
  const [out] = await relayMovePass(w.beta, { f: fetchServing(relayKey), env: {} });
  assert.equal(out!.status, "moved", JSON.stringify(out));
  assert.equal(relayFor(w.beta), TARGET);
});

test("the body carries a human one-liner and exactly one machine line", () => {
  const body = relayMoveBody(notice());
  assert.match(body, new RegExp(`agentmbx relay set ${TARGET} --key ${RELAY_FP}`));
  const parsed = parseRelayMove(body);
  assert.ok(!("error" in parsed)); assert.equal((parsed as RelayMoveNotice).to, TARGET);
  assert.deepEqual(parseRelayMove(body + "\n" + body.split("\n").at(-1)), { error: "more than one relay-move line" });
  assert.ok(existsSync(join(import.meta.dirname, "relay-move.test.ts")));
});

test("owner relay-move refuses a bad target, key or --via before asking for the owner signature", () => {
  const home = mkdtempSync(join(tmpdir(), "mbx-relay-move-cli-"));
  try {
    const cli = (...args: string[]) => spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "owner", "relay-move", ...args], { encoding: "utf8", timeout: 20_000,
      env: { ...process.env, MBX_HOME: home, AGENTMBX_DEV: "1", MBX_NO_UPDATE_CHECK: "1" } });
    const offHost = cli("--to", "worker", "--target", "https://relay.example.com/p/cleo", "--key", RELAY_FP);
    assert.equal(offHost.status, 2, offHost.stderr); assert.match(offHost.stderr, /cleocode\.dev/);
    const badKey = cli("--to", "worker", "--target", TARGET, "--key", "nope");
    assert.equal(badKey.status, 2, badKey.stderr); assert.match(badKey.stderr, /fingerprint/);
    const via = cli("--to", "worker", "--target", TARGET, "--key", RELAY_FP, "--via", LEGACY);
    assert.equal(via.status, 2, via.stderr); assert.match(via.stderr, /no relay key is pinned/);
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("handled notices are excluded in the query, so 50 of them never hide a newer valid notice", async t => {
  const w = world(t);
  const bad = relayMoveBody(notice({ to: "https://relay.example.com/p/cleo" }));
  for (let i = 0; i < 50; i++) await deliverOwnerSigned(w, bad);
  const first = await relayMovePass(w.beta, { f: fetchServing(relayKey), env: {} });
  assert.equal(first.length, 50); assert.ok(first.every(r => r.status === "rejected"));
  const good = await deliverOwnerSigned(w, relayMoveBody(notice()));
  const second = await relayMovePass(w.beta, { f: fetchServing(relayKey), env: {} });
  assert.equal(second.length, 1, "only the unhandled notice is scanned");
  assert.equal(second[0]!.status, "moved", JSON.stringify(second));
  assert.equal(w.beta.store.get("relay-move-seen:" + good.id), "moved");
  assert.equal(relayFor(w.beta), TARGET);
});

test("T1060: the 2 s relay-move pass reads decision messages by index, never every message", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-move-plan-")), node = new MbxNode(home, { host: "alpha", bind: "127.0.0.1", port: 0 });
  t.after(() => { node.close(); rmSync(home, { recursive: true, force: true }); });
  const plan = (node.store.db.prepare(`EXPLAIN QUERY PLAN ${RELAY_MOVE_ROWS_SQL}`).all("x") as { detail: string }[]).map((r) => r.detail).join("; ");
  assert.match(plan, /SCAN m USING INDEX messages_decision/);
});
