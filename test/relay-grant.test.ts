// Nexus host grant on relay hops (T796, src/relay-grant.ts): the daemon sends x-mbx-grant to the one relay project it is bound to, re-reads the
// grant file so a refresh takes effect, stops a grant that is certain to be refused (and says why), reports a relay refusal with the fix,
// and never lets the grant text reach a log, an audit row, a state record or an error.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { spawnSync } from "node:child_process";
import type { AddressInfo } from "node:net";
import { MbxNode } from "../src/node.ts";
import { RelayCore, startRelayServer } from "../src/relay.ts";
import { relayOpen, relayReceive, relayRoute, relayState } from "../src/relay-v2.ts";
import { dropGrantCache, peekGrant, relayTarget, resolveRelayGrant } from "../src/relay-grant.ts";

const b64u = (s: string) => Buffer.from(s).toString("base64url");
let seq = 0;
/** An unsigned grant_v1 for this node (the relay verifies signatures; the daemon only reads claims). */
function mint(node: MbxNode, over: Record<string, unknown> = {}, head: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000), n = ++seq;
  const claims = { iss: "https://api.cleocode.dev", sub: "host-" + n, enrolment_id: "enr-" + n, org_id: "org-1", project_ids: ["cleo"], ed25519_pub: node.key.publicKey,
    x25519_pub: node.encKey.publicKey, trust_class: "local-host", iat: now - 60, exp: now + 3600, jti: "SECRETJTI" + n, host_name: node.host, ...over };
  return [b64u(JSON.stringify({ alg: "EdDSA", typ: "grant_v1", kid: "k1", ...head })), b64u(JSON.stringify(claims)), b64u("SECRETSIG" + n)].join(".");
}

async function world(t: { after: (fn: () => unknown) => void }) {
  const home = mkdtempSync(join(tmpdir(), "mbx-grant-"));
  const node = new MbxNode(home, { host: "alpha" });
  const core = new RelayCore();
  const server = await startRelayServer(core, 0, "127.0.0.1");
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  const relay = origin + "/p/cleo";
  const saved = { ...process.env };
  t.after(() => {
    for (const k of Object.keys(process.env)) if (k.startsWith("MBX_RELAY_GRANT")) delete process.env[k];
    Object.assign(process.env, Object.fromEntries(Object.entries(saved).filter(([k]) => k.startsWith("MBX_RELAY_GRANT"))));
    dropGrantCache(); node.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    return new Promise<void>((r) => server.close(() => r()));
  });
  const w = { node, home, relay, origin, accepted: new Set<string>(), grantOnly: false, seen: [] as { path: string; grant: string | null }[],
    onRefused: undefined as undefined | ((token: string) => void), forced: undefined as undefined | ((path: string) => { status: number; body: unknown } | null) };
  /** relay-cf in front of the in-process relay: strips the /p/<project> prefix; with grantOnly, a hop is admitted only by an accepted grant. */
  const f: typeof fetch = async (input, init) => {
    const u = new URL(String(input)), h = new Headers(init?.headers), g = h.get("x-mbx-grant");
    w.seen.push({ path: u.pathname, grant: g });
    const forced = w.forced?.(u.pathname);
    if (forced) return new Response(JSON.stringify(forced.body), { status: forced.status, headers: { "content-type": "application/json" } });
    h.delete("x-mbx-grant");
    if (w.grantOnly && !(g && w.accepted.has(g))) { if (g) w.onRefused?.(g); h.delete("x-mbx-sig"); }
    return fetch(origin + u.pathname.replace(/^\/p\/cleo/, "") + u.search, { ...init, headers: h });
  };
  // enrol the host the legacy way once, so a later "grant-admitted" hop finds it in the relay's store (relay-cf records a granted host the same way)
  const legacy = await relayOpen(node, relay, f);
  assert.ok(legacy, "legacy enrolment");
  w.seen.length = 0; w.grantOnly = true;
  const leak = (token: string) => {
    const [h, p, s] = token.split(".");
    const state = JSON.stringify(relayState(node, relay) ?? {}), audit = JSON.stringify(node.store.db.prepare("SELECT * FROM audit").all());
    const kv = JSON.stringify(node.store.db.prepare("SELECT k, v FROM kv").all());
    for (const [name, text] of [["state", state], ["audit", audit], ["kv", kv]]) for (const part of [token, h, p, s, "SECRETJTI", "SECRETSIG"]) assert.ok(!text.includes(part!), name + " carries the grant (" + part!.slice(0, 12) + "…)");
  };
  return Object.assign(w, { f, leak });
}
const grantFile = (home: string, body: string) => { const p = join(home, "grant.jwt"); writeFileSync(p, body); return p; };

test("a grant from a file rides every hop of the bound relay project, and only that", async (t) => {
  const w = await world(t);
  const token = mint(w.node); w.accepted.add(token);
  process.env.MBX_RELAY_GRANT_FILE = grantFile(w.home, token + "\n"); process.env.MBX_RELAY_GRANT_RELAY = w.relay;
  const s = await relayOpen(w.node, w.relay, w.f);
  assert.ok(s, "admitted by the grant: " + JSON.stringify(relayState(w.node, w.relay)));
  assert.equal(s!.grant, token);
  assert.ok(w.seen.length >= 1 && w.seen.every((r) => r.grant === token), "the opening hop carries the grant: " + JSON.stringify(w.seen.map((r) => r.path)));
  assert.equal(relayState(w.node, w.relay)?.state, "ok");
  w.node.registerAgent("alice"); w.seen.length = 0; // a pass that pulls and publishes: every call of the session, not only the first, carries it
  assert.equal(await relayReceive(w.node, s!), 0);
  assert.ok(w.seen.some((r) => r.path.endsWith("/v2/relay/items")) && w.seen.every((r) => r.grant === token), JSON.stringify(w.seen));
  // another project on the same relay, and another relay host: the same grant source sends nothing
  for (const other of [w.origin + "/p/other", "http://localhost:" + new URL(w.origin).port + "/p/cleo", w.origin + "/p/cleo/x"]) {
    w.seen.length = 0;
    const r = resolveRelayGrant(w.node, other);
    assert.equal(r.kind, "other-relay", other);
    await relayRoute(w.node, other, w.f);
    assert.ok(w.seen.every((x) => x.grant === null), "no grant to " + other);
  }
  w.leak(token);
});

test("without a source nothing is attached; an unbound source is never sent anywhere", async (t) => {
  const w = await world(t);
  assert.equal(resolveRelayGrant(w.node, w.relay).kind, "none");
  await relayOpen(w.node, w.relay, w.f);
  assert.ok(w.seen.length > 0 && w.seen.every((r) => r.grant === null));
  const token = mint(w.node); process.env.MBX_RELAY_GRANT = token; // no MBX_RELAY_GRANT_RELAY
  w.seen.length = 0;
  const g = resolveRelayGrant(w.node, w.relay);
  assert.ok(g.kind === "bad" && g.problem.code === "unbound" && /bind it/.test(g.problem.fix));
  assert.equal(await relayOpen(w.node, w.relay, w.f), null);
  assert.equal(w.seen.length, 0, "not a single request went out");
  assert.equal(relayState(w.node, w.relay)?.state, "grant-invalid");
  w.leak(token);
});

test("config.json relay_grant is a source, env wins over it, and plain http to a non-loopback host is refused", async (t) => {
  const w = await world(t);
  const a = mint(w.node), b = mint(w.node);
  (w.node.config as { relay_grant?: unknown }).relay_grant = { file: grantFile(w.home, a), relay: w.relay };
  let g = resolveRelayGrant(w.node, w.relay);
  assert.ok(g.kind === "ok" && g.token === a && g.source === "config-file" && g.refreshable);
  process.env.MBX_RELAY_GRANT = b; process.env.MBX_RELAY_GRANT_RELAY = w.relay;
  g = resolveRelayGrant(w.node, w.relay);
  assert.ok(g.kind === "ok" && g.token === b && g.source === "env" && !g.refreshable, "env beats config.json");
  process.env.MBX_RELAY_GRANT_RELAY = "http://relay.example.com/p/cleo";
  const h = resolveRelayGrant(w.node, "http://relay.example.com/p/cleo");
  assert.ok(h.kind === "bad" && h.problem.code === "insecure-relay");
  assert.equal(relayTarget("http://127.0.0.1:1/p/cleo")?.loopback, true);
  assert.equal(relayTarget("https://relay.example.com/"), null);
});

test("a refreshed grant file takes effect without a restart, and the old one stops being sent", async (t) => {
  const w = await world(t);
  const old = mint(w.node), fresh = mint(w.node); w.accepted.add(old);
  const file = grantFile(w.home, old);
  process.env.MBX_RELAY_GRANT_FILE = file; process.env.MBX_RELAY_GRANT_RELAY = w.relay;
  assert.equal((await relayOpen(w.node, w.relay, w.f))?.grant, old);
  w.accepted.delete(old); w.accepted.add(fresh); // Nexus revoked the old grant; a refresher writes the new one (JSON form, as the Nexus API returns it)
  writeFileSync(file, JSON.stringify({ data: { grant: fresh, exp: 1 } }));
  w.seen.length = 0;
  const s = await relayOpen(w.node, w.relay, w.f);
  assert.equal(s?.grant, fresh);
  assert.ok(w.seen.every((r) => r.grant === fresh), "the old grant is gone from every hop");
  w.leak(old); w.leak(fresh);
});

test("a relay refusal re-reads the source and retries once with a changed grant in the same pass", async (t) => {
  const w = await world(t);
  const stale = mint(w.node), fresh = mint(w.node); w.accepted.add(fresh);
  const file = grantFile(w.home, stale);
  process.env.MBX_RELAY_GRANT_FILE = file; process.env.MBX_RELAY_GRANT_RELAY = w.relay;
  w.onRefused = (g) => { if (g === stale) writeFileSync(file, fresh); }; // a refresher drops the new grant as soon as the relay refuses the old one
  const s = await relayOpen(w.node, w.relay, w.f);
  assert.equal(s?.grant, fresh, JSON.stringify(relayState(w.node, w.relay)));
  assert.equal(relayState(w.node, w.relay)?.state, "ok");
  w.leak(stale); w.leak(fresh);
});

test("a grant the relay refuses (revoked, or the project takes no grants) is reported as such, with the fix, and mail waits", async (t) => {
  const w = await world(t);
  const token = mint(w.node); // never accepted: the relay answers a plain 401 / no "you", as relay-cf does
  process.env.MBX_RELAY_GRANT_FILE = grantFile(w.home, token); process.env.MBX_RELAY_GRANT_RELAY = w.relay;
  w.node.registerAgent("alice");
  assert.equal(await relayOpen(w.node, w.relay, w.f), null);
  const st = relayState(w.node, w.relay)!;
  assert.equal(st.state, "grant-refused"); assert.equal(st.status, 401);
  assert.match(st.detail!, /did not admit this host/); assert.match(st.fix!, /NEXUS_PROJECTS/); assert.match(st.fix!, /re-reads the grant file/);
  // a fixed env value has no refresh source: the fix does not promise one
  delete process.env.MBX_RELAY_GRANT_FILE; process.env.MBX_RELAY_GRANT = token;
  assert.equal(await relayOpen(w.node, w.relay, w.f), null);
  assert.doesNotMatch(relayState(w.node, w.relay)!.fix!, /re-reads/);
  w.leak(token);
});

test("an expired grant is caught before anything is sent, with the date and the fix", async (t) => {
  const w = await world(t);
  const now = Math.floor(Date.now() / 1000);
  const token = mint(w.node, { iat: now - 7200, exp: now - 10 });
  process.env.MBX_RELAY_GRANT_FILE = grantFile(w.home, token); process.env.MBX_RELAY_GRANT_RELAY = w.relay;
  const route = await relayRoute(w.node, w.relay, w.f);
  assert.equal(route.mode, "skip");
  assert.equal(w.seen.length, 0, "an expired grant is not sent");
  const st = relayState(w.node, w.relay)!;
  assert.equal(st.state, "grant-invalid");
  assert.match(st.detail!, /expired at \d{4}-\d\d-\d\dT/); assert.match(st.detail!, /re-reads .*grant\.jwt/); assert.match(st.fix!, /fresh grant from Nexus/);
  assert.equal(w.node.store.db.prepare("SELECT COUNT(*) c FROM audit WHERE event='relay.grant_invalid'").get()!.c, 1);
  await relayRoute(w.node, w.relay, w.f); // the same problem again is not audited again
  assert.equal(w.node.store.db.prepare("SELECT COUNT(*) c FROM audit WHERE event='relay.grant_invalid'").get()!.c, 1);
  // the file is refreshed: the next pass sends it with no restart
  const fresh = mint(w.node); w.accepted.add(fresh); writeFileSync(process.env.MBX_RELAY_GRANT_FILE, fresh);
  assert.ok(await relayOpen(w.node, w.relay, w.f));
  w.leak(token); w.leak(fresh);
});

test("grants that would be refused are named locally: wrong project, key, host, not yet valid, malformed, oversized, missing file", async (t) => {
  const w = await world(t);
  process.env.MBX_RELAY_GRANT_RELAY = w.relay;
  const now = Math.floor(Date.now() / 1000), other = new MbxNode(mkdtempSync(join(tmpdir(), "mbx-grant-o-")), { host: "beta" });
  t.after(() => { const h = other.home; other.close(); rmSync(h, { recursive: true, force: true }); });
  const cases: [string, string, string, RegExp][] = [
    ["wrong-project", mint(w.node, { project_ids: ["vida", "acme"] }), "wrong-project", /admits vida, acme, not cleo/],
    ["wrong-key", mint(other, { host_name: "alpha" }), "wrong-key", /different host key/],
    ["wrong-host", mint(w.node, { host_name: "gamma" }), "wrong-host", /host name gamma.*host is alpha/],
    ["not-yet-valid", mint(w.node, { iat: now + 600, exp: now + 7200 }), "not-yet-valid", /not valid until .*clock/],
    ["nbf", mint(w.node, { nbf: now + 600 }), "not-yet-valid", /not valid until/],
    ["malformed", "not.a-grant", "malformed", /not a grant_v1/],
    ["wrong typ", mint(w.node, {}, { typ: "JWT" }), "malformed", /not a grant_v1/],
    ["no times", mint(w.node, { exp: "soon" }), "malformed", /iat\/exp/],
    ["too long", "a." + "b".repeat(4100) + ".c", "too-long", /longer than/],
  ];
  for (const [name, token, code, why] of cases) {
    process.env.MBX_RELAY_GRANT = token;
    const g = resolveRelayGrant(w.node, w.relay);
    assert.ok(g.kind === "bad", name); assert.equal(g.problem.code, code, name); assert.match(g.problem.message, why, name);
    for (const text of [g.problem.message, g.problem.fix]) assert.ok(!text.includes(token.slice(0, 40)) && !text.includes("SECRET"), name + ": no grant text in " + text);
  }
  delete process.env.MBX_RELAY_GRANT; process.env.MBX_RELAY_GRANT_FILE = join(w.home, "missing.jwt");
  let g = resolveRelayGrant(w.node, w.relay);
  assert.ok(g.kind === "bad" && g.problem.code === "unreadable");
  const junk = grantFile(w.home, '{"grant": SECRETSIG-not-json');
  process.env.MBX_RELAY_GRANT_FILE = junk;
  g = resolveRelayGrant(w.node, w.relay);
  assert.ok(g.kind === "bad" && g.problem.code === "malformed" && !JSON.stringify(g).includes("SECRETSIG"), "a JSON parse error never echoes the file");
});

test("relay-cf's wire codes on a grant hop (403 client-isolated, 503 stale revocation list) are reported with what they mean", async (t) => {
  const w = await world(t);
  const token = mint(w.node); w.accepted.add(token);
  process.env.MBX_RELAY_GRANT_FILE = grantFile(w.home, token); process.env.MBX_RELAY_GRANT_RELAY = w.relay;
  w.forced = (path) => path.endsWith("/v2/relay/enc-key") ? { status: 403, body: { error: "cloud-delegated hosts are not allowed in a client_isolated org", code: "cloud_delegated_blocked_for_client_isolated" } } : null;
  w.node.store.db.prepare("DELETE FROM kv WHERE k LIKE 'relay-enc-ad:%'").run();
  assert.equal(await relayOpen(w.node, w.relay, w.f), null);
  let st = relayState(w.node, w.relay)!;
  assert.equal(st.state, "grant-refused"); assert.equal(st.status, 403); assert.match(st.detail!, /client-isolated org/);
  w.forced = (path) => path.endsWith("/v2/relay/enc-key") ? { status: 503, body: { error: "stale", code: "revocation_list_stale" } } : null;
  assert.equal(await relayOpen(w.node, w.relay, w.f), null);
  st = relayState(w.node, w.relay)!;
  assert.equal(st.status, 503); assert.match(st.detail!, /revocation list is stale/);
  w.leak(token);
});

test("peekGrant reads claims only from a grant_v1 and never throws", () => {
  const head = b64u('{"alg":"EdDSA","typ":"grant_v1"}'), claims = b64u('{"exp":1}');
  assert.deepEqual(peekGrant(head + "." + claims + ".x"), { exp: 1 });
  for (const bad of ["", "a.b.c", head + ".!!." + "x", b64u('{"alg":"none","typ":"grant_v1"}') + "." + claims + ".x", head + "." + b64u("[1]") + ".x"]) assert.equal(peekGrant(bad), null, bad);
});

test("agentmbx relay grant set/status/unset: the file is stored, the grant is not printed", async (t) => {
  const w = await world(t);
  const token = mint(w.node), file = grantFile(w.home, token);
  const cli = (...args: string[]) => spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "relay", "grant", ...args], { encoding: "utf8", timeout: 30_000,
    env: { ...process.env, MBX_HOME: w.home, AGENTMBX_DEV: "1", MBX_NO_UPDATE_CHECK: "1", MBX_RELAY_URL: w.relay, MBX_RELAY_GRANT: "", MBX_RELAY_GRANT_FILE: "", MBX_RELAY_GRANT_RELAY: "" } });
  let r = cli("set", file, "--relay", w.relay);
  assert.equal(r.status, 0, r.stderr); assert.match(r.stdout, /sent only to /);
  const cfg = JSON.parse(readFileSync(join(w.home, "config.json"), "utf8")) as { relay_grant?: { file: string; relay: string } };
  assert.deepEqual(cfg.relay_grant, { file, relay: w.relay });
  r = cli("status", "--json");
  assert.equal(r.status, 0, r.stderr);
  const j = JSON.parse(r.stdout) as { grant: string; valid_until: string; projects: string[]; refreshes: boolean };
  assert.match(j.grant, /^sent \(config-file\)/); assert.deepEqual(j.projects, ["cleo"]); assert.equal(j.refreshes, true);
  for (const out of [r.stdout, r.stderr]) assert.ok(!out.includes(token) && !out.includes("SECRET"));
  assert.equal(cli("set", file, "--relay", "https://relay.example.com/").status, 2, "a relay that is not a project base URL is refused");
  r = cli("unset"); assert.equal(r.status, 0, r.stderr);
  assert.equal((JSON.parse(readFileSync(join(w.home, "config.json"), "utf8")) as { relay_grant?: unknown }).relay_grant, undefined);
});


// ---- review of #447 ------------------------------------------------------------------------------------------------
import { createServer } from "node:http";

test("review #447 blocking: a 307 to another origin never carries the grant there (real fetch, two servers)", async (t) => {
  const w = await world(t);
  const token = mint(w.node); w.accepted.add(token);
  process.env.MBX_RELAY_GRANT_FILE = grantFile(w.home, token); process.env.MBX_RELAY_GRANT_RELAY = w.relay;
  const leaked: { path: string; grant: string | undefined }[] = [];
  const b = createServer((req, res) => { leaked.push({ path: req.url ?? "", grant: req.headers["x-mbx-grant"] as string | undefined }); res.writeHead(200, { "content-type": "application/json" }); res.end("{}"); });
  await new Promise<void>((r) => b.listen(0, "127.0.0.1", () => r()));
  const bOrigin = "http://127.0.0.1:" + (b.address() as AddressInfo).port;
  let redirects = 0;
  const a = createServer((req, res) => { redirects++; res.writeHead(307, { location: bOrigin + (req.url ?? "/") }); res.end(); });
  await new Promise<void>((r) => a.listen(0, "127.0.0.1", () => r()));
  t.after(() => { a.close(); b.close(); });
  const relayA = "http://127.0.0.1:" + (a.address() as AddressInfo).port + "/p/cleo";
  process.env.MBX_RELAY_GRANT_RELAY = relayA;
  // sanity: with the default redirect mode the header does reach the second origin (what the review reproduced)
  await fetch(relayA + "/v2/relay/info", { headers: { "x-mbx-grant": token } });
  assert.equal(leaked.length, 1, "default follow reaches B"); leaked.length = 0;
  w.node.registerAgent("alice");
  const route = await relayRoute(w.node, relayA, fetch);
  assert.equal(route.mode, "skip");
  assert.equal(await relayOpen(w.node, relayA, fetch), null);
  assert.ok(redirects >= 3, "A was asked");
  assert.deepEqual(leaked, [], "the second origin never saw a request, so never the grant");
});

test("review #447: an info hop answered 401 while a grant was sent is grant-refused, not unreachable", async (t) => {
  const w = await world(t);
  const token = mint(w.node);
  process.env.MBX_RELAY_GRANT_FILE = grantFile(w.home, token); process.env.MBX_RELAY_GRANT_RELAY = w.relay;
  w.forced = (path) => path.endsWith("/v2/relay/info") ? { status: 401, body: { error: "bad relay hop" } } : null;
  const route = await relayRoute(w.node, w.relay, w.f);
  assert.equal(route.mode, "skip");
  const st = relayState(w.node, w.relay)!;
  assert.equal(st.state, "grant-refused"); assert.equal(st.status, 401); assert.match(st.fix!, /NEXUS_PROJECTS/);
  // without a grant the same 401 stays what it was
  delete process.env.MBX_RELAY_GRANT_FILE;
  await relayRoute(w.node, w.relay, w.f);
  assert.equal(relayState(w.node, w.relay)!.state, "unreachable");
});

test("review #447: a host with a valid grant that was never enrolled is admitted and enrols; nothing stops on a missing 'you'", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-grant-new-"));
  const node = new MbxNode(home, { host: "alpha" });
  const server = await startRelayServer(new RelayCore(), 0, "127.0.0.1");
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port, relay = origin + "/p/cleo";
  t.after(() => { for (const k of ["MBX_RELAY_GRANT_FILE", "MBX_RELAY_GRANT_RELAY"]) delete process.env[k]; dropGrantCache(); node.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); return new Promise<void>((r) => server.close(() => r())); });
  const token = mint(node);
  process.env.MBX_RELAY_GRANT_FILE = grantFile(home, token); process.env.MBX_RELAY_GRANT_RELAY = relay;
  const seen: string[] = [];
  // relay-cf shape for a grant-only project: a hop is admitted only with the accepted grant; legacy challenge/enrol refuse a host that has no grant admission (403)
  const f: typeof fetch = async (input, init) => {
    const u = new URL(String(input)), h = new Headers(init?.headers), g = h.get("x-mbx-grant");
    seen.push(u.pathname);
    h.delete("x-mbx-grant");
    if (g !== token) {
      if (u.pathname.endsWith("/v1/relay/enrol")) return new Response(JSON.stringify({ error: "enrolment not authorized yet" }), { status: 403 });
      h.delete("x-mbx-sig");
    }
    return fetch(origin + u.pathname.replace(/^\/p\/cleo/, "") + u.search, { ...init, headers: h });
  };
  const route = await relayRoute(node, relay, f);
  assert.equal(route.mode, "v2", JSON.stringify(relayState(node, relay)));
  assert.equal(relayState(node, relay)?.state, "ok");
  assert.ok(seen.some((p) => p.endsWith("/v1/relay/enrol")), "the never-enrolled host ran the enrolment: " + seen.join(","));
});

test("review #447: a grant the relay does not admit, on a host that cannot enrol, is reported grant-refused after enrolment is tried", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-grant-bad-"));
  const node = new MbxNode(home, { host: "alpha" });
  const server = await startRelayServer(new RelayCore(), 0, "127.0.0.1");
  const origin = "http://127.0.0.1:" + (server.address() as AddressInfo).port, relay = origin + "/p/cleo";
  t.after(() => { for (const k of ["MBX_RELAY_GRANT_FILE", "MBX_RELAY_GRANT_RELAY"]) delete process.env[k]; dropGrantCache(); node.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); return new Promise<void>((r) => server.close(() => r())); });
  const token = mint(node);
  process.env.MBX_RELAY_GRANT_FILE = grantFile(home, token); process.env.MBX_RELAY_GRANT_RELAY = relay;
  const f: typeof fetch = async (input, init) => {
    const u = new URL(String(input)), h = new Headers(init?.headers);
    h.delete("x-mbx-grant"); // the relay never accepts this grant
    if (u.pathname.endsWith("/v1/relay/enrol")) return new Response(JSON.stringify({ error: "enrolment not authorized yet" }), { status: 403 });
    h.delete("x-mbx-sig");
    return fetch(origin + u.pathname.replace(/^\/p\/cleo/, "") + u.search, { ...init, headers: h });
  };
  assert.equal((await relayRoute(node, relay, f)).mode, "skip");
  const st = relayState(node, relay)!;
  assert.equal(st.state, "grant-refused", JSON.stringify(st)); assert.equal(st.status, 403);
});

test("review #447: a malformed percent-escape in the project name is not a project, and never throws", async (t) => {
  const w = await world(t);
  assert.equal(relayTarget("https://relay.example.com/p/%E0%A4%A"), null);
  assert.equal(relayTarget(w.relay)?.project, "cleo");
  process.env.MBX_RELAY_GRANT_FILE = grantFile(w.home, mint(w.node)); process.env.MBX_RELAY_GRANT_RELAY = "https://relay.example.com/p/%E0%A4%A";
  const g = resolveRelayGrant(w.node, w.relay);
  assert.ok(g.kind === "bad" && g.problem.code === "unbound" && /not a project base URL/.test(g.problem.message));
  const cli = spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "relay", "grant", "status", "--json"], { encoding: "utf8", timeout: 30_000,
    env: { ...process.env, MBX_HOME: w.home, AGENTMBX_DEV: "1", MBX_NO_UPDATE_CHECK: "1", MBX_RELAY_URL: w.relay } });
  assert.equal(cli.status, 0, cli.stderr); assert.doesNotMatch(cli.stderr, /URIError/);
});

