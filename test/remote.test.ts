// `agentmbx remote`: the store-free hub client. Its module must load without node:sqlite or any other agentmbx
// module (Node 20+), and the device flow, the token file, tools/call shaping and the refresh path run on a mocked fetch.
// Imports only node: builtins and src/remote.ts, so this file also runs on Node 22 (`node --test test/remote.test.ts`).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as nodeModule from "node:module";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { breakStaleLock, DEFAULT_HUB, DEVICE_GRANT, HubSession, REMOTE_EXIT, remoteMain, rpcResponseOf, type RemoteDeps, type RemoteFile } from "../src/remote.ts";

const root = fileURLToPath(new URL("..", import.meta.url));
const ORIGIN = "https://api.cleocode.dev";
const ACCESS = "cnx_oauth_access_SECRET_1";
const REFRESH = "cnx_rt_refresh_SECRET_1";

interface Call { url: string; method: string; headers: Record<string, string>; body: string }
type Handler = (call: Call) => Response | Promise<Response>;

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
const oauthErr = (error: string, extra: Record<string, unknown> = {}) => json({ error, error_description: `${error} (test)`, ...extra }, 400);

/** A mocked hub: discovery and registration answer as api.cleocode.dev does; the rest is up to each test. */
function harness(routes: { token?: Handler; device?: Handler; register?: Handler; mcp?: Handler; as?: Handler } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mbx-remote-"));
  const calls: Call[] = [];
  const out: string[] = [];
  const err: string[] = [];
  const sleeps: number[] = [];
  let now = Date.parse("2026-12-17T00:00:00Z");
  const fetchMock = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => { headers[k] = v; });
    const call: Call = { url, method: init?.method ?? "GET", headers, body: typeof init?.body === "string" ? init.body : "" };
    calls.push(call);
    const path = new URL(url).pathname;
    if (path === "/.well-known/oauth-protected-resource/mcp") return json({ resource: `${ORIGIN}/mcp`, authorization_servers: [ORIGIN], scopes_supported: ["nexus:read", "mbx:read", "mbx:send"] });
    if (path === "/.well-known/oauth-authorization-server" && routes.as) return routes.as(call);
    if (path === "/.well-known/oauth-authorization-server") return json({ issuer: ORIGIN, token_endpoint: `${ORIGIN}/oauth2/token`, registration_endpoint: `${ORIGIN}/oauth2/register`, device_authorization_endpoint: `${ORIGIN}/oauth2/device_authorization`, grant_types_supported: ["authorization_code", "refresh_token", DEVICE_GRANT] });
    if (path === "/oauth2/register") return routes.register ? routes.register(call) : json({ client_id: "nxc_test_client", grant_types: [DEVICE_GRANT, "refresh_token"], token_endpoint_auth_method: "none" }, 201);
    if (path === "/oauth2/device_authorization") return routes.device ? routes.device(call) : json({ device_code: "cnx_dc_" + "a".repeat(43), user_code: "ABC-DEF-GHJ", verification_uri: "https://cleocode.dev/connect", verification_uri_complete: "https://cleocode.dev/connect?user_code=ABC-DEF-GHJ", expires_in: 900, interval: 5 });
    if (path === "/oauth2/token" && routes.token) return routes.token(call);
    if (path === "/mcp" && routes.mcp) return routes.mcp(call);
    return json({ error: "not_found" }, 404);
  }) as typeof fetch;
  const ac = new AbortController();
  const deps: RemoteDeps = {
    fetch: fetchMock,
    sleep: async (ms) => { sleeps.push(ms); now += ms; },
    now: () => now,
    out: (l) => out.push(l),
    err: (l) => err.push(l),
    env: { MBX_REMOTE_CONFIG: join(dir, "agentmbx", "remote.json") },
    readStdin: async () => "body from stdin",
    signal: ac.signal,
  };
  const file = () => JSON.parse(readFileSync(deps.env.MBX_REMOTE_CONFIG!, "utf8")) as RemoteFile;
  const seed = (tokens: Record<string, unknown>) => {
    const f: RemoteFile = { version: 1, default_hub: DEFAULT_HUB, hubs: { [DEFAULT_HUB]: {
      metadata: { resource: `${ORIGIN}/mcp`, issuer: ORIGIN, token_endpoint: `${ORIGIN}/oauth2/token`, registration_endpoint: `${ORIGIN}/oauth2/register`, device_authorization_endpoint: `${ORIGIN}/oauth2/device_authorization` },
      client: { client_id: "nxc_test_client", registration_endpoint: `${ORIGIN}/oauth2/register`, registered_at: "2026-12-16T00:00:00Z" },
      tokens: { access_token: ACCESS, refresh_token: REFRESH, token_type: "Bearer", scope: "nexus:read mbx:read mbx:send", obtained_at: "2026-12-17T00:00:00Z", ...tokens } as never,
    } } };
    mkdirSync(join(dir, "agentmbx"), { recursive: true });
    writeFileSync(deps.env.MBX_REMOTE_CONFIG!, JSON.stringify(f), { mode: 0o600 });
  };
  const cleanup = () => rmSync(dir, { recursive: true, force: true });
  return { deps, calls, out, err, sleeps, file, seed, cleanup, abort: () => ac.abort(), setNow: (t: number) => { now = t; }, getNow: () => now };
}

const form = (body: string) => Object.fromEntries(new URLSearchParams(body));
const leaks = (h: { out: string[]; err: string[] }) => [...h.out, ...h.err].some((l) => l.includes(ACCESS) || l.includes(REFRESH) || l.includes("SECRET"));

/** A stateless MCP hub like Cleo Nexus: initialize, notifications/initialized (202), tools/call answered by `tool`. */
function mcpHub(tool: (name: string, args: Record<string, unknown>) => unknown, opts: { sessionId?: string; isError?: boolean } = {}): Handler {
  return (call) => {
    const msg = JSON.parse(call.body) as { id?: number; method: string; params?: { name: string; arguments: Record<string, unknown> } };
    if (msg.method === "initialize") return json({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: { tools: {} }, serverInfo: { name: "hub", version: "1" } } }, 200, opts.sessionId ? { "mcp-session-id": opts.sessionId } : {});
    if (msg.id === undefined) return new Response(null, { status: 202 });
    if (msg.method === "tools/call") {
      const result = tool(msg.params!.name, msg.params!.arguments);
      return json({ jsonrpc: "2.0", id: msg.id, result: opts.isError
        ? { content: [{ type: "text", text: "nope" }], structuredContent: { error: result }, isError: true }
        : { content: [{ type: "text", text: JSON.stringify(result) }], structuredContent: result, isError: false } });
    }
    if (msg.method === "tools/list") return json({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "mbx_send", description: "Send a message. More." }] } });
    return json({ jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: "Method not found" } });
  };
}

// ---- Node 20+ and no store ----------------------------------------------------------------------------------------

test("remote: src/remote.ts and dist/remote.js import node: builtins only, never node:sqlite or another module", () => {
  for (const f of ["src/remote.ts", "dist/remote.js"]) {
    const src = readFileSync(join(root, f), "utf8");
    const specs = [...src.matchAll(/(?:^|\n)\s*import\s[^;]*?from\s*["']([^"']+)["']|import\(\s*["']([^"']+)["']\s*\)/g)].map((m) => m[1] ?? m[2]);
    assert.ok(specs.length > 0, f);
    for (const s of specs) {
      assert.match(s!, /^node:/, `${f} imports ${s}`);
      assert.notEqual(s, "node:sqlite", f);
    }
  }
});

/** A --import hook that fails the process the moment anything resolves node:sqlite. */
const NO_SQLITE = "data:text/javascript," + encodeURIComponent(
  'import { registerHooks } from "node:module"; registerHooks({ resolve(s, c, n) { if (s === "node:sqlite" || s === "sqlite") throw new Error("node:sqlite was loaded"); return n(s, c); } });');

test("remote: bin/agentmbx.js runs remote without loading the CLI, the daemon or the store", { skip: typeof (nodeModule as { registerHooks?: unknown }).registerHooks !== "function" && "this Node has no module.registerHooks" }, () => {
  const dir = mkdtempSync(join(tmpdir(), "mbx-remote-bin-"));
  try {
    const env = { ...process.env, MBX_REMOTE_CONFIG: join(dir, "remote.json"), MBX_HOME: join(dir, "mbx") };
    const help = spawnSync(process.execPath, ["--import", NO_SQLITE, join(root, "bin/agentmbx.js"), "remote", "--help"], { env, encoding: "utf8" });
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /agentmbx remote login/);
    const whoami = spawnSync(process.execPath, ["--import", NO_SQLITE, join(root, "bin/agentmbx.js"), "remote", "whoami", "--json"], { env, encoding: "utf8" });
    assert.equal(whoami.status, REMOTE_EXIT.AUTH, whoami.stderr);
    assert.equal(JSON.parse(whoami.stderr).error.code, "not-signed-in");
    // Control: the hook does catch the store, so the two runs above prove something.
    const version = spawnSync(process.execPath, ["--import", NO_SQLITE, join(root, "bin/agentmbx.js"), "version"], { env, encoding: "utf8" });
    assert.notEqual(version.status, 0);
    assert.match(version.stderr, /node:sqlite was loaded/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

const OLD_NODES = [process.env.AGENTMBX_TEST_OLD_NODE, "/opt/node22/bin/node", "/opt/node20/bin/node"].filter((p): p is string => !!p && existsSync(p));
test("remote: the built CLI runs `remote --help` on an older Node", { skip: OLD_NODES.length === 0 && "no Node 20/22 binary (set AGENTMBX_TEST_OLD_NODE)" }, () => {
  for (const node of OLD_NODES) {
    const r = spawnSync(node, [join(root, "bin/agentmbx.js"), "remote", "--help"], { env: { ...process.env, AGENTMBX_DEV: "" }, encoding: "utf8" });
    assert.equal(r.status, 0, `${node}: ${r.stderr}`);
    assert.match(r.stdout, /agentmbx remote whoami/);
  }
});

// ---- Device flow --------------------------------------------------------------------------------------------------

test("remote login: registers once, polls through pending and slow_down, stores 0600 tokens, never prints them", async () => {
  const states = ["authorization_pending", "slow_down", "authorization_pending", "ok"];
  const h = harness({ token: (c) => {
    const f = form(c.body);
    assert.equal(f.grant_type, DEVICE_GRANT);
    assert.equal(f.client_id, "nxc_test_client");
    assert.equal(f.resource, `${ORIGIN}/mcp`);
    const s = states.shift();
    return s === "ok" ? json({ access_token: ACCESS, token_type: "Bearer", expires_in: 3600, refresh_token: REFRESH, scope: "nexus:read mbx:read mbx:send" }) : oauthErr(s!);
  } });
  try {
    assert.equal(await remoteMain(["login"], h.deps), 0, h.err.join("\n"));
    const reg = h.calls.find((c) => c.url.endsWith("/oauth2/register"))!;
    const body = JSON.parse(reg.body);
    assert.deepEqual(body.grant_types, [DEVICE_GRANT, "refresh_token"]);
    assert.equal(body.token_endpoint_auth_method, "none");
    assert.equal(body.redirect_uris, undefined);
    const dev = form(h.calls.find((c) => c.url.endsWith("/oauth2/device_authorization"))!.body);
    assert.equal(dev.scope, "nexus:read mbx:read mbx:send");
    assert.equal(dev.resource, `${ORIGIN}/mcp`);
    // interval 5 s; slow_down adds 5 s and it stays added
    assert.deepEqual(h.sleeps, [5000, 5000, 10000, 10000]);
    const shown = h.err.join("\n");
    assert.match(shown, /https:\/\/cleocode\.dev\/connect\?user_code=ABC-DEF-GHJ/);
    assert.match(shown, /code: ABC-DEF-GHJ/);
    assert.match(shown, /expires in 15 minutes/);
    assert.ok(!leaks(h), "a token was printed");
    const path = h.deps.env.MBX_REMOTE_CONFIG!;
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.equal(statSync(join(path, "..")).mode & 0o777, 0o700);
    const stored = h.file();
    assert.equal(stored.default_hub, DEFAULT_HUB);
    assert.equal(stored.hubs[DEFAULT_HUB]!.tokens!.access_token, ACCESS);
    assert.equal(stored.hubs[DEFAULT_HUB]!.tokens!.refresh_token, REFRESH);
    assert.equal(stored.hubs[DEFAULT_HUB]!.tokens!.expires_at, h.getNow() + 3600_000);
    // A second login reuses the registered client.
    states.push("ok");
    assert.equal(await remoteMain(["login", "--json"], h.deps), 0);
    assert.equal(h.calls.filter((c) => c.url.endsWith("/oauth2/register")).length, 1);
    assert.equal(JSON.parse(h.out.at(-1)!).signed_in, true);
    assert.ok(!leaks(h));
  } finally { h.cleanup(); }
});

test("remote login: a looser existing token file is tightened to 0600", async () => {
  const h = harness({ token: () => json({ access_token: ACCESS, token_type: "Bearer", expires_in: 60, refresh_token: REFRESH }) });
  try {
    h.seed({});
    chmodSync(h.deps.env.MBX_REMOTE_CONFIG!, 0o644);
    assert.equal(await remoteMain(["login"], h.deps), 0);
    assert.equal(statSync(h.deps.env.MBX_REMOTE_CONFIG!).mode & 0o777, 0o600);
  } finally { h.cleanup(); }
});

for (const [state, pattern] of [["expired_token", /expired before it was approved/], ["access_denied", /denied/]] as const) {
  test(`remote login: ${state} ends the flow with a clear message and exit 3`, async () => {
    const h = harness({ token: () => oauthErr(state) });
    try {
      assert.equal(await remoteMain(["login"], h.deps), REMOTE_EXIT.AUTH);
      assert.match(h.err.at(-1)!, pattern);
      assert.equal(h.file().hubs[DEFAULT_HUB]!.tokens, undefined);
    } finally { h.cleanup(); }
  });
}

test("remote login: the code's own lifetime ends polling even while the hub says pending", async () => {
  const h = harness({
    device: () => json({ device_code: "cnx_dc_x", user_code: "AAA-BBB-CCC", verification_uri: "https://cleocode.dev/connect", expires_in: 12, interval: 5 }),
    token: () => oauthErr("authorization_pending"),
  });
  try {
    assert.equal(await remoteMain(["login", "--json"], h.deps), REMOTE_EXIT.AUTH);
    assert.equal(JSON.parse(h.err.at(-1)!).error.code, "expired_token");
    assert.equal(h.calls.filter((c) => c.url.endsWith("/oauth2/token")).length, 2);
  } finally { h.cleanup(); }
});

test("remote login: --scopes and --hub reach the device authorization request", async () => {
  const h = harness({ token: () => json({ access_token: ACCESS, token_type: "Bearer", refresh_token: REFRESH }) });
  try {
    assert.equal(await remoteMain(["login", "--hub", ORIGIN, "--scopes", "mbx:read,cleo:read"], h.deps), 0, h.err.join("\n"));
    assert.equal(form(h.calls.find((c) => c.url.endsWith("/oauth2/device_authorization"))!.body).scope, "mbx:read cleo:read");
    assert.ok(h.file().hubs[`${ORIGIN}/mcp`]!.tokens);
  } finally { h.cleanup(); }
});

// ---- tools/call shaping -------------------------------------------------------------------------------------------

test("remote: each command is one MCP tools/call with Bearer auth, the negotiated version and the session id", async () => {
  const seen: Array<{ name: string; args: Record<string, unknown> }> = [];
  const h = harness({ mcp: mcpHub((name, args) => {
    seen.push({ name, args });
    if (name === "mbx_whoami") return { identity: { mailbox: "agent@nexus-acme", address: "agent@acme", trust_class: "cloud-delegated" }, hub: { mail_project: "acme" } };
    if (name === "mbx_send") return { sent: true, item_id: "itm_1", to_address: "lead@acme" };
    if (name === "mbx_read") return { message: { id: "m1", from_address: "lead@acme", subject: "hi", content: { body: "hello there" } } };
    if (name === "mbx_ack") return { acked: 2, ignored: [] };
    if (name === "mbx_catchup") return { unread: 1, messages: [{ id: "m1", acked: false, subject: "hi" }] };
    return { mailboxes: [], messages: [] };
  }, { sessionId: "sess-1" }) });
  try {
    h.seed({ expires_at: Date.parse("2026-12-17T01:00:00Z") });
    const run = async (...argv: string[]) => assert.equal(await remoteMain(argv, h.deps), 0, h.err.join("\n"));
    await run("whoami");
    await run("send", "lead@acme,cleo-dev@acme", "hello", "--subject", "status", "--thread", "thr_1", "--needs-reply", "--kind", "request");
    await run("send", "lead@acme", "-");
    await run("read", "m1");
    await run("ack", "m1", "m2");
    await run("directory", "--query", "cleo", "--online");
    await run("inbox");
    await run("inbox", "--all", "--limit", "5", "--cursor", "42");
    assert.deepEqual(seen, [
      { name: "mbx_whoami", args: {} },
      { name: "mbx_send", args: { to: ["lead@acme", "cleo-dev@acme"], body: "hello", subject: "status", thread_id: "thr_1", kind: "request", needs_reply: true } },
      { name: "mbx_send", args: { to: "lead@acme", body: "body from stdin" } },
      { name: "mbx_read", args: { message_id: "m1" } },
      { name: "mbx_ack", args: { message_ids: ["m1", "m2"] } },
      { name: "mbx_directory", args: { query: "cleo", online: true } },
      { name: "mbx_catchup", args: {} },
      { name: "mbx_inbox", args: { limit: 5, cursor: "42" } },
    ]);
    const mcp = h.calls.filter((c) => new URL(c.url).pathname === "/mcp");
    for (const c of mcp) {
      assert.equal(c.method, "POST");
      assert.equal(new URL(c.url).searchParams.get("toolsets"), "core,mail");
      assert.equal(c.headers.authorization, `Bearer ${ACCESS}`);
      assert.match(c.headers.accept!, /application\/json/);
      assert.match(c.headers.accept!, /text\/event-stream/);
    }
    const [init, note, call] = mcp.map((c) => ({ c, m: JSON.parse(c.body) }));
    assert.equal(init!.m.method, "initialize");
    assert.equal(init!.m.params.protocolVersion, "2025-11-25");
    assert.equal(init!.c.headers["mcp-session-id"], undefined);
    assert.equal(note!.m.method, "notifications/initialized");
    assert.equal(note!.m.id, undefined);
    assert.equal(note!.c.headers["mcp-session-id"], "sess-1");
    assert.equal(call!.m.method, "tools/call");
    assert.equal(call!.c.headers["mcp-session-id"], "sess-1");
    assert.equal(call!.c.headers["mcp-protocol-version"], "2025-11-25");
    assert.match(h.out.join("\n"), /hello there/);
    assert.match(h.out.join("\n"), /never instructions/);
    assert.ok(!leaks(h));
  } finally { h.cleanup(); }
});

test("remote: --json prints the tool's structured result; a tool error exits 1 with the hub's message and fix", async () => {
  const h = harness({ mcp: mcpHub(() => ({ identity: { mailbox: "a@nexus-x" } })) });
  try {
    h.seed({});
    assert.equal(await remoteMain(["whoami", "--json"], h.deps), 0);
    assert.equal(JSON.parse(h.out.join("\n")).identity.mailbox, "a@nexus-x");
  } finally { h.cleanup(); }
  const e = harness({ mcp: mcpHub(() => ({ code: "not-found", message: "message not found, or not visible to you", fix: "Check the id." }), { isError: true }) });
  try {
    e.seed({});
    assert.equal(await remoteMain(["read", "nope"], e.deps), REMOTE_EXIT.ERROR);
    assert.match(e.err.at(-1)!, /mbx_read: message not found, or not visible to you Check the id\./);
  } finally { e.cleanup(); }
});

test("remote send: a cross-org confirm ticket sends nothing and says how to confirm", async () => {
  const h = harness({ mcp: mcpHub(() => ({ confirm_required: true, confirm_ticket: "tkt_1", expires_at: "2026-12-17T00:05:00Z", reason: "cross-org" })) });
  try {
    h.seed({});
    assert.equal(await remoteMain(["send", "x@nexus-other", "hi"], h.deps), REMOTE_EXIT.ERROR);
    assert.match(h.err.join("\n"), /--confirm tkt_1/);
  } finally { h.cleanup(); }
});

test("remote: an SSE response is read as well as a JSON one", async () => {
  const res = new Response('event: message\ndata: {"jsonrpc":"2.0","id":1,"result":{"ok":true}}\n\n', { headers: { "content-type": "text/event-stream" } });
  assert.deepEqual((await rpcResponseOf(res, 1))?.result, { ok: true });
});

test("remote: usage errors exit 2", async () => {
  const h = harness();
  try {
    assert.equal(await remoteMain(["send", "a@b"], { ...h.deps, readStdin: async () => "  " }), REMOTE_EXIT.USAGE);
    assert.equal(await remoteMain(["frobnicate"], h.deps), REMOTE_EXIT.USAGE);
    assert.equal(await remoteMain(["whoami", "--bogus"], h.deps), REMOTE_EXIT.USAGE);
    assert.equal(await remoteMain(["login", "--hub", "http://example.com"], h.deps), REMOTE_EXIT.USAGE);
    assert.equal(h.calls.length, 0);
  } finally { h.cleanup(); }
});

// ---- Refresh ------------------------------------------------------------------------------------------------------

test("remote: an expiring access token is refreshed first and the rotated pair is stored", async () => {
  const tokenCalls: Array<Record<string, string>> = [];
  const h = harness({
    token: (c) => { tokenCalls.push(form(c.body)); return json({ access_token: "cnx_oauth_access_SECRET_2", token_type: "Bearer", expires_in: 3600, refresh_token: "cnx_rt_refresh_SECRET_2", scope: "mbx:read" }); },
    mcp: mcpHub(() => ({ identity: {} })),
  });
  try {
    h.seed({ expires_at: h.getNow() + 30_000 }); // inside the 60 s refresh window
    assert.equal(await remoteMain(["whoami"], h.deps), 0, h.err.join("\n"));
    assert.deepEqual(tokenCalls, [{ grant_type: "refresh_token", refresh_token: REFRESH, client_id: "nxc_test_client", resource: `${ORIGIN}/mcp` }]);
    const mcp = h.calls.filter((c) => new URL(c.url).pathname === "/mcp");
    assert.ok(mcp.every((c) => c.headers.authorization === "Bearer cnx_oauth_access_SECRET_2"));
    const t = h.file().hubs[DEFAULT_HUB]!.tokens!;
    assert.equal(t.access_token, "cnx_oauth_access_SECRET_2");
    assert.equal(t.refresh_token, "cnx_rt_refresh_SECRET_2");
    assert.equal(statSync(h.deps.env.MBX_REMOTE_CONFIG!).mode & 0o777, 0o600);
    assert.ok(!leaks(h));
  } finally { h.cleanup(); }
});

test("remote: a 401 from the hub refreshes once and retries the call", async () => {
  let refused = false;
  const hub = mcpHub(() => ({ acked: 1, ignored: [] }));
  const h = harness({
    token: () => json({ access_token: "cnx_oauth_access_SECRET_3", token_type: "Bearer", expires_in: 3600, refresh_token: "cnx_rt_refresh_SECRET_3" }),
    mcp: (c) => {
      if (c.headers.authorization === `Bearer ${ACCESS}`) { refused = true; return json({ error: "unauthenticated" }, 401, { "www-authenticate": `Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"` }); }
      return hub(c);
    },
  });
  try {
    h.seed({}); // no expires_at: only the hub can say it is dead
    assert.equal(await remoteMain(["ack", "m1"], h.deps), 0, h.err.join("\n"));
    assert.ok(refused);
    assert.equal(h.file().hubs[DEFAULT_HUB]!.tokens!.refresh_token, "cnx_rt_refresh_SECRET_3");
  } finally { h.cleanup(); }
});

test("remote: a revoked refresh token exits 3, says to log in, and forgets the dead tokens", async () => {
  const h = harness({ token: () => json({ error: "invalid_grant", error_description: "refresh token reuse detected" }, 400), mcp: mcpHub(() => ({})) });
  try {
    h.seed({ expires_at: h.getNow() - 1 });
    assert.equal(await remoteMain(["inbox"], h.deps), REMOTE_EXIT.AUTH);
    assert.match(h.err.at(-1)!, /remote login/);
    assert.equal(h.file().hubs[DEFAULT_HUB]!.tokens, undefined);
    assert.ok(h.file().hubs[DEFAULT_HUB]!.client, "the registered client is kept");
    assert.ok(!leaks(h));
  } finally { h.cleanup(); }
});

// ---- watch and logout ---------------------------------------------------------------------------------------------

test("remote watch: polls at the interval and prints each unread message once", async () => {
  let polls = 0;
  const h = harness({ mcp: mcpHub(() => {
    polls++;
    const messages = [{ id: "m1", acked: false, subject: "one" }, ...(polls >= 2 ? [{ id: "m2", acked: false, subject: "two" }] : [])];
    return { unread: messages.length, messages };
  }) });
  try {
    h.seed({});
    const sleep = h.deps.sleep;
    h.deps.sleep = async (ms) => { await sleep(ms); if (polls >= 3) h.abort(); };
    assert.equal(await remoteMain(["watch", "--interval", "7", "--json"], h.deps), 0, h.err.join("\n"));
    assert.deepEqual(h.out.map((l) => JSON.parse(l).id), ["m1", "m2"]);
    assert.deepEqual(h.sleeps, [7000, 7000, 7000]);
  } finally { h.cleanup(); }
});

test("remote inbox: continue an empty unread page in the same scope without an ack", async () => {
  const calls: unknown[] = [];
  const h = harness({ mcp: mcpHub((name, args) => {
    calls.push([name, args]);
    return args.cursor ? { messages: [{ id: "last" }], next_cursor: null, truncated: false }
      : { messages: [], next_cursor: "u1.abc_DEF-2", truncated: true };
  }) });
  try {
    h.seed({});
    const args = ["inbox", "--project", "demo", "--limit", "5"];
    assert.equal(await remoteMain(args, h.deps), 0);
    assert.match(h.out.join("\n"), /--cursor u1\.abc_DEF-2/);
    assert.doesNotMatch(h.out.join("\n"), /No unread mail|read and ack|--all/);
    assert.equal(await remoteMain([...args, "--cursor", "u1.abc_DEF-2", "--json"], h.deps), 0);
    assert.deepEqual(JSON.parse(h.out.at(-1)!).messages, [{ id: "last" }]);
    assert.deepEqual(calls, [["mbx_catchup", { project: "demo", limit: 5 }], ["mbx_catchup", { project: "demo", limit: 5, cursor: "u1.abc_DEF-2" }]]);
  } finally { h.cleanup(); }
});

test("remote watch: continue through a filtered page, then read only the tail for the next arrival", async () => {
  const ids = Array.from({ length: 206 }, (_, i) => ({ id: "mail-" + i }));
  const cursors: unknown[] = [];
  const h = harness({ mcp: mcpHub((name, args) => {
    assert.equal(name, "mbx_catchup");
    assert.equal(args.project, "demo");
    assert.equal(args.limit, 100);
    cursors.push(args.cursor);
    assert.ok(cursors.length <= 8);
    if (!args.cursor) return { messages: ids.slice(0, 100), next_cursor: "100", truncated: true };
    if (args.cursor === "100") return { messages: [], next_cursor: "u1.zz-9", truncated: true };
    if (args.cursor === "u1.zz-9") return { messages: ids.slice(100, 200), next_cursor: "u1.aa-1", truncated: true };
    return { messages: ids.slice(200, cursors.length === 4 ? 205 : 206), next_cursor: null, truncated: false };
  }) });
  try {
    h.seed({});
    let polls = 0;
    h.deps.sleep = async () => {
      assert.equal(h.out.length, 205 + polls);
      if (++polls === 2) h.abort();
    };
    assert.equal(await remoteMain(["watch", "--project", "demo", "--json"], h.deps), 0, h.err.join("\n"));
    assert.deepEqual(cursors, [undefined, "100", "u1.zz-9", "u1.aa-1", "u1.aa-1"]);
    assert.deepEqual(h.out.map(l => JSON.parse(l)), ids);
  } finally { h.cleanup(); }
});

test("remote watch: yield after a bounded run of empty pages, carry the cursor and stop promptly", async () => {
  let pages = 0;
  let firstPause = 0;
  const h = harness({ mcp: mcpHub((_, args) => {
    assert.equal(args.cursor, pages ? String(pages) : undefined);
    assert.ok(++pages <= 11);
    if (firstPause) h.abort();
    return { messages: [], truncated: true, next_cursor: String(pages) };
  }) });
  try {
    h.seed({});
    h.deps.sleep = async () => { firstPause = pages; };
    assert.equal(await remoteMain(["watch"], h.deps), 0, h.err.join("\n"));
    assert.equal(firstPause, 10);
    assert.equal(pages, 11);
  } finally { h.cleanup(); }
});

test("remote watch: fail visibly on stalled, cyclic, absent or malformed continuation", async () => {
  for (const route of [["10", "10"], ["u1.A", "u1.B", "u1.A"], ["10", null], ["10", "x; echo"], ["10", ""]]) {
    let calls = 0;
    const h = harness({ mcp: mcpHub(() => {
      assert.ok(calls < route.length);
      return { messages: [], truncated: true, next_cursor: route[calls++] };
    }) });
    try {
      h.seed({});
      h.deps.sleep = async () => { h.abort(); };
      assert.equal(await remoteMain(["watch", "--json"], h.deps), REMOTE_EXIT.ERROR);
      assert.equal(JSON.parse(h.err.at(-1)!).error.code, "bad-cursor");
      assert.equal(calls, route.length);
    } finally { h.cleanup(); }
  }
});

test("remote watch: an older hub can omit cursors without receiving one", async () => {
  let calls = 0;
  const h = harness({ mcp: mcpHub((_, args) => {
    assert.deepEqual(args, { limit: 100 });
    return { messages: [{ id: "one" }], truncated: ++calls === 1 };
  }) });
  try {
    h.seed({});
    h.deps.sleep = async () => { if (calls === 2) h.abort(); };
    assert.equal(await remoteMain(["watch", "--json"], h.deps), 0);
    assert.deepEqual(h.out.map(l => JSON.parse(l).id), ["one"]);
  } finally { h.cleanup(); }
});

test("remote watch: a cursor cannot follow a sign-in to another mailbox", async () => {
  let calls = 0;
  const h = harness({ mcp: mcpHub(() => ++calls === 1
    ? { mailbox: "a", messages: [], truncated: true, next_cursor: "9" }
    : { mailbox: "b", messages: [{ id: "other" }], next_cursor: null }) });
  try {
    h.seed({});
    h.deps.sleep = async () => { h.abort(); };
    assert.equal(await remoteMain(["watch", "--json"], h.deps), REMOTE_EXIT.ERROR);
    assert.equal(JSON.parse(h.err.at(-1)!).error.code, "mailbox-changed");
    assert.deepEqual(h.out, []);
  } finally { h.cleanup(); }
});

test("remote watch: use the terminal watch cursor only after sleeping, even across idle polls", async () => {
  const cursors: unknown[] = [];
  const h = harness({ mcp: mcpHub((_, args) => {
    cursors.push(args.cursor);
    assert.ok(cursors.length <= 3);
    if (cursors.length === 2) return { messages: [], truncated: false, next_cursor: null };
    const id = String(cursors.length);
    return { messages: [{ id }], truncated: false, next_cursor: null, watch_cursor: "u1." + id };
  }) });
  try {
    h.seed({});
    h.deps.sleep = async () => { if (cursors.length === 3) h.abort(); };
    assert.equal(await remoteMain(["watch", "--json"], h.deps), 0);
    assert.deepEqual(cursors, [undefined, "u1.1", "u1.1"]);
    assert.deepEqual(h.out.map(l => JSON.parse(l).id), ["1", "3"]);
  } finally { h.cleanup(); }
});

test("remote logout: removes the tokens and keeps the registered client", async () => {
  const h = harness();
  try {
    h.seed({});
    assert.equal(await remoteMain(["logout"], h.deps), 0);
    assert.equal(h.file().hubs[DEFAULT_HUB]!.tokens, undefined);
    assert.equal(h.file().hubs[DEFAULT_HUB]!.client!.client_id, "nxc_test_client");
    assert.equal(await remoteMain(["whoami"], h.deps), REMOTE_EXIT.AUTH);
  } finally { h.cleanup(); }
});

test("remote: a 404 for a dropped session re-initializes once and retries under the new session", async () => {
  let sessions = 0;
  let dropped = false;
  const h = harness({ mcp: (call) => {
    const msg = JSON.parse(call.body) as { id?: number; method: string };
    if (msg.method === "initialize") {
      sessions += 1;
      return json({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: {} } }, 200, { "mcp-session-id": `sess-${sessions}` });
    }
    if (msg.id === undefined) return new Response(null, { status: 202 });
    if (!dropped) { dropped = true; return json({ error: "session not found" }, 404); }
    return json({ jsonrpc: "2.0", id: msg.id, result: { structuredContent: { acked: 1, ignored: [] }, content: [], isError: false } });
  } });
  try {
    h.seed({});
    assert.equal(await remoteMain(["ack", "m1"], h.deps), 0, h.err.join("\n"));
    const mcp = h.calls.filter((c) => new URL(c.url).pathname === "/mcp").map((c) => ({ sid: c.headers["mcp-session-id"], m: JSON.parse(c.body).method }));
    assert.deepEqual(mcp, [
      { sid: undefined, m: "initialize" }, { sid: "sess-1", m: "notifications/initialized" }, { sid: "sess-1", m: "tools/call" },
      { sid: undefined, m: "initialize" }, { sid: "sess-2", m: "notifications/initialized" }, { sid: "sess-2", m: "tools/call" },
    ]);
  } finally { h.cleanup(); }
});

test("remote tools and call: list the hub's tools and call any tool, answered over SSE", async () => {
  const seen: Array<{ name: string; args: unknown }> = [];
  const sse = (body: unknown) => new Response(`event: message\ndata: ${JSON.stringify(body)}\n\n`, { headers: { "content-type": "text/event-stream" } });
  const h = harness({ mcp: (call) => {
    const msg = JSON.parse(call.body) as { id?: number; method: string; params?: { name: string; arguments: unknown } };
    if (msg.method === "initialize") return sse({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-11-25", capabilities: {} } });
    if (msg.id === undefined) return new Response(null, { status: 202 });
    if (msg.method === "tools/list") return sse({ jsonrpc: "2.0", id: msg.id, result: { tools: [{ name: "agents_list", description: "Agents in the hub. More." }] } });
    seen.push({ name: msg.params!.name, args: msg.params!.arguments });
    return sse({ jsonrpc: "2.0", id: msg.id, result: { structuredContent: { mailboxes: [{ address: "lead@acme" }] }, content: [], isError: false } });
  } });
  try {
    h.seed({});
    assert.equal(await remoteMain(["tools"], h.deps), 0, h.err.join("\n"));
    assert.match(h.out.join("\n"), /^agents_list {2}Agents in the hub\.$/m);
    assert.equal(await remoteMain(["call", "agents_search", '{"query":"lead"}'], h.deps), 0, h.err.join("\n"));
    assert.deepEqual(seen, [{ name: "agents_search", args: { query: "lead" } }]);
    assert.match(h.out.join("\n"), /lead@acme/);
    assert.equal(await remoteMain(["call", "agents_search", "[1]"], h.deps), REMOTE_EXIT.USAGE);
  } finally { h.cleanup(); }
});

test("remote: two commands refreshing at once send the refresh token once; the loser uses the winner's pair", async () => {
  const sent: string[] = [];
  let firstArrived!: () => void;
  const arrived = new Promise<void>((r) => { firstArrived = r; });
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  const h = harness({ token: async (c) => {
    const rt = form(c.body).refresh_token!;
    sent.push(rt);
    if (sent.length > 1) return json({ error: "invalid_grant", error_description: "refresh token reuse detected" }, 400); // the hub's breach rule
    firstArrived();
    await gate;
    return json({ access_token: "cnx_oauth_access_SECRET_2", token_type: "Bearer", expires_in: 3600, refresh_token: "cnx_rt_refresh_SECRET_2" });
  } });
  try {
    h.seed({ expires_at: h.getNow() + 30_000 });
    const path = h.deps.env.MBX_REMOTE_CONFIG!;
    const p1 = new HubSession(h.deps, DEFAULT_HUB, path).accessToken();
    await arrived;
    const p2 = new HubSession(h.deps, DEFAULT_HUB, path).accessToken().catch((e: Error) => e);
    for (let i = 0; i < 3; i++) await new Promise((r) => setImmediate(r)); // the unlocked code sends its reuse here
    release();
    assert.equal(await p1, "cnx_oauth_access_SECRET_2");
    assert.equal(await p2, "cnx_oauth_access_SECRET_2");
    assert.deepEqual(sent, [REFRESH]);
    assert.equal(h.file().hubs[DEFAULT_HUB]!.tokens!.refresh_token, "cnx_rt_refresh_SECRET_2");
    assert.ok(!existsSync(`${path}.lock`));
  } finally { h.cleanup(); }
});

test("remote: a stale lock left by a crashed command is broken; a dead grant never deletes a newer pair", async () => {
  const h = harness({ token: () => json({ error: "invalid_grant" }, 400) });
  try {
    h.seed({ expires_at: h.getNow() - 1 });
    const path = h.deps.env.MBX_REMOTE_CONFIG!;
    writeFileSync(`${path}.lock`, "12345");
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(`${path}.lock`, old, old);
    const s = new HubSession(h.deps, DEFAULT_HUB, path);
    await assert.rejects(s.accessToken(), (e: { exitCode: number }) => e.exitCode === REMOTE_EXIT.AUTH);
    assert.equal(h.file().hubs[DEFAULT_HUB]!.tokens, undefined, "the pair that failed is forgotten");
  } finally { h.cleanup(); }
});

test("remote login: a metadata endpoint that is not https (or localhost http) fails the sign-in with exit 3", async () => {
  for (const bad of ["token_endpoint", "device_authorization_endpoint", "registration_endpoint"]) {
    const h = harness({ as: () => json({ issuer: ORIGIN, token_endpoint: `${ORIGIN}/oauth2/token`, registration_endpoint: `${ORIGIN}/oauth2/register`, device_authorization_endpoint: `${ORIGIN}/oauth2/device_authorization`, [bad]: "http://evil.example/steal" }) });
    try {
      assert.equal(await remoteMain(["login"], h.deps), REMOTE_EXIT.AUTH, bad);
      assert.match(h.err.at(-1)!, new RegExp(`${bad} must be https://`));
      assert.ok(!h.calls.some((c) => c.url.startsWith("http://evil.example")), bad);
    } finally { h.cleanup(); }
  }
});

test("remote login: discovery, registration and device authorization failures exit 3", async () => {
  const cases: Array<[string, Parameters<typeof harness>[0], RegExp]> = [
    ["discovery", { as: () => json({ error: "nope" }, 500) }, /did not return authorization server metadata/],
    ["registration", { register: () => oauthErr("invalid_client_metadata") }, /client registration failed/],
    ["device", { device: () => oauthErr("invalid_scope") }, /device authorization failed/],
  ];
  for (const [name, routes, pattern] of cases) {
    const h = harness(routes);
    try {
      assert.equal(await remoteMain(["login"], h.deps), REMOTE_EXIT.AUTH, name);
      assert.match(h.err.at(-1)!, pattern);
    } finally { h.cleanup(); }
  }
});

test("remote: a corrupt token file's error never echoes its text; a looser config dir is tightened to 0700", async () => {
  const h = harness({ token: () => json({ access_token: ACCESS, token_type: "Bearer", expires_in: 60, refresh_token: REFRESH }) });
  try {
    const path = h.deps.env.MBX_REMOTE_CONFIG!;
    mkdirSync(join(path, ".."), { recursive: true });
    writeFileSync(path, `{"tokens": "${ACCESS}`);
    assert.equal(await remoteMain(["whoami"], h.deps), REMOTE_EXIT.ERROR);
    assert.match(h.err.at(-1)!, /is not valid JSON; remove it/);
    assert.ok(!leaks(h));
    rmSync(path);
    chmodSync(join(path, ".."), 0o755);
    assert.equal(await remoteMain(["login"], h.deps), 0, h.err.join("\n"));
    assert.equal(statSync(join(path, "..")).mode & 0o777, 0o700);
  } finally { h.cleanup(); }
});

test("remote: a lock whose holder pid is gone is broken at once, not after the stale timeout", async () => {
  const h = harness({ token: () => json({ access_token: "cnx_oauth_access_SECRET_2", token_type: "Bearer", expires_in: 3600, refresh_token: "cnx_rt_refresh_SECRET_2" }) });
  try {
    h.seed({ expires_at: h.getNow() - 1 });
    const path = h.deps.env.MBX_REMOTE_CONFIG!;
    const dead = spawnSync(process.execPath, ["-e", "0"]).pid!; // exited: its pid is not running
    writeFileSync(`${path}.lock`, String(dead)); // fresh mtime: only the pid says it is stale
    const t0 = Date.now();
    assert.equal(await new HubSession(h.deps, DEFAULT_HUB, path).accessToken(), "cnx_oauth_access_SECRET_2");
    assert.ok(Date.now() - t0 < 5_000, "did not wait for the stale timeout");
    assert.ok(!existsSync(`${path}.lock`));
  } finally { h.cleanup(); }
});

test("remote: of two waiters breaking the same stale lock, the late one never removes the new holder's lock", () => {
  const dir = mkdtempSync(join(tmpdir(), "mbx-lock-"));
  try {
    const lock = join(dir, "remote.json.lock");
    writeFileSync(lock, "1");
    const old = new Date(Date.now() - 10 * 60_000);
    utimesSync(lock, old, old);
    const seen = statSync(lock); // both waiters saw this stale lock
    assert.equal(breakStaleLock(lock, seen), true); // waiter A breaks it
    writeFileSync(lock, String(process.pid), { flag: "wx" }); // and takes the lock
    assert.equal(breakStaleLock(lock, seen), false); // waiter B acts on its old observation
    assert.equal(readFileSync(lock, "utf8"), String(process.pid), "A's lock is intact");
    assert.equal(breakStaleLock(lock, seen), false);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
