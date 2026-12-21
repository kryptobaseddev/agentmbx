// T928. Exercise production v2 and replay against temporary hosts only. Transport
// settlement, capture and application acknowledgement are three independent facts.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { assertCatchupFresh, commitCatchup, initCatchup, missedCount, readCatchup, restartCatchup, RESYNC_HORIZON_DAYS, RESYNC_HORIZON_MS } from "../src/catchup.ts";
import { RESYNC_HORIZON_MS as ROOT_HORIZON_MS } from "../src/core.ts";
import { generateKeyPair } from "../src/crypto.ts";
import { IdentityLeases, inspectLeaseProcess } from "../src/identity-leases.ts";
import { MbxNode } from "../src/node.ts";
import { SqliteRelayStore } from "../src/relay-store.ts";
import { relayOpen, relayPushOutbox, relayPushReceipts, relayReceive, relaySettle } from "../src/relay-v2.ts";
import { DEDUP_GRACE_DAYS, DEFAULT_QUOTA, RelayCore, startRelayServer } from "../src/relay.ts";
import { encodeReplayFrame, parseReplayFrame, replayMaximum, type ReplayPage } from "../src/replay.ts";

function claim(node: MbxNode, name: string) {
  return new IdentityLeases(node.store).claim(name, {
    pid: process.pid, start: inspectLeaseProcess(process.pid).start!, keyFp: "aaaa-bbbb-cccc-dddd", cli: "test", sessionId: name,
  }).token;
}

// Same unfiltered snapshot boundary as mbx_catchup. A second call without
// commit reads the same page. Never assume a dense global visibility sequence.
function resume(node: MbxNode, name: string, token: string, limit: number) {
  const record = readCatchup(node.store, name);
  assert.ok(record);
  const cursor = encodeReplayFrame({ v: 1, mailbox: name, epoch: record.epoch, filter: record.filter,
    position: record.position, end: replayMaximum(node.store, name) });
  return node.replay(name, token, { cursor, limit, maxBytes: 262144 });
}

const ids = (page: ReplayPage) => page.messages.map(m => m.id);
const elapsed = (start: number) => +(performance.now() - start).toFixed(2);

// Test oracle for a closed fixture with known arrivals and no pruning, aliases or
// archive. In production a missing inbox row alone cannot certify completion.
function progress(node: MbxNode, name: string, ordered: string[]) {
  const open = new Set(node.inbox(name).map(m => m.id));
  const hole = ordered.findIndex(id => open.has(id));
  return { uncaptured: missedCount(node.store, name).missed, open: open.size, floor: hole < 0 ? ordered.length : hole };
}

test("T928: a lost accept, offline reader and host restarts preserve one copy per recipient and independent progress", async t => {
  const dir = mkdtempSync(join(tmpdir(), "mbx-consumers-"));
  const host = (name: string) => new MbxNode(join(dir, name), { host: name });
  let a = host("alpha"), b = host("beta");
  const db = new SqliteRelayStore(join(dir, "relay.db"));
  const core = new RelayCore({ maxPull: 1 }, { store: db, key: generateKeyPair() });
  const server = await startRelayServer(core, 0, "127.0.0.1");
  t.after(async () => {
    await new Promise<void>(resolve => server.close(() => resolve()));
    db.close(); a.close(); b.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  });
  for (const [local, peer] of [[a, b], [b, a]]) {
    local.addApprovedPeer({ host: peer.host, pubkey: peer.key.publicKey, owner_pubkey: null, addr: "127.0.0.1:1" }, "fixture");
  }
  a.registerAgent("alice");
  for (const name of ["bob", "cara"]) {
    b.registerAgent(name);
    initCatchup(b.store, name, null, "fixture");
  }
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const open = async (node: MbxNode, f: typeof fetch = fetch) => {
    const session = await relayOpen(node, url, f);
    assert.ok(session);
    return session;
  };
  let blocked = 0, lost = 0;
  const offline = await open(b, async (input, init) => {
    if (String(input).includes("/v2/relay/items?")) { blocked++; throw new Error("offline"); }
    return fetch(input, init);
  });
  const sender = await open(a, async (input, init) => {
    const res = await fetch(input, init);
    if (init?.method === "POST" && String(input).endsWith("/v2/relay/items") && res.ok) {
      await res.arrayBuffer(); lost++; throw new Error("response lost after commit");
    }
    return res;
  });
  const send = (key: string) => a.send({ from: "alice", to: ["bob@beta", "cara@beta"], kind: "request", subject: "check", body: "same content" },
    undefined, undefined, undefined, undefined, { key }).envelope;
  const start = performance.now();
  const requests = [send("one"), send("two")];
  const [first, second] = requests.map(e => e.id);
  assert.notEqual(first, second, "two intentional sends with identical content");
  // Only the LAN retry timer is accelerated. All v2 requests cross loopback HTTP.
  a.store.db.prepare("UPDATE outbox SET attempts=2, next_at=?").run(new Date(0).toISOString());
  assert.equal((await relayPushOutbox(a, sender)).accepted, 0);
  assert.equal(lost, 1);
  // Relay positions are clock-floored. Compare the actual item identities,
  // sequence numbers and accepted bytes across retries, never count by seq.
  const queued = () => db.pull(b.key.publicKey, 0, 3).map(({ item_id, seq, wire_hash }) => ({ item_id, seq, wire_hash }));
  const before = queued();
  assert.deepEqual(before.map(item => item.item_id).sort(), [first, second].sort());
  assert.ok(before[0].seq < before[1].seq);
  assert.equal(await relayReceive(b, offline), 0);
  assert.ok(blocked > 0);
  assert.equal(b.inbox("bob").length, 0);
  a.close(); a = host("alpha");
  assert.throws(() => send("one"), { code: "IDEMPOTENT_DUPLICATE", id: first });
  const sa = await open(a);
  assert.equal((await relayPushOutbox(a, sa)).accepted, 2);
  assert.deepEqual(queued(), before, "wire retries did not allocate new positions");
  assert.equal(relaySettle(a).settled, 0, "acceptance is not delivery");
  const online = await open(b);
  // Fail exactly between local delivery and the positive relay checkpoint.
  // This connection-local trigger disappears when the temporary host closes.
  b.store.db.exec(`CREATE TEMP TRIGGER interrupt BEFORE INSERT ON relay_position
    WHEN NEW.received_through > 0 BEGIN SELECT RAISE(ABORT, 'interrupted checkpoint'); END`);
  await assert.rejects(relayReceive(b, online), /interrupted checkpoint/);
  const visible = b.inbox("bob");
  assert.equal(visible.length, 1);
  const delivered = requests.find(e => e.id === visible[0].id);
  assert.ok(delivered);
  assert.equal(core.pullItems(b.key.publicKey).items[0].item_id, delivered.id);
  b.close(); b = host("beta");
  assert.equal(b.receive(delivered, "alpha"), "duplicate", "late direct delivery of the same request");
  assert.deepEqual(b.inbox("bob").map(m => m.id), [delivered.id]);
  const reconnect = performance.now();
  const sb = await open(b);
  assert.equal(await relayReceive(b, sb), 1, "only the other request is new on replay");
  const visibleMs = elapsed(reconnect);
  assert.equal(await relayReceive(b, sb), 0);
  assert.equal(core.pullItems(b.key.publicKey).items.length, 0);
  b.store.db.prepare("UPDATE receipt_outbox SET attempts=2, next_at=?").run(new Date(0).toISOString());
  assert.ok(await relayPushReceipts(b, sb) >= 2);
  await relayReceive(a, sa);
  assert.deepEqual(relaySettle(a), { settled: 2, unconfirmed: 0 });
  const settledMs = elapsed(start);

  const token = claim(b, "bob");
  const ordered = ids(b.replay("bob", token));
  assert.deepEqual([...ordered].sort(), [first, second].sort());
  assert.deepEqual(ids(b.replay("cara", claim(b, "cara"))), ordered);
  const slow = progress(b, "cara", ordered);
  assert.deepEqual(slow, { uncaptured: 2, open: 2, floor: 0 });
  const page = resume(b, "bob", token, 1);
  assert.ok(page.has_more);
  assert.deepEqual(ids(resume(b, "bob", token, 1)), ids(page));
  assert.throws(() => commitCatchup(b.store, "cara", page.next_cursor, "fixture"), { code: "CURSOR_SCOPE_MISMATCH" });
  const capture = join(dir, "page.json");
  writeFileSync(capture, JSON.stringify(page), { flush: true });
  commitCatchup(b.store, "bob", page.next_cursor, "fixture");
  b.close(); b = host("beta");
  assert.ok(commitCatchup(b.store, "bob", page.next_cursor, "fixture").noop);
  const leases = new IdentityLeases(b.store);
  assert.equal(leases.release("bob", token), true);
  const successor = claim(b, "bob");
  const next = resume(b, "bob", successor, 1);
  assert.deepEqual([...ids(JSON.parse(readFileSync(capture, "utf8"))), ...ids(next)], ordered);
  assert.deepEqual(progress(b, "bob", ordered), { uncaptured: 1, open: 2, floor: 0 });
  writeFileSync(join(dir, "next.json"), JSON.stringify(next), { flush: true });
  const commit = (held: string) => leases.withHeld("bob", held,
    () => commitCatchup(b.store, "bob", next.next_cursor, "fixture"));
  assert.throws(() => commit(token), { code: "IDENTITY_LEASE_LOST" });
  assert.equal(missedCount(b.store, "bob").missed, 1);
  assert.equal(commit(successor).noop, false);
  b.ack(ordered[1], "bob");
  const gap = progress(b, "bob", ordered);
  assert.deepEqual(gap, { uncaptured: 0, open: 1, floor: 0 });
  b.ack(ordered[0], "bob");
  const done = progress(b, "bob", ordered);
  assert.deepEqual(done, { uncaptured: 0, open: 0, floor: 2 });
  assert.deepEqual(progress(b, "cara", ordered), slow);

  // The proposed sync client must require reconciliation at the horizon.
  // The relay uses a strict cutoff, so its tombstone survives equality only.
  const lookup = () => db.dedup(a.key.publicKey, first, b.key.publicKey);
  const tombstone = lookup();
  assert.ok(tombstone);
  const days = core.quota.retentionDays + DEDUP_GRACE_DAYS;
  assert.equal(days, RESYNC_HORIZON_DAYS, "the shared resync horizon is the relay's dedup horizon");
  const boundary = Date.parse(tombstone.accepted_at) + days * 86_400_000;
  core.sweep(boundary);
  assert.deepEqual(lookup(), tombstone);
  core.sweep(boundary + 1);
  assert.equal(lookup(), null);
  assert.deepEqual(progress(b, "cara", ordered), slow, "relay expiry never settles work");
  console.log("T928 loopback", JSON.stringify({ visibleMs, settledMs, gap, done, slow }));
});

test("T928: a durable checkpoint fetches just the new suffix at several backlog sizes", t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-suffix-"));
  const n = new MbxNode(home, { host: "edge" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  const token = claim(n, "reader");
  initCatchup(n.store, "reader", null, "fixture");
  const send = () => n.send({ from: "writer", to: ["reader"], subject: "update", body: "delta" }).envelope.id;
  const history: string[] = [];
  const bytes = (page: ReplayPage) => Buffer.byteLength(JSON.stringify(page));
  for (const prior of [1, 16, 128]) {
    while (history.length < prior) history.push(send());
    const checkpoint = resume(n, "reader", token, 200);
    assert.equal(checkpoint.has_more, false);
    assert.deepEqual(ids(checkpoint), history.slice(history.length - missedCount(n.store, "reader").missed));
    commitCatchup(n.store, "reader", checkpoint.next_cursor, "fixture");
    history.push(send());
    const start = performance.now();
    const all = n.replay("reader", token, { limit: 200, maxBytes: 262144 });
    const fullMs = elapsed(start);
    const since = performance.now();
    const delta = resume(n, "reader", token, 200);
    const deltaMs = elapsed(since);
    assert.equal(all.has_more || delta.has_more, false);
    assert.deepEqual(ids(all), history);
    assert.deepEqual(delta.messages, all.messages.slice(prior));
    assert.equal(delta.messages.length, 1);
    assert.deepEqual(parseReplayFrame(delta.next_cursor), parseReplayFrame(all.next_cursor));
    assert.ok(bytes(delta) < bytes(all));
    console.log("T928 suffix", JSON.stringify({ prior, fullBytes: bytes(all), deltaBytes: bytes(delta), fullMs, deltaMs }));
  }
});

// T943: the consumer side of the shared horizon. Fake clock: every call takes an explicit `now`, and each
// message's arrival time is pinned, so the horizon arithmetic never depends on the wall clock.
const DAY = 86_400_000;
const t0 = Date.parse("2026-01-01T00:00:00Z");
function horizonHost(t: { after: (f: () => void) => void }, names: string[]) {
  const home = mkdtempSync(join(tmpdir(), "mbx-resync-"));
  const n = new MbxNode(home, { host: "edge" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5 }); });
  const tokens = Object.fromEntries(names.map(name => [name, claim(n, name)]));
  for (const name of names) initCatchup(n.store, name, null, "fixture", t0);
  const send = (to: string[], subject: string, at = t0) => {
    const id = n.send({ from: "writer", to, subject, body: "b" }).envelope.id;
    n.store.db.prepare("UPDATE messages SET received_at=? WHERE id=?").run(new Date(at).toISOString(), id);
    return id;
  };
  // The mbx_catchup fetch: the horizon check, then a page from the stored checkpoint.
  const fetch = (name: string, now: number) => {
    assertCatchupFresh(n.store, name, readCatchup(n.store, name)!, now);
    return resume(n, name, tokens[name]!, 200);
  };
  return { n, send, fetch };
}

test("T943: a checkpoint away at or beyond the shared horizon answers RESYNC_REQUIRED, and restart now recovers without skipping silently or re-delivering", t => {
  assert.equal(RESYNC_HORIZON_DAYS, DEFAULT_QUOTA.retentionDays + DEDUP_GRACE_DAYS);
  assert.equal(RESYNC_HORIZON_MS, RESYNC_HORIZON_DAYS * DAY);
  assert.equal(ROOT_HORIZON_MS, RESYNC_HORIZON_MS, "cleo sync imports the same value from the package root");
  // reader and twin receive the same mail; twin returns 1 ms inside the horizon, reader at it.
  const { n, send, fetch } = horizonHost(t, ["reader", "twin"]);
  const both = ["reader", "twin"];
  const captured = send(both, "captured");
  for (const name of both) commitCatchup(n.store, name, fetch(name, t0).next_cursor, "fixture", t0);
  n.ack(captured, "reader");
  const open = send(both, "open"), handled = send(both, "handled");
  n.ack(handled, "reader");

  // One millisecond inside the horizon: the real fetch and commit paths work as before.
  const inside = t0 + RESYNC_HORIZON_MS - 1;
  const page = fetch("twin", inside);
  assert.deepEqual(ids(page), [open, handled]);
  assert.equal(commitCatchup(n.store, "twin", page.next_cursor, "fixture", inside).noop, false);
  assert.equal(missedCount(n.store, "twin").missed, 0);

  // At the horizon: a typed refusal for fetch and commit; nothing moves.
  const checkpoint = readCatchup(n.store, "reader")!;
  const at = t0 + RESYNC_HORIZON_MS;
  const refusal = { code: "RESYNC_REQUIRED", resync_required: { reason: "away_past_horizon", away_ms: RESYNC_HORIZON_MS, horizon_ms: RESYNC_HORIZON_MS,
    last_captured_at: new Date(t0).toISOString(), position: checkpoint.position, missed: 2 } };
  assert.throws(() => fetch("reader", at), refusal);
  assert.throws(() => commitCatchup(n.store, "reader", encodeReplayFrame({ v: 1, epoch: checkpoint.epoch, mailbox: "reader", filter: checkpoint.filter, position: replayMaximum(n.store, "reader"), end: replayMaximum(n.store, "reader") }), "fixture", at), refusal);
  assert.deepEqual(readCatchup(n.store, "reader"), checkpoint, "a refused commit never advances");
  assert.throws(() => fetch("reader", t0 + 40 * DAY), { code: "RESYNC_REQUIRED" });

  // Recovery: an explicit restart reports what it passes over and the open mail, then a fresh cursor at the end.
  const restarted = restartCatchup(n.store, "reader", "now", "fixture", at);
  assert.deepEqual(restarted.skipped, { visible: 2, pruned: 0 }, "the passed-over positions are counted, never silent");
  assert.deepEqual(restarted.open, { total: 1, ids: [open] }, "the open mail is the reconcile snapshot");
  assert.equal(restarted.position, replayMaximum(n.store, "reader"));
  assert.equal(restarted.updated_at, at);
  const audit = n.store.db.prepare("SELECT detail FROM audit WHERE event='catchup.restart' ORDER BY rowid DESC LIMIT 1").get() as { detail: string };
  assert.match(audit.detail, /"skipped":\{"visible":2,"pruned":0\}/);
  assert.deepEqual(ids(fetch("reader", at)), [], "nothing captured or passed over comes back as new");
  const next = send(["reader"], "after resync", at);
  assert.deepEqual(ids(fetch("reader", at)), [next]);
  assert.deepEqual(n.inbox("reader").map(m => m.id), [open, next], "a restart acks nothing");
});

test("T943: a caught-up mailbox idle past the horizon is never refused, but late mail after a partition is", t => {
  const { n, send, fetch } = horizonHost(t, ["idle", "partitioned"]);
  send(["idle", "partitioned"], "captured");
  for (const name of ["idle", "partitioned"]) commitCatchup(n.store, name, fetch(name, t0).next_cursor, "fixture", t0);
  // A no-op commit leaves updated_at at t0; with nothing after the checkpoint that is not an absence.
  const page = fetch("idle", t0 + 10 * DAY);
  assert.equal(commitCatchup(n.store, "idle", page.next_cursor, "fixture", t0 + 10 * DAY).noop, true);
  assert.equal(readCatchup(n.store, "idle")!.updated_at, t0);
  for (const now of [t0 + RESYNC_HORIZON_MS, t0 + 40 * DAY]) assert.deepEqual(ids(fetch("idle", now)), []);
  assert.equal(commitCatchup(n.store, "idle", page.next_cursor, "fixture", t0 + 40 * DAY).noop, true);
  // Partition return: offline 30 days, then the host pulls late mail with a fresh local arrival time. Mail the relay
  // dropped meanwhile never arrives, so paging what did arrive would skip silently: it must answer RESYNC_REQUIRED.
  const back = t0 + 30 * DAY;
  send(["partitioned"], "late after the partition", back);
  assert.throws(() => fetch("partitioned", back), { code: "RESYNC_REQUIRED", resync_required: { reason: "away_past_horizon", away_ms: 30 * DAY,
    horizon_ms: RESYNC_HORIZON_MS, last_captured_at: new Date(t0).toISOString(), position: readCatchup(n.store, "partitioned")!.position, missed: 1 } });
});
