// H1 (relay-cf CLIENT-HOOKS.md): the daemon's relay pass honours the relay's advertised min_poll_ms, backs off while idle,
// still pushes due outbound work on the next tick, and holds for a 429's Retry-After.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { MbxNode } from "../src/node.ts";
import { RelayCore, startRelayServer } from "../src/relay.ts";
import { _resetRelayPaceForTests, advertisedMinPoll, relayDue, relayPollMs, relayTick } from "../src/relay-pace.ts";
import { retryAfterMs } from "../src/relay-stateless.ts";

const pair = (a: MbxNode, b: MbxNode) => {
  a.addApprovedPeer({ host: b.host, pubkey: b.key.publicKey, owner_pubkey: null, addr: "127.0.0.1:1" }, "fixture");
  b.addApprovedPeer({ host: a.host, pubkey: a.key.publicKey, owner_pubkey: null, addr: "127.0.0.1:1" }, "fixture");
};

/** A real local relay behind a fetch that advertises min_poll_ms, counts every relay request, and can answer 429. */
async function world(t: { after: (fn: () => unknown) => void }, minPoll: number | null) {
  _resetRelayPaceForTests();
  const homes = [mkdtempSync(join(tmpdir(), "mbx-pace-a-")), mkdtempSync(join(tmpdir(), "mbx-pace-b-"))];
  const a = new MbxNode(homes[0], { host: "alpha" }), b = new MbxNode(homes[1], { host: "beta" });
  pair(a, b); b.registerAgent("bob"); a.registerAgent("alice");
  const server = await startRelayServer(new RelayCore(), 0, "127.0.0.1");
  t.after(() => { a.close(); b.close(); homes.forEach((h) => rmSync(h, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); return new Promise<void>((r) => server.close(() => r())); });
  const relay = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const calls: string[] = [];
  let limit: string | null = null;
  const f: typeof fetch = async (input, init) => {
    calls.push((init?.method ?? "GET") + " " + new URL(String(input)).pathname);
    if (limit !== null) return new Response(JSON.stringify({ error: "rate limited" }), { status: 429, headers: { "retry-after": limit } });
    const res = await fetch(input, init);
    if (minPoll === null || !String(input).endsWith("/v2/relay/info") || res.status !== 200) return res;
    const j = await res.json() as { limits: Record<string, unknown> };
    j.limits.min_poll_ms = minPoll;
    return new Response(JSON.stringify(j), { status: 200, headers: { "content-type": "application/json" } });
  };
  return { a, b, relay, f, calls, setLimit: (v: string | null) => { limit = v; } };
}

test("H1 AC1 idle: 60 ticks over 120 s with min_poll_ms=30000 make at most 8 relay requests after the first pass", async (t) => {
  const { a, relay, f, calls } = await world(t, 30_000);
  const t0 = Date.parse("2026-12-10T16:00:00Z");
  const first = await relayTick(a, relay, { now: t0, f, env: {} });
  assert.equal(first.ran && first.mode, "v2");
  assert.equal(advertisedMinPoll(a, relay), 30_000, "relayOpen kept the advertised floor");
  assert.equal(relayPollMs(a, relay, {}), 30_000);
  const setup = calls.length; // enrolment and enc-key publish happen once
  const passes: number[] = [];
  for (let i = 1; i < 60; i++) { const r = await relayTick(a, relay, { now: t0 + i * 2000, f, env: {} }); if (r.ran) passes.push(i * 2); }
  const steady = calls.length - setup;
  assert.ok(steady <= 8, "relay requests in 120 s idle: " + steady + " " + JSON.stringify(calls.slice(setup)));
  assert.deepEqual(passes, [30, 90], "30 s floor, then doubled while idle");
  // the idle backoff is capped at 4x the floor
  let last = 118;
  const later: number[] = [];
  for (let s = 120; s <= 1000; s += 2) { const r = await relayTick(a, relay, { now: t0 + s * 1000, f, env: {} }); if (r.ran) { later.push(s - last); last = s; } }
  assert.ok(later.length >= 6 && later.slice(2).every((d) => d === 60), "absolute idle cap 60 s (4x the 30 s floor would be 120 s): " + later.join(","));
});

test("H1 AC2 a queued outbound row is pushed on the very next tick, inside the idle interval, and the pace resets", async (t) => {
  const { a, b, relay, f } = await world(t, 30_000);
  const t0 = Date.now();
  await relayTick(b, relay, { now: t0, f, env: {} }); // beta enrols and publishes its enc key
  await relayTick(a, relay, { now: t0, f, env: {} });
  assert.equal((await relayTick(a, relay, { now: t0 + 2000, f, env: {} })).ran, false);
  a.send({ from: "alice", to: ["bob@beta"], subject: "over the relay", body: "hi" });
  a.store.db.prepare("UPDATE outbox SET attempts=2, next_at=?").run(new Date(t0 - 1000).toISOString());
  const due = relayDue(a, relay, t0 + 4000, {});
  assert.deepEqual([due.due, due.why], [true, "outbound"]);
  const r = await relayTick(a, relay, { now: t0 + 4000, f, env: {} });
  assert.ok(r.ran && r.moved >= 1, JSON.stringify(r));
  assert.equal(Number((a.store.db.prepare("SELECT COUNT(*) c FROM outbox").get() as { c: number }).c), 0, "the relay took it");
  assert.equal((await relayTick(a, relay, { now: t0 + 6000, f, env: {} })).ran, false, "nothing else due: back to the interval");
});

test("H1 AC3 a relay that advertises nothing keeps today's 2 s pace (MBX_RELAY_POLL_MS raises it); idle backoff caps at 4x", async (t) => {
  const { a, relay, f } = await world(t, null);
  const t0 = Date.now();
  const ran: number[] = [];
  for (let i = 0; i < 10; i++) if ((await relayTick(a, relay, { now: t0 + i * 2000, f, env: {} })).ran) ran.push(i * 2);
  assert.equal(advertisedMinPoll(a, relay), 0);
  assert.deepEqual(ran.slice(0, 3), [0, 2, 6], "2 s, then 4 s while idle");
  assert.equal(relayDue(a, relay, t0 + 100_000, {}).interval_ms, 8000, "cap 4 x 2 s");
  assert.equal(relayPollMs(a, relay, { MBX_RELAY_POLL_MS: "10000" }), 10_000);
  assert.equal(relayDue(a, relay, t0 + 100_000, { MBX_RELAY_IDLE_FACTOR: "1" }).interval_ms, 2000, "factor 1 turns backoff off");
});

test("H1 AC4 a 429 holds every relay request, outbound included, until Retry-After", async (t) => {
  const { a, relay, f, calls, setLimit } = await world(t, 30_000);
  const t0 = Date.now();
  await relayTick(a, relay, { now: t0, f, env: {} });
  setLimit("60");
  const limited = await relayTick(a, relay, { now: t0 + 30_000, f, env: {} });
  assert.equal(limited.ran && limited.mode, "skip");
  setLimit(null);
  const n = calls.length;
  a.send({ from: "alice", to: ["bob@beta"], subject: "s", body: "b" });
  a.store.db.prepare("UPDATE outbox SET attempts=2, next_at=?").run(new Date(t0).toISOString());
  for (let s = 32; s < 90; s += 2) assert.equal((await relayTick(a, relay, { now: t0 + s * 1000, f, env: {} })).ran, false, "held at +" + s + " s");
  assert.equal(calls.length, n);
  assert.equal((await relayTick(a, relay, { now: t0 + 90_000, f, env: {} })).ran, true);
  assert.equal(retryAfterMs("120"), 120_000);
  assert.equal(retryAfterMs("99999"), 3_600_000);
  assert.equal(retryAfterMs("soon"), null);
  assert.equal(retryAfterMs("Sat, 02 Jan 2027 06:00:30 GMT", Date.parse("2027-01-02T06:00:00Z")), 30_000, "an HTTP date");
});

test("review nits: the idle backoff has an absolute cap, and the pace survives a restart", async (t) => {
  const { a, relay, f } = await world(t, 30_000);
  const t0 = Date.parse("2026-12-10T16:00:00Z");
  for (let i = 0; i < 60; i++) await relayTick(a, relay, { now: t0 + i * 2000, f, env: {} });
  assert.equal(relayDue(a, relay, t0 + 1_000_000, {}).interval_ms, 60_000, "4 x 30 s would be 120 s; the absolute cap is 60 s");
  assert.equal(relayDue(a, relay, t0 + 1_000_000, { MBX_RELAY_IDLE_MAX_MS: "90000" }).interval_ms, 90_000);
  // a relay whose floor is above the cap keeps its floor
  const w2 = await world(t, 300_000);
  await relayTick(w2.a, w2.relay, { now: t0, f: w2.f, env: {} });
  assert.equal(relayDue(w2.a, w2.relay, t0 + 1_000_000, {}).interval_ms >= 300_000, true);
  // restart: forget the in-memory pace; the persisted one still holds the next pass back
  const before = relayDue(a, relay, t0 + 119_000, {});
  _resetRelayPaceForTests();
  const after = relayDue(a, relay, t0 + 119_000, {});
  assert.deepEqual([after.due, after.why], [before.due, before.why]);
  assert.notEqual(after.why, "first", "a restarted daemon does not run a pass at once");
});
