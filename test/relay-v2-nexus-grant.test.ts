// G14: the daemon's relay-v2 hops carry this host's Nexus grant (x-mbx-grant) when relay_grant names that relay, so a
// daemon-backed host is admitted on a Nexus-grant project (relay-cf NEXUS_PROJECTS). Fail closed without an in-date grant;
// relays without relay_grant see exactly the old headers; the grant is never stored, logged or shown.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { MbxNode } from "../src/node.ts";
import { verifyData } from "../src/crypto.ts";
import { RelayCore, startRelayServer } from "../src/relay.ts";
import { relayOpen, relayPushOutbox, relayReceive, relayRoute, relayState } from "../src/relay-v2.ts";
import { _resetRelayGrantsForTests, relayGrantChecks, relayGrantState } from "../src/relay-grant.ts";
import { createNexusHostGrantSource, NexusHostGrantError } from "../src/nexus-host-grant.ts";
import * as statelessRelay from "../src/relay-stateless.ts";

const NEXUS = "https://nexus.test";
const ENROLMENT = "0b5e2a8c-5d4e-4f7a-9c1b-2d3e4f5a6b7c";
const b64u = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
let jti = 0;
/** A grant_v1-shaped JWS (the local relay does not verify Nexus signatures; relay-cf does). */
const mkGrant = (pub: string, o: { exp?: number; host_name?: string; project_ids?: string[] } = {}) =>
  `${b64u({ alg: "EdDSA", typ: "grant_v1", kid: "k1" })}.${b64u({ iss: NEXUS, sub: "host-1", enrolment_id: ENROLMENT, org_id: "org-1", project_ids: o.project_ids ?? ["cleo"],
    ed25519_pub: pub, x25519_pub: "x", trust_class: "local-host", iat: Math.floor(Date.now() / 1000), exp: o.exp ?? Math.floor(Date.now() / 1000) + 86_400, jti: `j${++jti}`,
    ...(o.host_name ? { host_name: o.host_name } : {}) })}.c2ln`;

type Answer = { status: number; body: unknown } | "throw";
interface Seen { url: string; headers: Record<string, string> }
const nowS = () => Math.floor(Date.now() / 1000);

async function world(t: { after: (fn: () => unknown) => void }) {
  _resetRelayGrantsForTests();
  const homes = [mkdtempSync(join(tmpdir(), "mbx-g14-a-")), mkdtempSync(join(tmpdir(), "mbx-g14-b-"))];
  const a = new MbxNode(homes[0], { host: "alpha" }), b = new MbxNode(homes[1], { host: "beta" });
  a.addApprovedPeer({ host: b.host, pubkey: b.key.publicKey, owner_pubkey: null, addr: "127.0.0.1:1" }, "fixture");
  b.addApprovedPeer({ host: a.host, pubkey: a.key.publicKey, owner_pubkey: null, addr: "127.0.0.1:1" }, "fixture");
  b.registerAgent("bob"); a.registerAgent("alice");
  const core = new RelayCore();
  const server = await startRelayServer(core, 0, "127.0.0.1");
  t.after(() => { a.close(); b.close(); homes.forEach((h) => rmSync(h, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })); return new Promise<void>((r) => server.close(() => r())); });
  const relay = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const relayHops: Seen[] = [], nexusCalls: Seen[] = [];
  const answers: Answer[] = [];
  const f: typeof fetch = async (input, init) => {
    const url = String(input), headers = Object.fromEntries(Object.entries((init?.headers ?? {}) as Record<string, string>).map(([k, v]) => [k.toLowerCase(), String(v)]));
    if (url.startsWith(NEXUS)) {
      nexusCalls.push({ url, headers });
      const ans = answers.length > 1 ? answers.shift()! : answers[0];
      if (!ans || ans === "throw") throw new Error("connect ECONNREFUSED");
      return new Response(JSON.stringify(ans.body), { status: ans.status, headers: { "content-type": "application/json" } });
    }
    if (headers["x-mbx-sig"]) relayHops.push({ url, headers });
    return fetch(input, init);
  };
  const useGrant = (n: MbxNode, relayUrl = relay) => { (n.config as { relay_grant?: unknown }).relay_grant = { relay: relayUrl, nexus_api: NEXUS, enrolment_id: ENROLMENT }; };
  return { a, b, core, relay, f, relayHops, nexusCalls, answers, useGrant };
}
const lanFailedTwice = (n: MbxNode) => n.store.db.prepare("UPDATE outbox SET attempts=2, next_at=?").run(new Date(Date.now() - 1000).toISOString());
const grantAnswer = (grant: string, exp: number, refresh_after?: number): Answer => ({ status: 200, body: { data: { grant, exp, ...(refresh_after !== undefined ? { refresh_after } : {}) } } });
/** Nothing that persists or is shown holds the grant: kv, audit, doctor lines. */
function assertNeverStored(n: MbxNode, grant: string, relay: string) {
  const kv = n.store.db.prepare("SELECT k, v FROM kv").all() as { k: string; v: string }[];
  for (const r of kv) assert.ok(!r.v.includes(grant) && !r.k.includes(grant), `kv ${r.k} holds the grant`);
  const audit = n.store.db.prepare("SELECT * FROM audit").all() as Record<string, unknown>[];
  assert.ok(!JSON.stringify(audit).includes(grant), "audit holds the grant");
  assert.ok(!JSON.stringify(relayGrantChecks(n, relay)).includes(grant), "doctor shows the grant");
}

test("no relay_grant: hops carry exactly the old headers and Nexus is never asked", async (t) => {
  const w = await world(t);
  const s = await relayOpen(w.a, w.relay, w.f);
  assert.ok(s);
  assert.equal(s!.grant, undefined);
  assert.ok(w.relayHops.length >= 2);
  for (const h of w.relayHops) assert.deepEqual(Object.keys(h.headers), ["content-type", "x-mbx-host", "x-mbx-key", "x-mbx-ts", "x-mbx-sig"]);
  assert.equal(w.nexusCalls.length, 0);
  assert.deepEqual(relayGrantChecks(w.a, w.relay), []);
});

test("relay_grant for this relay: every signed hop carries the grant; Nexus is asked with the host request signature, no Authorization", async (t) => {
  const w = await world(t);
  await relayOpen(w.b, w.relay, w.f); // beta: plain host
  const before = w.relayHops.length;
  const grant = mkGrant(w.a.key.publicKey);
  w.answers.push(grantAnswer(grant, nowS() + 86_400, nowS() + 18 * 3600));
  w.useGrant(w.a);
  w.a.send({ from: "alice", to: ["bob@beta"], subject: "over a grant relay", body: "hi" }); lanFailedTwice(w.a);
  const route = await relayRoute(w.a, w.relay, w.f);
  assert.equal(route.mode, "v2");
  assert.deepEqual(await relayPushOutbox(w.a, (route as { session: Parameters<typeof relayPushOutbox>[1] }).session), { accepted: 1, rejected: 0 });
  const mine = w.relayHops.slice(before);
  assert.ok(mine.length >= 3, "info, enc-key, senders, items");
  for (const h of mine) {
    assert.equal(h.headers["x-mbx-grant"], grant, h.url);
    assert.deepEqual(Object.keys(h.headers), ["content-type", "x-mbx-host", "x-mbx-key", "x-mbx-ts", "x-mbx-sig", "x-mbx-grant"]);
  }
  assert.equal(w.nexusCalls.length, 1);
  const n = w.nexusCalls[0]!;
  assert.equal(n.url, `${NEXUS}/v1/host/enrolments/${ENROLMENT}/grant`);
  assert.equal(n.headers.authorization, undefined);
  assert.equal(n.headers["x-nexus-host-enrolment"], ENROLMENT);
  const msg = ["nexus-host-request/v1", "GET", `/v1/host/enrolments/${ENROLMENT}/grant`, n.headers["x-nexus-host-timestamp"], n.headers["x-nexus-host-nonce"]].join("\n");
  assert.ok(verifyData(w.a.key.publicKey, msg, Buffer.from(n.headers["x-nexus-host-signature"]!, "base64url").toString("base64")), "signed by the host key");
  // the receiving side is a plain host; the mail arrives
  const sb = await relayOpen(w.b, w.relay, w.f);
  assert.equal(await relayReceive(w.b, sb!), 1);
  const st = relayGrantState(w.a, w.relay)!;
  assert.equal(st.state, "ok");
  assert.equal(relayGrantChecks(w.a, w.relay)[0]!.level, "ok");
  assertNeverStored(w.a, grant, w.relay);
});

test("refresh: the grant is reused until refresh_after, then fetched again and the new one is sent", async (t) => {
  const w = await world(t);
  w.useGrant(w.a);
  const g1 = mkGrant(w.a.key.publicKey), g2 = mkGrant(w.a.key.publicKey);
  w.answers.push(grantAnswer(g1, nowS() + 86_400, nowS() + 3600));
  await relayOpen(w.a, w.relay, w.f); await relayOpen(w.a, w.relay, w.f);
  assert.equal(w.nexusCalls.length, 1, "cached until refresh_after");
  _resetRelayGrantsForTests(); // a new daemon process: memory only, so it fetches again
  w.answers.splice(0, w.answers.length, grantAnswer(g1, nowS() + 86_400, nowS() - 1)); // refresh is due at once
  await relayOpen(w.a, w.relay, w.f);
  assert.equal(w.nexusCalls.length, 2);
  w.answers.splice(0, w.answers.length, grantAnswer(g2, nowS() + 86_400, nowS() + 3600));
  const before = w.relayHops.length;
  const s = await relayOpen(w.a, w.relay, w.f);
  assert.equal(w.nexusCalls.length, 3, "refetched after refresh_after");
  assert.equal(s!.grant, g2);
  for (const h of w.relayHops.slice(before)) assert.equal(h.headers["x-mbx-grant"], g2);
});

test("a failed refresh keeps serving an in-date grant; doctor warns", async (t) => {
  const w = await world(t);
  w.useGrant(w.a);
  const g1 = mkGrant(w.a.key.publicKey), exp = nowS() + 3 * 3600;
  w.answers.push(grantAnswer(g1, exp, nowS() - 1));
  assert.ok(await relayOpen(w.a, w.relay, w.f));
  w.answers.splice(0, w.answers.length, { status: 503, body: { error: { code: "unavailable" } } });
  const before = w.relayHops.length;
  const s = await relayOpen(w.a, w.relay, w.f);
  assert.ok(s, "still usable");
  assert.equal(s!.grant, g1);
  assert.ok(w.relayHops.length > before);
  for (const h of w.relayHops.slice(before)) assert.equal(h.headers["x-mbx-grant"], g1);
  const st = relayGrantState(w.a, w.relay)!;
  assert.equal(st.state, "ok");
  assert.match(st.detail!, /refresh failing.*503.*unavailable/);
  const [c] = relayGrantChecks(w.a, w.relay);
  assert.equal(c!.level, "warn");
  assert.match(c!.label, /stays in use until/);
  assertNeverStored(w.a, g1, w.relay);
});

test("fail closed: no grant (Nexus refuses or is unreachable) means no hop to that relay, mail stays queued, doctor fails", async (t) => {
  const w = await world(t);
  await relayOpen(w.b, w.relay, w.f);
  w.useGrant(w.a);
  w.answers.push({ status: 403, body: { error: { code: "forbidden", details: { reason: "enrolment_revoked" } } } });
  w.a.send({ from: "alice", to: ["bob@beta"], subject: "held", body: "x" }); lanFailedTwice(w.a);
  const before = w.relayHops.length;
  const route = await relayRoute(w.a, w.relay, w.f);
  assert.equal(route.mode, "skip");
  assert.match((route as { why: string }).why, /no usable Nexus grant.*403.*enrolment_revoked/);
  assert.equal(w.relayHops.length, before, "nothing signed went to the relay");
  assert.equal(await relayOpen(w.a, w.relay, w.f), null);
  assert.equal(w.relayHops.length, before);
  assert.equal(Number((w.a.store.db.prepare("SELECT COUNT(*) c FROM outbox").get() as { c: number }).c), 1, "mail stays queued");
  assert.equal(relayState(w.a, w.relay)?.state, "grant-unavailable");
  const [c] = relayGrantChecks(w.a, w.relay);
  assert.equal(c!.level, "fail");
  assert.match(c!.label, /relay mail is paused/);
  assert.match(c!.fix!, /enrolment/);
  w.answers.splice(0, w.answers.length, "throw");
  assert.equal((await relayRoute(w.a, w.relay, w.f)).mode, "skip");
  assert.equal(relayGrantChecks(w.a, w.relay)[0]!.level, "fail");
  assert.match(relayGrantChecks(w.a, w.relay)[0]!.fix!, /reach/);
});

test("expired grant: an answer already past exp (or inside the 60 s margin) is never sent; doctor reports an expired recorded grant", async (t) => {
  const w = await world(t);
  w.useGrant(w.a);
  w.answers.push(grantAnswer(mkGrant(w.a.key.publicKey), nowS() + 30));
  const before = w.relayHops.length;
  assert.equal((await relayRoute(w.a, w.relay, w.f)).mode, "skip");
  assert.equal(w.relayHops.length, before);
  assert.match(relayGrantState(w.a, w.relay)!.detail!, /expired/);
  // a recorded grant that has since expired (daemon stopped): doctor fails
  w.a.store.set(`relay-grant:${w.relay}`, JSON.stringify({ state: "ok", at: new Date().toISOString(), exp: new Date(Date.now() - 1000).toISOString(), refresh_after: new Date(Date.now() - 7200_000).toISOString() }));
  const [c] = relayGrantChecks(w.a, w.relay);
  assert.equal(c!.level, "fail");
  assert.match(c!.label, /expired/);
});

test("a grant for another host key, host name or project is refused locally (fail closed)", async (t) => {
  const w = await world(t);
  w.useGrant(w.a);
  w.answers.push(grantAnswer(mkGrant(w.b.key.publicKey), nowS() + 86_400));
  assert.equal((await relayRoute(w.a, w.relay, w.f)).mode, "skip");
  assert.match(relayGrantState(w.a, w.relay)!.detail!, /another host key/);
  w.answers.splice(0, w.answers.length, grantAnswer(mkGrant(w.a.key.publicKey, { host_name: "gamma" }), nowS() + 86_400));
  assert.equal((await relayRoute(w.a, w.relay, w.f)).mode, "skip");
  assert.match(relayGrantState(w.a, w.relay)!.detail!, /names host gamma/);
  w.useGrant(w.a, `${w.relay}/p/vida`);
  w.answers.splice(0, w.answers.length, grantAnswer(mkGrant(w.a.key.publicKey, { project_ids: ["cleo"] }), nowS() + 86_400));
  assert.equal((await relayRoute(w.a, `${w.relay}/p/vida`, w.f)).mode, "skip");
  assert.match(relayGrantState(w.a, `${w.relay}/p/vida`)!.detail!, /does not cover relay project vida/);
});

test("relay_grant for another relay: this relay's hops are unchanged and doctor warns; an unusable relay_grant fails closed", async (t) => {
  const w = await world(t);
  w.useGrant(w.a, "https://relay-staging.example/p/cleo");
  assert.ok(await relayOpen(w.a, w.relay, w.f));
  for (const h of w.relayHops) assert.equal(h.headers["x-mbx-grant"], undefined);
  assert.equal(w.nexusCalls.length, 0);
  assert.equal(relayGrantChecks(w.a, w.relay)[0]!.level, "warn");
  (w.a.config as { relay_grant?: unknown }).relay_grant = { relay: w.relay, nexus_api: "http://nexus.example", enrolment_id: ENROLMENT };
  const before = w.relayHops.length;
  assert.equal((await relayRoute(w.a, w.relay, w.f)).mode, "skip");
  assert.equal(w.relayHops.length, before);
  assert.equal(relayGrantChecks(w.a, w.relay)[0]!.level, "fail");
});

test("a relay that answers 404 to info is never used as v1 when a grant is required (v1 hops carry no grant)", async (t) => {
  const w = await world(t);
  w.useGrant(w.a, "http://127.0.0.1:9/p/cleo");
  w.answers.push(grantAnswer(mkGrant(w.a.key.publicKey), nowS() + 86_400));
  const f404: typeof fetch = async (input, init) => String(input).startsWith(NEXUS) ? w.f(input, init) : new Response("{}", { status: 404 });
  const route = await relayRoute(w.a, "http://127.0.0.1:9/p/cleo", f404);
  assert.equal(route.mode, "skip");
});

test("a 401 to a grant hop makes the next pass fetch a fresh grant", async (t) => {
  const w = await world(t);
  w.useGrant(w.a);
  const g1 = mkGrant(w.a.key.publicKey), g2 = mkGrant(w.a.key.publicKey);
  w.answers.push(grantAnswer(g1, nowS() + 86_400, nowS() + 3600));
  let refuse = true;
  const f: typeof fetch = async (input, init) => {
    const h = (init?.headers ?? {}) as Record<string, string>;
    if (refuse && h["x-mbx-grant"] && String(input).endsWith("/v2/relay/info")) { refuse = false; await w.f(input, init); return new Response(JSON.stringify({ error: "bad relay hop" }), { status: 401 }); }
    return w.f(input, init);
  };
  assert.equal((await relayRoute(w.a, w.relay, f)).mode, "skip");
  w.answers.splice(0, w.answers.length, grantAnswer(g2, nowS() + 86_400, nowS() + 3600));
  const route = await relayRoute(w.a, w.relay, f);
  assert.equal(route.mode, "v2");
  assert.equal(w.nexusCalls.length, 2);
  assert.equal((route as { session: { grant?: string } }).session.grant, g2);
});

test("createNexusHostGrantSource: cache, refresh_after default, in-date fallback, expiry, single flight; exported from agentmbx/relay", async () => {
  let clock = 1_000_000_000_000, calls = 0;
  const answers: Answer[] = [];
  const src = createNexusHostGrantSource({ apiUrl: "https://api.example/x?y", enrolmentId: ENROLMENT, sign: () => "c2ln", now: () => clock, nonce: () => "n".repeat(16),
    fetch: async (url, init) => { calls++; assert.equal(url, `https://api.example/v1/host/enrolments/${ENROLMENT}/grant`); assert.equal(init.headers["x-nexus-host-signature"], "c2ln");
      const a = answers.shift()!; if (a === "throw") throw new Error("down"); return { status: a.status, json: async () => a.body }; } });
  const s0 = Math.floor(clock / 1000);
  answers.push({ status: 200, body: { grant: "g.one.x", exp: s0 + 86_400 } });
  const [x, y] = await Promise.all([src.get(), src.get()]);
  assert.equal(calls, 1, "single flight");
  assert.equal(x.grant, "g.one.x"); assert.equal(y.refreshAfter, s0 + 86_400 - 6 * 3600, "default refresh: exp - 6 h");
  clock += 17 * 3600_000; await src.get(); assert.equal(calls, 1, "before refresh_after: cached");
  clock += 2 * 3600_000; answers.push("throw");
  assert.equal((await src.get()).grant, "g.one.x", "failed refresh: in-date grant kept");
  assert.equal(src.lastError()?.status, 0);
  clock += 5 * 3600_000 - 30_000; answers.push({ status: 500, body: {} });
  await assert.rejects(src.get(), (e: unknown) => e instanceof NexusHostGrantError && e.status === 500, "inside the 60 s margin: no grant");
  answers.push({ status: 200, body: { grant: "g.two.x", exp: Math.floor(clock / 1000) + 86_400, refresh_after: Math.floor(clock / 1000) + 3600 } });
  assert.equal((await src.get()).grant, "g.two.x");
  assert.equal(src.lastError(), null);
  assert.throws(() => createNexusHostGrantSource({ apiUrl: "http://api.example", enrolmentId: ENROLMENT, sign: () => "" }), /https/);
  assert.throws(() => createNexusHostGrantSource({ apiUrl: "https://api.example", enrolmentId: "../x", sign: () => "" }), /enrolment id/);
  assert.equal(statelessRelay.createNexusHostGrantSource, createNexusHostGrantSource);
});
