import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { MbxNode } from "../src/node.ts";
import { openBody } from "../src/body-encryption.ts";
import { RelayCore, startRelayServer } from "../src/relay.ts";
import type { SqliteRelayStore } from "../src/relay-store.ts";
import { relayDrainOutbox, relayEnrol, relayFor, relayPull } from "../src/relay-client.ts";
import { retryUnpairedQuarantine } from "../src/relay-v2.ts";
import { relayTick } from "../src/relay-pace.ts";
import { doctor } from "../src/doctor.ts";
import { flushOutbox } from "../src/http.ts";

const pair = (a: MbxNode, b: MbxNode, addr: string) => {
  a.addApprovedPeer({ host: b.host, pubkey: b.key.publicKey, owner_pubkey: null, addr }, "fixture");
  b.addApprovedPeer({ host: a.host, pubkey: a.key.publicKey, owner_pubkey: null, addr: "127.0.0.1:1" }, "fixture");
};

test("relayFor reads MBX_RELAY_URL first, then config.json", () => {
  const home = mkdtempSync(join(tmpdir(), "mbx-relaycfg-"));
  const n = new MbxNode(home, { host: "alpha" });
  const old = process.env.MBX_RELAY_URL;
  try {
    delete process.env.MBX_RELAY_URL;
    assert.equal(relayFor(n), null);
    (n.config as { relay?: string }).relay = "http://cfg:9";
    assert.equal(relayFor(n), "http://cfg:9");
    process.env.MBX_RELAY_URL = "http://env:8";
    assert.equal(relayFor(n), "http://env:8");
  } finally {
    if (old === undefined) delete process.env.MBX_RELAY_URL; else process.env.MBX_RELAY_URL = old;
    n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  }
});

async function pairedRelay(t: import("node:test").TestContext) {
  const homes = [mkdtempSync(join(tmpdir(), "mbx-rc-a-")), mkdtempSync(join(tmpdir(), "mbx-rc-b-"))];
  const a = new MbxNode(homes[0], { host: "alpha" }), b = new MbxNode(homes[1], { host: "beta" });
  const core = new RelayCore();
  const server = await startRelayServer(core, 0, "127.0.0.1");
  t.after(() => { a.close(); b.close(); homes.forEach((h) => rmSync(h, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); return new Promise<void>((r) => server.close(() => r())); });
  const relay = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  pair(a, b, "127.0.0.1:1"); // LAN addr deliberately dead: the relay is the only path
  assert.equal(await relayEnrol(a, relay), true);
  assert.equal(await relayEnrol(b, relay), true);
  assert.equal(core.getEncAd("beta")?.enc_pub, b.encKey.publicKey, "enrolment publishes the enc key for sealing");
  const send = (subject: string) => a.send({ from: "alice", to: ["bob@beta"], subject, body: "private" });
  const queued = () => core.inspect(b.key.publicKey);
  return { a, b, core, relay, send, queued };
}

test("an offline paired peer receives sealed mail purely over the relay", async (t) => {
  const { a, b, core, relay } = await pairedRelay(t);

  a.send({ from: "alice", to: ["bob@beta"], subject: "via relay", body: "sealed for the offline peer" });
  assert.equal(a.store.db.prepare("SELECT COUNT(*) n FROM outbox").get()!.n, 1);
  const drained = await relayDrainOutbox(a, relay);
  assert.deepEqual(drained, { pushed: 1, failed: 0 });
  assert.equal(a.store.db.prepare("SELECT COUNT(*) n FROM outbox").get()!.n, 0, "durable relay storage replaces the local outbox row");
  const stored = core.inspect(b.key.publicKey);
  assert.equal(stored.length, 1);
  assert.notEqual(stored[0].envelope.body, "sealed for the offline peer", "relay stored ciphertext only");

  const received = await relayPull(b, relay);
  assert.equal(received, 1);
  const inbox = b.inbox("bob");
  assert.equal(inbox.length, 1);
  assert.match(inbox[0].body, /sealed for the offline peer/, "receive decrypted and routed the relayed envelope");
  assert.equal(await relayPull(b, relay), 0, "cursor ack drained the queue");
  assert.equal(core.inspect(b.key.publicKey).length, 0);
  // a replayed pull after ack yields nothing: exactly-once at the receiver too
  const again = await relayPull(b, relay);
  assert.equal(again, 0);
  assert.equal(b.inbox("bob").length, 1, "duplicate ids never re-deliver");
});

async function gamma(t: import("node:test").TestContext, relay: string) {
  const home = mkdtempSync(join(tmpdir(), "mbx-rc-c-"));
  const c = new MbxNode(home, { host: "gamma" });
  t.after(() => { c.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  assert.equal(await relayEnrol(c, relay), true);
  return c;
}

test("T879: v1 leaves multi-host mail intact for LAN and delivers later mail for either host", async (t) => {
  const { a, b, relay, core } = await pairedRelay(t);
  const c = await gamma(t, relay);
  pair(a, c, "127.0.0.1:1");
  const to = ["bob@beta", "cam@gamma"];
  const { envelope: { id } } = a.send({ from: "alice", to, subject: "both", body: "shared" });
  const remaining = () => a.store.db.prepare("SELECT host FROM outbox WHERE msg_id=? ORDER BY host").all(id).map(r => r.host);
  assert.deepEqual(await relayDrainOutbox(a, relay), { pushed: 0, failed: 2 });
  assert.deepEqual(remaining(), ["beta", "gamma"]);
  for (const peer of [b, c]) assert.equal(core.inspect(peer.key.publicKey).length, 0);
  a.send({ from: "alice", to: ["cam@gamma"], subject: "later", body: "later" });
  a.send({ from: "alice", to: ["bob@beta", "bev@beta"], subject: "same host", body: "beta" });
  assert.deepEqual(await relayDrainOutbox(a, relay), { pushed: 2, failed: 2 });
  assert.deepEqual(remaining(), ["beta", "gamma"]);
  assert.deepEqual(JSON.parse(String(a.store.db.prepare("SELECT envelope FROM messages WHERE id=?").get(id)?.envelope)).to, to);
  assert.equal(await relayPull(c, relay), 1);
  assert.equal(c.inbox("cam")[0].body, "later");
  assert.equal(await relayPull(b, relay), 1);
  for (const name of ["bob", "bev"]) assert.equal(b.inbox(name)[0].body, "beta");
});

test("T879: a v1 200 must confirm storage, and losing a response retries the same ID", async (t) => {
  const { a, b, relay, send, queued } = await pairedRelay(t);
  send("retry");
  const local = () => a.store.db.prepare("SELECT msg_id FROM outbox").get()?.msg_id;
  const id = local();
  for (const reply of [{}, null, { stored: 0 }, { stored: "1" }, { stored: 1, error: "full" }]) {
    const result = await relayDrainOutbox(a, relay, async (input, init) =>
      String(input).endsWith("/messages") ? Response.json(reply) : fetch(input, init));
    assert.deepEqual(result, { pushed: 0, failed: 1 });
    assert.equal(local(), id);
    assert.equal(queued().length, 0);
  }
  await relayDrainOutbox(a, relay, async (input, init) => {
    const r = await fetch(input, init);
    if (!String(input).endsWith("/messages")) return r;
    await r.text();
    throw new Error("lost reply after storage");
  });
  assert.equal(local(), id);
  assert.deepEqual(await relayDrainOutbox(a, relay), { pushed: 1, failed: 0 });
  assert.equal(local(), undefined);
  assert.deepEqual(queued().map(r => r.envelope.id), [id]);
  assert.equal(await relayPull(b, relay), 1);
  assert.equal(b.inbox("bob").length, 1);
});

async function warnings(node: MbxNode, relay: string) {
  const old = process.env.MBX_RELAY_URL;
  process.env.MBX_RELAY_URL = relay;
  try {
    const rows = await doctor({ home: node.home, cmd: ["agentmbx"], which: () => null, useClis: false } as never, node.home, { peerTimeoutMs: 10 });
    return rows.filter(c => c.level === "warn").map(c => c.label).join("\n");
  } finally { if (old === undefined) delete process.env.MBX_RELAY_URL; else process.env.MBX_RELAY_URL = old; }
}

test("T879: an unpinned 404 reaches v1 and shares the LAN retry schedule and Retry-After", async (t) => {
  const { a, relay, send, queued } = await pairedRelay(t);
  send("held");
  const now = Date.now(), row = () => a.store.db.prepare("SELECT msg_id, next_at FROM outbox").get();
  const id = String(row()!.msg_id);
  let pushes = 0;
  const f: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/v2/relay/info")) return new Response(null, { status: 404 });
    if (String(input).endsWith("/messages") && ++pushes === 1) return new Response(null, { status: 429, headers: { "retry-after": "60" } });
    return fetch(input, init);
  };
  const tick = (at: number) => relayTick(a, relay, { f, now: at, env: {} });
  const first = await tick(now);
  assert.ok(first.ran && first.mode === "v1");
  await flushOutbox(a, now);
  await tick(now + 5_000);
  await flushOutbox(a, now + 5_000);
  await tick(now + 9_000);
  assert.equal(pushes, 0);
  await tick(now + 15_000);
  assert.equal(pushes, 1);
  await flushOutbox(a, now + 15_000);
  assert.match(await warnings(a, relay), new RegExp("v1 relay mail still queued.*" + id));
  assert.equal((await tick(now + 36_000)).due.why, "retry-after");
  await tick(now + 75_000);
  assert.equal(pushes, 2);
  assert.equal(row(), undefined);
  assert.deepEqual(queued().map(r => r.envelope.id), [id]);
  assert.doesNotMatch(await warnings(a, relay), /v1 relay mail still queued/);
});

test("T879: an unpaired v1 sender cannot block later mail and pairing verifies and delivers it once", async (t) => {
  const { a, b, relay, send, queued } = await pairedRelay(t);
  const c = await gamma(t, relay);
  c.addApprovedPeer({ host: b.host, pubkey: b.key.publicKey, owner_pubkey: null, addr: "127.0.0.1:1" }, "fixture");
  const first = c.send({ from: "cam", to: ["bob@beta"], subject: "held", body: "held" });
  c.send({ from: "cam", to: ["bob@beta"], subject: "forged", body: "forged" });
  assert.equal((await relayDrainOutbox(c, relay)).pushed, 2);
  send("good");
  await relayDrainOutbox(a, relay);
  const tamper: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (!String(input).includes("/messages?")) return response;
    const page = await response.json() as { items: { envelope: { subject: string } }[] };
    page.items[1].envelope.subject += "!";
    return Response.json(page);
  };
  assert.equal(await relayPull(b, relay, tamper), 1);
  assert.equal(queued().length, 0);
  assert.deepEqual(b.inbox("bob").map(m => m.subject), ["good"]);
  const reasons = () => b.store.db.prepare("SELECT reason FROM relay_quarantine ORDER BY seq").all().map(r => r.reason);
  assert.deepEqual(reasons(), ["rejected:host not paired", "rejected:host not paired"]);
  assert.equal(await relayPull(b, relay), 0);
  b.addApprovedPeer({ host: c.host, pubkey: c.key.publicKey, owner_pubkey: null, addr: "127.0.0.1:1" }, "fixture");
  b.store.db.exec("CREATE TEMP TRIGGER fail_replay BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  assert.equal(await relayPull(b, relay), 0);
  assert.deepEqual(reasons(), ["rejected:host not paired", "rejected:bad signature"]);
  b.store.db.exec("DROP TRIGGER fail_replay");
  assert.equal(await relayPull(b, relay), 1);
  assert.equal(await relayPull(b, relay), 0);
  assert.deepEqual(reasons(), ["rejected:bad signature"]);
  assert.equal(b.inbox("bob").filter(m => m.id === first.envelope.id).length, 1);
  assert.equal(b.inbox("bob").length, 2);
});

for (const lost of [false, true]) test(`T1139: v1 sequence reuse after ${lost ? "lost" : "confirmed"} ack keeps both unpaired messages`, async (t) => {
  const { b, relay, queued } = await pairedRelay(t);
  const c = await gamma(t, relay);
  c.addApprovedPeer({ host: b.host, pubkey: b.key.publicKey, owner_pubkey: null, addr: "127.0.0.1:1" }, "fixture");
  for (const subject of ["first", "second"]) c.send({ from: "cam", to: ["bob@beta"], subject, body: subject });
  assert.equal((await relayDrainOutbox(c, relay)).pushed, 2);
  const mail = queued().map(r => r.envelope);
  let acked = 0;
  const reset: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (url.pathname.endsWith("/ack")) {
      assert.equal(JSON.parse(String(init?.body)).cursor, 1);
      if (++acked === 1 && lost) throw new Error("lost ack reply");
      return Response.json({ ok: true });
    }
    // Two relay lifetimes at the same URL, each allocating from 1.
    const items = acked < 2 && url.searchParams.get("after") === "0" ? [{ seq: 1, envelope: mail[acked] }] : [];
    return Response.json({ items, cursor: 1 });
  };
  const now = Date.now();
  await relayPull(b, relay, reset, now);
  // Simulate an upgrade with an old unconfirmed row or a saved cursor.
  if (lost) b.store.db.prepare("UPDATE relay_quarantine SET epoch='v1'").run();
  else b.store.set(`relay-cursor:${relay}`, "1");
  await relayPull(b, relay, reset, now + 60_000);
  assert.equal(acked, 2);
  b.addApprovedPeer({ host: c.host, pubkey: c.key.publicKey, owner_pubkey: null, addr: "127.0.0.1:1" }, "fixture");
  assert.equal(retryUnpairedQuarantine(b, relay), 2);
  assert.equal(retryUnpairedQuarantine(b, relay), 0);
  assert.deepEqual(b.inbox("bob").map(m => m.id).sort(), mail.map(m => m.id).sort());
});

test("T1139: bounded quarantine pages reach a paired sender beyond 1000 unknown senders", async (t) => {
  const { a, b, relay, send, queued } = await pairedRelay(t);
  send("eligible");
  await relayDrainOutbox(a, relay);
  const good = queued()[0].envelope;
  const put = b.store.db.prepare(`INSERT INTO relay_quarantine (relay,epoch,seq,kind,item_id,sender_pubkey,reason,wire,at)
    VALUES (?,'v1',?,'envelope',?,'','rejected:host not paired',?,'now')`);
  b.store.tx(() => {
    for (let i = 1; i <= 1000; i++) put.run(relay, i, String(i), Buffer.from(JSON.stringify({ from: "cam@unknown" + i })));
    put.run(relay, 1001, good.id, Buffer.from(JSON.stringify(good)));
  });
  const peer = b.approvedPeer.bind(b);
  let checked = 0;
  b.approvedPeer = host => { checked++; return peer(host); };
  b.store.db.exec("CREATE TEMP TRIGGER fail_receive BEFORE INSERT ON messages BEGIN SELECT RAISE(ABORT, 'disk full'); END");
  for (let poll = 0; poll < 16; poll++) {
    checked = 0;
    retryUnpairedQuarantine(b, relay);
    assert.ok(checked <= 100, "page cap applies before host lookup");
  }
  assert.equal(b.inbox("bob").length, 0);
  assert.equal(b.store.db.prepare("SELECT count(*) n FROM relay_quarantine").get()?.n, 1001);
  const resumed = new MbxNode(b.home);
  try {
    for (let poll = 0; poll < 6; poll++) retryUnpairedQuarantine(resumed, relay);
    assert.deepEqual(resumed.inbox("bob").map(m => m.id), [good.id]);
  } finally { resumed.close(); }
  assert.equal(b.store.db.prepare("SELECT count(*) n FROM relay_quarantine").get()?.n, 1000);
});

test("T879: a local write failure stops the v1 cursor, a lost ack replays only duplicates", async (t) => {
  const { a, b, relay, send, queued } = await pairedRelay(t);
  for (const name of ["first", "second", "third"]) send(name);
  await relayDrainOutbox(a, relay);
  const ids = queued().map(r => r.envelope.id);
  b.store.db.exec(`CREATE TEMP TRIGGER fail_insert BEFORE INSERT ON messages WHEN NEW.id='${ids[1]}'
    BEGIN SELECT RAISE(ABORT, 'disk full'); END`);
  const now = Date.now();
  assert.equal(await relayPull(b, relay, fetch, now), 1);
  assert.deepEqual(queued().map(r => r.envelope.id), ids.slice(1));
  assert.match(await warnings(b, relay), /v1 relay pull paused.*local receive failed/);
  b.store.db.exec("DROP TRIGGER fail_insert");
  assert.equal(await relayPull(b, relay, fetch, now + 1), 0, "wait for backoff");
  const lost: typeof fetch = (input, init) => String(input).endsWith("/ack")
    ? Promise.resolve(new Response("", { status: 503 })) : fetch(input, init);
  assert.equal(await relayPull(b, relay, lost, now + 60_000), 2);
  assert.equal(queued().length, 2);
  assert.equal(await relayPull(b, relay, fetch, now + 120_000), 2);
  assert.equal(queued().length, 0);
  assert.equal(b.inbox("bob").length, 3);
  assert.doesNotMatch(await warnings(b, relay), /v1 relay pull paused/);
});

test("T879: lost response after remote ack clears on an empty retry without skipping new mail", async (t) => {
  const { a, b, relay, send, queued } = await pairedRelay(t);
  send("one");
  await relayDrainOutbox(a, relay);
  const now = Date.now();
  const lost: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (!String(input).endsWith("/ack")) return response;
    await response.text();
    return Response.json({});
  };
  assert.equal(await relayPull(b, relay, lost, now), 1);
  assert.equal(queued().length, 0);
  assert.equal(b.store.get(`relay-cursor:${relay}`) ?? null, null);
  assert.match(await warnings(b, relay), /ack unconfirmed/);
  assert.equal(await relayPull(b, relay, fetch, now + 5_000), 0);
  assert.doesNotMatch(await warnings(b, relay), /ack unconfirmed/);
  send("two");
  await relayDrainOutbox(a, relay);
  assert.equal(await relayPull(b, relay, fetch, now + 6_000), 1);
  assert.equal(b.inbox("bob").length, 2);
});

test("T879: invalid sequence order and a throwing receiver cannot discard queued mail", async (t) => {
  const { a, b, relay, send, queued } = await pairedRelay(t);
  send("one"); send("two");
  await relayDrainOutbox(a, relay);
  const now = Date.now(), receive = b.receive.bind(b);
  const reordered: typeof fetch = async (input, init) => {
    const response = await fetch(input, init);
    if (!String(input).includes("/messages?")) return response;
    const page = await response.json() as { items: unknown[] };
    page.items.reverse();
    return Response.json(page);
  };
  assert.equal(await relayPull(b, relay, reordered, now), 0);
  b.receive = () => { throw new Error("disk busy"); };
  assert.equal(await relayPull(b, relay, fetch, now + 60_000), 0);
  assert.equal(queued().length, 2);
  b.receive = receive;
  assert.equal(await relayPull(b, relay, fetch, now + 120_000), 2);
  assert.equal(queued().length, 0);
});

test("T879: a permanently malformed item is recorded before ack and cannot block the next item", async (t) => {
  const { a, b, relay, send, queued } = await pairedRelay(t);
  send("bad"); send("tampered"); send("good");
  await relayDrainOutbox(a, relay);
  const id = queued()[0].envelope.id;
  const malformed: typeof fetch = async (input, init) => {
    if (String(input).endsWith("/ack")) {
      const row = b.store.db.prepare("SELECT item_id,reason FROM relay_quarantine WHERE relay=? ORDER BY seq LIMIT 1").get(relay);
      assert.equal(row?.item_id, id);
      assert.match(String(row?.reason), /bad from/);
      assert.equal(b.store.db.prepare("SELECT COUNT(*) n FROM relay_quarantine WHERE reason='rejected:bad signature'").get()?.n, 1);
      assert.equal(b.store.db.prepare("SELECT COUNT(*) n FROM audit WHERE event='relay.quarantined'").get()?.n, 2);
    }
    const r = await fetch(input, init);
    if (!String(input).includes("/messages?")) return r;
    const page = await r.json() as { items: { envelope: { from: unknown; subject: string } }[] };
    page.items[0].envelope.from = null;
    page.items[1].envelope.subject += "!";
    return Response.json(page);
  };
  assert.equal(await relayPull(b, relay, malformed), 1);
  assert.equal(queued().length, 0);
  assert.equal(b.inbox("bob").length, 1);
});

test("relayDrainOutbox refuses to push plaintext when the peer published no enc key", async (t) => {
  const homes = [mkdtempSync(join(tmpdir(), "mbx-rc2-a-")), mkdtempSync(join(tmpdir(), "mbx-rc2-b-"))];
  const a = new MbxNode(homes[0], { host: "alpha" }), b = new MbxNode(homes[1], { host: "beta" });
  const core = new RelayCore();
  const server = await startRelayServer(core, 0, "127.0.0.1");
  t.after(() => { a.close(); b.close(); homes.forEach((h) => rmSync(h, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); return new Promise<void>((r) => server.close(() => r())); });
  const relay = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  pair(a, b, "unused");
  await relayEnrol(a, relay);
  await relayEnrol(b, relay);
  // strip beta's enc advertisements (the v1 pair and the signed v2 record): without one the relay must not carry bodies
  (core.store as SqliteRelayStore).db.prepare("DELETE FROM enc_ads WHERE host_name='beta'").run();
  (core.store as SqliteRelayStore).db.prepare("DELETE FROM enc_ad_records WHERE host_pubkey=?").run(b.key.publicKey);
  a.send({ from: "alice", to: ["bob@beta"], subject: "x", body: "plaintext must not flow" });
  const drained = await relayDrainOutbox(a, relay);
  assert.deepEqual(drained, { pushed: 0, failed: 1 });
  assert.equal(core.inspect(b.key.publicKey).length, 0, "no plaintext ever reaches the relay");
  assert.equal(a.store.db.prepare("SELECT COUNT(*) n FROM outbox").get()!.n, 1, "mail stays queued for a later retry");
});

test("agentmbx relay set/unset writes config.json for the next daemon start", async (t) => {
  const { execFileSync } = await import("node:child_process");
  const home = mkdtempSync(join(tmpdir(), "mbx-relaycli-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const bin = join(import.meta.dirname, "../bin/agentmbx.js");
  const env = { ...process.env, MBX_HOME: home, MBX_NO_DESKTOP: "1" } as Record<string, string>;
  const read = () => JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { relay?: string };
  execFileSync(process.execPath, [bin, "relay", "set", "http://relay:7374"], { env, stdio: "pipe" });
  assert.equal(read().relay, "http://relay:7374");
  execFileSync(process.execPath, [bin, "relay", "unset"], { env, stdio: "pipe" });
  assert.equal(read().relay, undefined);
});

test("a relay cannot substitute a peer's enc key: a client squatting the peer's host name never gets the body (T032)", async (t) => {
  const homes = [0, 1, 2].map((i) => mkdtempSync(join(tmpdir(), `mbx-rc3-${i}-`)));
  const a = new MbxNode(homes[0], { host: "alpha" }), b = new MbxNode(homes[1], { host: "beta" });
  const m = new MbxNode(homes[2], { host: "beta" }); // mallory: its own key, claiming the name beta at the relay
  const core = new RelayCore();
  const server = await startRelayServer(core, 0, "127.0.0.1");
  t.after(() => { a.close(); b.close(); m.close(); homes.forEach((h) => rmSync(h, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); return new Promise<void>((r) => server.close(() => r())); });
  const relay = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  pair(a, b, "unused");
  assert.equal(await relayEnrol(a, relay), true);
  assert.equal(await relayEnrol(b, relay), true);
  assert.equal(await relayEnrol(m, relay), true, "names are labels: another key may enrol the name beta (several owners have one)");
  assert.equal(core.getEncAd("beta"), null, "two hosts named beta: a name lookup is ambiguous and answers nothing");
  // and a relay that lies outright: beta's own enc ad row now carries mallory's key (a compromised store)
  (core.store as SqliteRelayStore).db.prepare("UPDATE enc_ads SET enc_pub=? WHERE host_pubkey=?").run(m.encKey.publicKey, b.key.publicKey);
  assert.equal(core.getEncAdByKey(b.key.publicKey)?.enc_pub, m.encKey.publicKey);
  a.send({ from: "alice", to: ["bob@beta"], subject: "x", body: "for beta only" });
  await relayDrainOutbox(a, relay);
  for (const pub of [b.key.publicKey, m.key.publicKey]) for (const { envelope: e } of core.inspect(pub)) {
    let opened: string | null = null;
    try { opened = openBody(e.enc!, m.encKey.privateKey, e.id); } catch { /* sealed for someone else */ }
    assert.equal(opened, null, "mail for beta is never sealed to mallory's key");
  }
  assert.equal(a.store.db.prepare("SELECT COUNT(*) n FROM outbox").get()!.n, 1, "an unverifiable key keeps the mail queued");
});

test("a relayed enc key signed by the pinned host key is used when the LAN never supplied one (T032)", async (t) => {
  const homes = [mkdtempSync(join(tmpdir(), "mbx-rc4-a-")), mkdtempSync(join(tmpdir(), "mbx-rc4-b-"))];
  const a = new MbxNode(homes[0], { host: "alpha" }), b = new MbxNode(homes[1], { host: "beta" });
  const core = new RelayCore();
  const server = await startRelayServer(core, 0, "127.0.0.1");
  t.after(() => { a.close(); b.close(); homes.forEach((h) => rmSync(h, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); return new Promise<void>((r) => server.close(() => r())); });
  const relay = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  pair(a, b, "unused");
  await relayEnrol(a, relay); await relayEnrol(b, relay);
  assert.equal(a.peer("beta")!.enc_pub ?? null, null);
  a.send({ from: "alice", to: ["bob@beta"], subject: "x", body: "verified relay key" });
  assert.deepEqual(await relayDrainOutbox(a, relay), { pushed: 1, failed: 0 });
  assert.equal(await relayPull(b, relay), 1);
  assert.match(b.inbox("bob")[0].body, /verified relay key/);
});
