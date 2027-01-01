// Owner key backends (T052): the passphrase file, and the macOS Keychain helper (agentmbx-auth). The keychain tests use a
// FAKE helper (MBX_AUTH_HELPER) that keeps its key in a temp file, so no test touches the real Keychain or shows a prompt.
// The real Swift helper is exercised only through `summary` and `selftest`, which never read the Keychain or prompt.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { availableParallelism, loadavg, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { main } from "../src/cli.ts";
import { pairWith, startServer } from "../src/http.ts";
import { activePolicies, certifiedDevice } from "../src/policy.ts";
import { canonical, fingerprint, generateKeyPair, verifyData } from "../src/crypto.ts";
import { buildEnvelope, buildGrant, checkAuthority, grantPayload, ownerSignRequest, type Envelope, type Grant } from "../src/envelope.ts";
import { MbxNode, formatFor } from "../src/node.ts";
import {
  authHelperPath, createKeychainOwner, createOwnerKey, defaultOwnerBackend, helperError, keychainOwnerStatus, ownerInfo, ownerJsonPath,
  ownerPublicKey, ownerSignCanonical, runAuthHelper,
} from "../src/owner.ts";
import { writeNexusLink } from "../src/nexus-presence.ts";
import type { NexusDeps } from "../src/owner-approval-nexus.ts";
import { requestHash, toB64u, type ApprovalRequest } from "../src/owner-approval.ts";
import { addDevice } from "../src/owner-device.ts";
import { phone, SITE } from "./fixtures/phone.ts";
import { ownerStep } from "../src/setup.ts";
import { leadGrantFor, makeLeadGrants } from "../src/lead-grants.ts";
import { activeLead, makeLead } from "../src/lead-record.ts";
import { noteProject } from "../src/registry.ts";
import { setSessionPresence } from "../src/presence.ts";
import { GLOBAL_SCOPE, leadModeSummary, makeLeadMode } from "../src/lead-seat.ts";

const tmp = (p = "mbx-owner-") => mkdtempSync(join(tmpdir(), p));
const CRYPTO = fileURLToPath(new URL("../src/crypto.ts", import.meta.url));

/** A stand-in for agentmbx-auth: same commands and exit codes, key in $dir/key.json, every call logged to $dir/calls.jsonl.
 *  FAKE_AUTH_MODE=cancel makes sign exit 6 (prompt cancelled); =wrongkey signs with a different key. */
/** Set env vars on the real process.env (visible to children) and return the undo. */
function setEnv(patch: Record<string, string | undefined>): () => void {
  const prev: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(patch)) { prev[k] = process.env[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  return () => { for (const [k, v] of Object.entries(prev)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } };
}

function fakeHelper(dir = tmp("mbx-fakeauth-")): { path: string; dir: string; calls: () => { args: string[]; payload?: string }[] } {
  const path = join(dir, "agentmbx-auth");
  writeFileSync(path, `#!/usr/bin/env node
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { generateKeyPair, signData } from ${JSON.stringify(CRYPTO)};
const dir = ${JSON.stringify(dir)}, keyFile = dir + "/key.json", [cmd, file] = process.argv.slice(2);
appendFileSync(dir + "/calls.jsonl", JSON.stringify({ args: process.argv.slice(2), payload: cmd?.startsWith("sign") ? readFileSync(file, "utf8") : undefined }) + "\\n");
const key = existsSync(keyFile) ? JSON.parse(readFileSync(keyFile, "utf8")) : null;
if (cmd === "pubkey") { if (!key) { console.error("agentmbx-auth: no owner key in the Keychain"); process.exit(3); } console.log(key.publicKey); }
else if (cmd === "check") { if (process.env.FAKE_AUTH_MODE === "nogui") { console.error("agentmbx-auth: no GUI session here (SSH or a background session), so the Touch ID / password prompt can't be shown. Run this at the Mac"); process.exit(9); } console.log("ok"); }
else if (cmd === "init") { if (key) process.exit(4); const k = generateKeyPair(); writeFileSync(keyFile, JSON.stringify(k)); console.log(k.publicKey); }
else if (cmd === "sign") {
  if (!key) process.exit(3);
  if (existsSync(dir + "/autonomy") && readFileSync(dir + "/autonomy", "utf8") === "on") console.error("agentmbx-auth: signed under owner autonomy (no prompt)");
  else if (process.env.FAKE_AUTH_MODE === "cancel") { console.error("agentmbx-auth: not approved (Canceled by user.)"); process.exit(6); }
  const priv = process.env.FAKE_AUTH_MODE === "wrongkey" ? generateKeyPair().privateKey : key.privateKey;
  console.log(signData(priv, readFileSync(file)));
} else if (cmd === "session-status") console.log(existsSync(dir + "/session") ? readFileSync(dir + "/session", "utf8") : "none");
else if (cmd === "session-start") { writeFileSync(dir + "/session", "1893456000"); console.log("1893456000"); }
else if (cmd === "session-end") { if (existsSync(dir + "/session")) writeFileSync(dir + "/session", "none"); console.log("ended"); }
else if (cmd === "autonomy-start") { writeFileSync(dir + "/autonomy", "on"); console.log("on"); }
else if (cmd === "autonomy-end") { writeFileSync(dir + "/autonomy", "off"); console.log("off"); }
else if (cmd === "autonomy-status") {
  console.log(existsSync(dir + "/autonomy") ? readFileSync(dir + "/autonomy", "utf8") : "off");
  if (existsSync(dir + "/flip")) writeFileSync(dir + "/autonomy", "off"); // it is switched off right after this answer
}
else if (cmd === "trusted") { // no file: a trusted build. "legacy" predates the command, "fail" is a Keychain error, anything else is printed as is
  const t = existsSync(dir + "/trusted") ? readFileSync(dir + "/trusted", "utf8") : "yes";
  if (t === "legacy") { console.error("agentmbx-auth: usage: agentmbx-auth pubkey | init"); process.exit(2); }
  if (t === "fail") { console.error("agentmbx-auth: Keychain: error"); process.exit(7); }
  console.log(t);
}
else if (cmd === "trust") { // T908: only "Always Allow" on the macOS dialog trusts the build
  const choice = existsSync(dir + "/choice") ? readFileSync(dir + "/choice", "utf8") : "always";
  if (choice === "always") writeFileSync(dir + "/trusted", "yes");
  // "old": a 0.5.86/0.5.87 helper rewrote only the access list and printed "trusted" regardless
  console.log(choice === "always" || choice === "old" ? "trusted" : "untrusted");
}
else { console.error("agentmbx-auth: usage: agentmbx-auth pubkey | init"); process.exit(2); }
`);
  chmodSync(path, 0o755);
  const calls = () => existsSync(join(dir, "calls.jsonl"))
    ? readFileSync(join(dir, "calls.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as { args: string[]; payload?: string }) : [];
  return { path, dir, calls };
}

/** Run the CLI in-process with MBX_HOME/MBX_AUTH_HELPER set; returns the exit code and captured stdout. */
async function cli(env: Record<string, string>, argv: string[]): Promise<{ code: number; out: string; err: string }> {
  const saved = { ...process.env }, log = console.log, write = process.stderr.write.bind(process.stderr);
  let out = "", err = "";
  Object.assign(process.env, env);
  console.log = (...a: unknown[]) => { out += a.join(" ") + "\n"; };
  process.stderr.write = ((s: string) => { err += s; return true; }) as typeof process.stderr.write;
  try { process.exitCode = 0; await main(argv); return { code: Number(process.exitCode ?? 0), out, err }; }
  finally { console.log = log; process.stderr.write = write; for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k]; Object.assign(process.env, saved); process.exitCode = 0; }
}

test("guarded lead set CLI signs a synthetic appointment and rejects stale tokens before another owner prompt", async (t) => {
  const base = realpathSync(tmp()), home = join(base, "mbx"), project = mkdtempSync(join(base, "project-"));
  const fake = fakeHelper(base), bin = fileURLToPath(new URL("../bin/agentmbx.js", import.meta.url));
  const n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(base, { recursive: true, force: true, maxRetries: 5 }); });
  await createKeychainOwner(home, fake.path);
  n.registerAgent("second-lead");
  const env = { HOME: base, PATH: process.env.PATH, MBX_HOME: home, MBX_AUTH_HELPER: fake.path, MBX_NO_UPDATE_CHECK: "1", MBX_NO_MDNS: "1", MBX_NO_DESKTOP: "1" };
  const run = (...args: string[]) => spawnSync(process.execPath, [bin, "lead", ...args, "--project", project], { cwd: project, encoding: "utf8", timeout: 20_000, env });
  const prefix = run("guard", "--json");
  assert.equal(prefix.status, 0, prefix.stderr);
  const { token } = JSON.parse(prefix.stdout);
  const signedCalls = () => fake.calls().filter((c) => c.args[0] === "sign");
  const before = signedCalls().length;
  const success = run("set", "second-lead", "--expect-seat", token);
  assert.equal(success.status, 0, success.stderr);
  const lead = activeLead(n, project);
  assert.equal(lead?.agent, "second-lead");
  assert.equal(signedCalls().length, before + 1);
  assert.equal(JSON.parse(signedCalls().at(-1)!.payload!).id, lead?.id);
  const refused = run("set", "second-lead", "--expect-seat", token);
  assert.equal(refused.status, 1, refused.stderr);
  assert.match(refused.stderr, /changed; read a new guard/);
  assert.doesNotMatch(refused.stderr, /see: agentmbx/);
  assert.equal(signedCalls().length, before + 1);
  assert.equal(activeLead(n, project)?.id, lead?.id);
  const usage = run("set", "second-lead", "--expected-epoch", "1");
  assert.equal(usage.status, 2, usage.stderr);
  assert.equal(run("show", "--expected-epoch", "1").status, 0, "preserve previous non-set CLI behavior");
});

test("T854: real lead set, grant, context and revoke use a signed project record and a live MCP identity", async (t) => {
  const base = realpathSync(tmp()), home = join(base, "mbx"), project = mkdtempSync(join(base, "project-"));
  const fake = fakeHelper(base), bin = fileURLToPath(new URL("../bin/agentmbx.js", import.meta.url));
  const n = new MbxNode(home, { host: "alpha" }), client = new Client({ name: "claude", version: "test" });
  t.after(async () => { await client.close(); n.close(); rmSync(base, { recursive: true, force: true, maxRetries: 5 }); });
  await createKeychainOwner(home, fake.path);
  n.registerAgent("member");
  noteProject(n.store, "member", project, true);
  // T1021: the MCP server and the lead CLI run the committed dist (CI's check-dist keeps it identical to src), not src through
  // AGENTMBX_DEV: with HOME a fresh temp dir every start compiles cold, and src's type stripping made the first lead call time
  // out on macOS Intel runners. HOME is a temp dir, so dev mode's guards on the developer's real home are not needed here.
  const env = { HOME: base, PATH: base + ":" + process.env.PATH, MBX_HOME: home, MBX_AUTH_HELPER: fake.path,
    MBX_NO_UPDATE_CHECK: "1", MBX_NO_MDNS: "1" };
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], cwd: project,
    env: { ...env, MBX_AGENT: "boss", MBX_CLI: "claude" } }));
  const me = (await client.callTool({ name: "mbx_whoami", arguments: {} })).structuredContent as { agent: string };
  assert.equal(me.agent, "boss");
  const sid = n.store.db.prepare("SELECT session_id FROM sessions WHERE agent=? AND session_key IS NOT NULL").get(me.agent)!.session_id as string;
  // T1021: each lead call runs under a phase tracer (stderr only, never printed on a pass). A failed spawn's message carries the
  // elapsed time and the partial stderr; a timeout also carries the host's load, CPU count and live node processes.
  const trace = `--import=${fileURLToPath(new URL("./fixtures/spawn-trace.mjs", import.meta.url))}`;
  const diagnose = (r: ReturnType<typeof spawnSync>, ms: number): string => {
    let context = "";
    if ((r.error as NodeJS.ErrnoException | undefined)?.code === "ETIMEDOUT") {
      let nodes = "unknown";
      try { nodes = String(execFileSync("/bin/ps", ["-A", "-o", "comm"], { encoding: "utf8" }).split("\n").filter((c) => /(^|\/)node$/.test(c.trim())).length); }
      catch { /* ps unavailable */ }
      context = `\nloadavg ${loadavg().map((l) => l.toFixed(2)).join(" ")}, availableParallelism ${availableParallelism()}, live node processes ${nodes}`;
    }
    return `lead spawn failed after ${ms} ms${context}\nstderr so far:\n${String(r.stderr ?? "")}`;
  };
  const lead = (args: string[], cancel = false) => {
    const started = Date.now();
    const r = spawnSync(process.execPath, [bin, "lead", ...args, "--project", project], { cwd: project, encoding: "utf8", timeout: 15_000,
      env: { ...env, NODE_OPTIONS: trace, ...(cancel ? { FAKE_AUTH_MODE: "cancel" } : {}) } });
    if (r.error) r.error.message += `\n${diagnose(r, Date.now() - started)}`;
    assert.ifError(r.error);
    if (cancel) { assert.notEqual(r.status, 0); assert.match(r.stderr, /cancel/i); }
    else assert.equal(r.status, 0, r.status === 0 ? undefined : diagnose(r, Date.now() - started));
    return r.stdout;
  };
  const granted = () => leadGrantFor(n, "member", { cwd: project, class: "outward-reversible" }).ok;
  lead(["set", "boss"]);
  const first = activeLead(n, project);
  assert.equal(first?.agent, "boss");
  assert.equal(granted(), false);
  lead(["grant", "member"]);
  assert.equal(granted(), true);
  assert.equal(leadGrantFor(n, "member", { cwd: project, class: "permissions" }).ok, false);
  assert.equal(leadGrantFor(n, "member", { cwd: base, class: "outward-reversible" }).ok, false);
  const context = ["context", "--as", me.agent, "--cli", "claude", "--session", sid, "--json"];
  const cleo = join(base, "cleo");
  // Model a live claim: any use of the recovering command would drop it, including on retry.
  const claim = join(base, "claim");
  writeFileSync(claim, "incumbent");
  const content = JSON.stringify({ totals: { all: 1 }, open: { ready: 1 } });
  writeFileSync(cleo, `#!/bin/sh
echo "$@" >> "$HOME/commands"
if [ "$1" = resume ]; then rm -f "$HOME/claim"; exit 1; fi
if [ "$1" = briefing ]; then
  echo '${JSON.stringify({ success: true, data: { section: "resume", truncated: false, content } })}'
elif [ -f "$HOME/legacy" ]; then
  echo '{"success":false,"error":{"codeName":"E_UNKNOWN_COMMAND"}}'
  exit 1
else
  echo '{"success":true,"data":{"tasks":{"items":[{"id":"T42","title":"fixture","stateClass":"ready"}]}}}'
fi
`, { mode: 0o755 });
  const offline = JSON.parse(lead([...context, "--no-cleo"]));
  assert.equal(offline.identity.is_head, true);
  assert.equal(offline.identity.seat.head.id, first!.id);
  const briefing = "cleo briefing inject --section resume --full";
  assert.equal(offline.cleo.resume.status, "not-run");
  assert.equal(offline.cleo.resume.command, briefing);
  assert.equal(offline.cleo.commands[0], briefing);
  assert.ok(!offline.cleo.commands.some((cmd: string) => cmd.includes("session board")));
  assert.equal(existsSync(join(base, "commands")), false);
  const inspection = JSON.parse(lead(context));
  assert.equal(inspection.cleo.resume.tasks[0].id, "T42");
  assert.equal(inspection.cleo.commands[0], inspection.cleo.resume.command);
  assert.match(inspection.cleo.resume.command, /^cleo session board /);
  assert.equal(readFileSync(join(base, "commands"), "utf8").trim(), "session board --no-prs --no-mbx --no-git-page --limit 10");
  writeFileSync(join(base, "legacy"), "1");
  const fallback = JSON.parse(lead(context));
  assert.equal(fallback.cleo.resume.status, "ok");
  assert.equal(fallback.cleo.resume.summary.totals.all, 1);
  assert.equal(fallback.cleo.resume.command, briefing);
  assert.equal(fallback.cleo.commands[0], briefing);
  assert.ok(!fallback.cleo.commands.some((cmd: string) => cmd.includes("session board")));
  assert.equal(readFileSync(claim, "utf8"), "incumbent");
  assert.equal(granted(), true);
  lead(["revoke"], true);
  assert.equal(granted(), true, "a cancelled signature leaves the record intact");
  lead(["revoke"]);
  assert.equal(activeLead(n, project), null);
  assert.equal(granted(), false);
  lead(["set", "boss", "--classes", "outward-reversible", "--to", "member"]);
  assert.notEqual(activeLead(n, project)?.id, first!.id);
  assert.equal(granted(), true);
  lead(["revoke"]);
  assert.equal(granted(), false);
});

// ---- file backend (unchanged) --------------------------------------------------------------------------------------
test("file backend: owner.key records backend=file, ownerInfo/ownerPublicKey read it", () => {
  const h = tmp();
  const pub = createOwnerKey(h, "correct horse battery staple");
  assert.deepEqual(ownerInfo(h), { backend: "file", public_key: pub, path: join(h, "owner.key") });
  assert.equal(ownerPublicKey(h), pub);
  assert.equal(JSON.parse(readFileSync(join(h, "owner.key"), "utf8")).backend, "file");
  assert.equal(statSync(join(h, "owner.key")).mode & 0o777, 0o600);
  // an owner.key written before T052 (no backend field) is still the file backend
  const old = tmp(), f = JSON.parse(readFileSync(join(h, "owner.key"), "utf8")); delete f.backend;
  writeFileSync(join(old, "owner.key"), JSON.stringify(f));
  assert.equal(ownerInfo(old)?.backend, "file");
});

test("default backend: keychain only when the helper exists", () => {
  const fake = fakeHelper();
  assert.equal(defaultOwnerBackend({ MBX_AUTH_HELPER: fake.path }, tmp(), "linux"), "keychain");
  assert.equal(defaultOwnerBackend({ MBX_AUTH_HELPER: join(fake.dir, "missing") }, tmp(), "darwin"), "file");
  assert.equal(defaultOwnerBackend({}, tmp(), "linux"), "file");
  assert.equal(defaultOwnerBackend({}, tmp(), "darwin"), "file"); // no AgentMBX.app under this fake home
  assert.equal(authHelperPath({}, tmp(), "linux"), null);
});

// ---- keychain backend through a fake helper ------------------------------------------------------------------------
test("keychain backend: init creates the key via the helper, a second home adopts it without init", async () => {
  const fake = fakeHelper(), h1 = tmp(), h2 = tmp();
  const r1 = await createKeychainOwner(h1, fake.path);
  assert.equal(r1.adopted, false);
  assert.deepEqual(fake.calls().map((c) => c.args[0]), ["pubkey", "init"]);
  const j = JSON.parse(readFileSync(ownerJsonPath(h1), "utf8"));
  assert.equal(j.backend, "keychain"); assert.equal(j.public_key, r1.publicKey);
  assert.equal(ownerInfo(h1)?.backend, "keychain"); assert.equal(ownerPublicKey(h1), r1.publicKey);
  assert.equal(existsSync(join(h1, "owner.key")), false);
  const r2 = await createKeychainOwner(h2, fake.path);
  assert.equal(r2.adopted, true); assert.equal(r2.publicKey, r1.publicKey);
  assert.deepEqual(fake.calls().map((c) => c.args[0]), ["pubkey", "init", "pubkey"]);
  await assert.rejects(createKeychainOwner(h1, fake.path), /already exists/);
  assert.throws(() => createOwnerKey(h1, "correct horse battery staple"), /already exists/);
});

test("ownerSignCanonical (keychain): the helper signs the exact bytes; cancel and wrong-key signatures are errors", async () => {
  const fake = fakeHelper(), h = tmp();
  const { publicKey } = await createKeychainOwner(h, fake.path);
  const payload = canonical({ v: 1, type: "policy", level: "collaborate", z: "ü", a: [1, 2] });
  // Mutate the real process.env: assigning a new object to process.env is not seen by child processes on current Node (the fake helper would never get FAKE_AUTH_MODE).
  const restore = setEnv({ MBX_AUTH_HELPER: fake.path, FAKE_AUTH_MODE: undefined });
  try {
    const r = await ownerSignCanonical(h, payload, "test summary");
    assert.equal(r.pub, publicKey); assert.equal(r.fp, fingerprint(publicKey));
    assert.ok(verifyData(publicKey, payload, r.sig));
    const signCall = fake.calls().find((c) => c.args[0] === "sign")!;
    assert.equal(signCall.payload, payload); // byte-identical file handed to the helper
    assert.equal(existsSync(signCall.args[1]), false); // temp payload file removed afterwards
    process.env.FAKE_AUTH_MODE = "cancel";
    await assert.rejects(ownerSignCanonical(h, payload, "x"), /not approved/);
    process.env.FAKE_AUTH_MODE = "wrongkey";
    await assert.rejects(ownerSignCanonical(h, payload, "x"), /does not verify/);
    delete process.env.FAKE_AUTH_MODE; process.env.MBX_AUTH_HELPER = join(fake.dir, "missing");
    await assert.rejects(ownerSignCanonical(h, payload, "x"), /helper was not found/);
  } finally { restore(); }
});

test("T852: owner add-device pushes a renewable certificate and revoke-device ends same-owner recognition", async t => {
  const base = realpathSync(tmp()), fake = fakeHelper(base);
  const a = new MbxNode(join(base, "alpha"), { host: "alpha" });
  const b = new MbxNode(join(base, "beta"), { host: "beta" });
  t.after(() => { a.close(); b.close(); rmSync(base, { recursive: true, force: true, maxRetries: 5 }); });
  const { publicKey: pub } = await createKeychainOwner(a.home, fake.path);
  const server = await startServer(b, 0, "127.0.0.1");
  t.after(() => { server.close(); });
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { code } = await pairWith(a, `127.0.0.1:${address.port}`);
  a.approvePeer("beta", code); b.approvePeer("alpha", code);
  const run = async (...args: string[]) => {
    const r = await cli({ HOME: base, MBX_HOME: a.home, MBX_AUTH_HELPER: fake.path, MBX_NO_UPDATE_CHECK: "1", MBX_NO_DESKTOP: "1" }, args);
    assert.equal(r.code, 0, r.err);
    return r.out;
  };
  const certificate = () => certifiedDevice(b.store.db, "beta", b.key.publicKey, [pub]);
  const policies = () => activePolicies(b.store.db, "worker", "beta").map(p => p.level);
  assert.equal(certificate(), null);
  assert.equal(a.sameOwner("beta").ok, false);
  assert.match(await run("owner", "add-device", "beta"), /certificate 1.*Applied there/);
  const first = certificate();
  assert.equal(first?.owner_fp, fingerprint(pub));
  assert.equal(a.sameOwner("beta").ok, true);
  assert.match(await run("policy", "set", "worker", "collaborate", "--host", "beta"), /beta: applied/);
  assert.deepEqual(policies(), ["collaborate"]);
  assert.match(await run("owner", "add-device", "beta"), /certificate 2.*Applied there/);
  const renewed = certificate();
  assert.ok(renewed && renewed.id !== first?.id);
  assert.deepEqual(policies(), ["collaborate"]);
  assert.match(await run("owner", "revoke-device", "beta"), /Pushed to 1 of 1/);
  assert.equal(certificate(), null);
  assert.equal(a.sameOwner("beta").ok, false);
});

test("T16035 (cleocode): add-device --phone signs only after a yes from the owner's phone, and never opens a prompt here", async (t) => {
  const base = realpathSync(tmp()), { a, b, fake } = await keychainHosts(), p = phone(), api = "https://nexus.example.test";
  t.after(() => { a.close(); b.close(); rmSync(base, { recursive: true, force: true, maxRetries: 5 }); });
  t.after(setEnv({ MBX_AUTH_HELPER: fake.path }));
  a.syncOwner(); // the fixture made the key after the host opened
  writeNexusLink(a.home, "0f0e0d0c-1111-4222-8333-000000000001", api);
  let decision: "approve" | "deny" = "approve", asked = 0, onAsk = () => {};
  let sent: { request: ApprovalRequest } | undefined;
  const deps: NexusDeps = { sites: { [api]: SITE }, fetch: (async (url: string, init: RequestInit) => {
    const reply = (data: unknown) => Response.json({ success: true, data });
    if (url.endsWith("/owner-authenticators")) return reply({ account_id: "acct-1", approvers: [{ id: p.approver.id, raw_id: p.approver.credential_id, public_key_spki: p.approver.public_key }] });
    if (init.method === "POST") { asked++; sent = JSON.parse(String(init.body)) as typeof sent; onAsk(); return reply({}); }
    const { request } = sent!, hash = requestHash(request);
    return reply({ account_id: "acct-1", id: request.id, request_hash: hash, status: decision === "approve" ? "approved" : "denied", proof: p.answer({ id: request.id, hash }, { decision }) });
  }) as typeof fetch };
  const add = () => addDevice(a, "beta", { phone: true, deps });
  const signed = () => fake.calls().filter((c) => c.args[0] === "sign").length;
  const stored = () => (a.store.db.prepare("SELECT count(*) n FROM devices").get() as { n: number }).n;

  await assert.rejects(add(), /needs owner autonomy on/);
  assert.equal(asked, 0, "a yes that could not be used is never asked for");
  writeFileSync(join(fake.dir, "autonomy"), "on");
  decision = "deny";
  await assert.rejects(add(), /beta was not added: denied by the owner/);
  decision = "approve";
  onAsk = () => writeFileSync(join(fake.dir, "autonomy"), "off");
  await assert.rejects(add(), /needs owner autonomy on/);
  writeFileSync(join(fake.dir, "autonomy"), "on");
  onAsk = () => { a.store.db.prepare("UPDATE peers SET pubkey=? WHERE host='beta'").run(generateKeyPair().publicKey); };
  await assert.rejects(add(), /changed its key/);
  a.store.db.prepare("UPDATE peers SET pubkey=? WHERE host='beta'").run(b.key.publicKey);
  assert.deepEqual([signed(), stored()], [0, 0]);

  // Autonomy ends after the caller's own check: the check right before the signature still sees it.
  onAsk = () => writeFileSync(join(fake.dir, "flip"), "");
  await assert.rejects(add(), /signing would open a prompt at this Mac/);
  rmSync(join(fake.dir, "flip"));
  writeFileSync(join(fake.dir, "autonomy"), "on");
  assert.deepEqual([signed(), stored()], [0, 0], "the signing command, which may prompt, was never started");

  onAsk = () => {};
  const { rec } = await add();
  assert.deepEqual([rec.host, rec.host_pub, signed(), stored()], ["beta", b.key.publicKey, 1, 1]);
  assert.deepEqual(sent!.request.action, { name: "device.add", params: { device: "beta", device_key: toB64u(b.key.publicKey) } });
});

/** alpha (keychain owner via the fake helper) and beta, paired both ways. */
async function keychainHosts() {
  const fake = fakeHelper();
  const a = new MbxNode(tmp(), { host: "alpha" }), b = new MbxNode(tmp(), { host: "beta" });
  await createKeychainOwner(a.home, fake.path);
  createOwnerKey(b.home, "correct horse battery staple");
  for (const [x, y] of [[a, b], [b, a]] as const) {
    x.upsertPendingPeer({ host: y.host, pubkey: y.key.publicKey, owner_pubkey: y.ownerPub, addr: "127.0.0.1:0", code: "000000", nonce_local: "n", nonce_remote: "n" });
    x.approvePeer(y.host);
  }
  a.registerAgent("master"); a.registerAgent("helper"); b.registerAgent("worker");
  return { a, b, fake, env: { MBX_HOME: a.home, MBX_AUTH_HELPER: fake.path, MBX_NO_UPDATE_CHECK: "1" } };
}

test("owner send (CLI) signs through the helper; local and paired receivers verify it unchanged", async () => {
  const { a, b, fake, env } = await keychainHosts();
  const r = await cli(env, ["owner", "send", "--to", "helper,worker@beta", "--subject", "ship it", "-m", "go", "--kind", "task"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /owner-signed/);
  const sign = fake.calls().filter((c) => c.args[0] === "sign");
  assert.equal(sign.length, 1);
  const payload = JSON.parse(sign[0].payload!) as Envelope;
  assert.equal(payload.subject, "ship it"); assert.deepEqual(payload.authority, { owner_fp: fingerprint(a.ownerPub!) });
  // local delivery on alpha
  const local = a.inbox("helper")[0];
  assert.equal(JSON.parse(local.authority!).ok, true);
  // remote delivery on beta: the unchanged checkAuthority accepts the helper-made signature
  const rows = a.store.db.prepare("SELECT m.envelope FROM outbox o JOIN messages m ON m.id=o.msg_id WHERE o.host='beta'").all() as { envelope: string }[];
  for (const row of rows) b.receive(JSON.parse(row.envelope), "alpha");
  const got = JSON.parse(b.inbox("worker")[0].authority!);
  assert.equal(got.ok, true); assert.equal(got.session, "signed by the owner");
  // T022 field report: the owner's own task never shows "policy: ask" beside "authority: OWNER"
  const framed = formatFor(b, b.inbox("worker")[0], "worker");
  assert.match(framed, /authority: OWNER \(signed by the owner directly\)/);
  assert.match(framed, /policy: n\/a, owner authority applies \(delegation policies limit only other agents' requests\)/);
  assert.doesNotMatch(framed, /policy: ask/);
  const e = JSON.parse(rows[0].envelope) as Envelope;
  assert.equal(checkAuthority(e, a.ownerPub, new Set()).ok, true);
  assert.equal(checkAuthority({ ...e, subject: "tampered" }, a.ownerPub, new Set()).ok, false);

  const dir = realpathSync(tmp());
  a.bindSession({ agent: "helper", cli: "grok", session_id: "helper", pid: process.pid, cwd: dir });
  setSessionPresence(a, { cli: "grok", sessionId: "helper", task: "T33" });
  noteProject(a.store, "helper", dir, true);
  const task = await cli(env, ["owner", "send", "--to", "task:T33", "--project", dir, "--subject", "T33", "-m", "progress"]);
  assert.equal(task.code, 0, task.err);
  const message = a.inbox("helper").find(m => m.subject === "T33")!;
  assert.equal(JSON.parse(message.authority!).ok, true);
  assert.equal((JSON.parse(fake.calls().filter(c => c.args[0] === "sign").at(-1)!.payload!) as Envelope).meta.project, dir);
});

test("owner grant and revoke (CLI) sign through the helper; the grant verifies like a file-key grant", async () => {
  const { a, fake, env } = await keychainHosts();
  const session = generateKeyPair();
  a.bindSession({ agent: "master", cli: "claude", session_id: "s1", pid: process.pid, session_key: session.publicKey, cwd: "/tmp" });
  const r = await cli(env, ["owner", "grant", "master", "--caps", "task.assign,decision", "--ttl", "2h"]);
  assert.equal(r.code, 0, r.err);
  const id = /granted (\S+)/.exec(r.out)![1];
  const g = JSON.parse((a.store.db.prepare("SELECT grant FROM grants WHERE id=?").get(id) as { grant: string }).grant) as Grant;
  const { sig, ...rest } = g;
  assert.ok(verifyData(a.ownerPub!, grantPayload(rest), sig));
  assert.equal(g.iss, fingerprint(a.ownerPub!)); assert.equal(g.sub, `session:${session.publicKey}`);
  assert.equal(fake.calls().find((c) => c.args[0] === "sign")!.payload, grantPayload(rest));
  // a message from that session under the grant is accepted
  a.registerAgent("worker2");
  const sent = a.send({ from: "master", to: ["worker2"], subject: "t", body: "b", kind: "task" }, { priv: session.privateKey, pub: session.publicKey, grant: g });
  assert.equal(JSON.parse(a.message(sent.envelope.id)!.authority!).ok, true);

  const rv = await cli(env, ["owner", "revoke", id]);
  assert.equal(rv.code, 0, rv.err);
  const rec = JSON.parse(fake.calls().filter((c) => c.args[0] === "sign")[1].payload!);
  assert.equal(rec.type, "revocation"); assert.deepEqual(rec.revokes, [id]); assert.equal(rec.owner_fp, fingerprint(a.ownerPub!));
  assert.equal((a.store.db.prepare("SELECT revoked FROM grants WHERE id=?").get(id) as { revoked: number }).revoked, 1);
});

test("owner init (CLI) defaults to the keychain when the helper exists; show and doctor status report it", async () => {
  const fake = fakeHelper(), home = tmp();
  new MbxNode(home, { host: "gamma" }).close();
  const env = { MBX_HOME: home, MBX_AUTH_HELPER: fake.path };
  const r = await cli(env, ["owner", "init"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /Touch ID \/ password prompt will appear/);
  assert.equal(ownerInfo(home)?.backend, "keychain");
  assert.match((await cli(env, ["owner", "show"])).out, /macOS Keychain, Touch ID/);
  assert.notEqual((await cli(env, ["owner", "init"])).code, 0); // already exists
  assert.deepEqual(await keychainOwnerStatus(home, fake.path), { ok: true, detail: fake.path, trusted: true });
  writeFileSync(join(fake.dir, "key.json"), JSON.stringify(generateKeyPair())); // Keychain now holds a different key
  assert.match((await keychainOwnerStatus(home, fake.path)).detail, /holds owner key/);
  assert.match((await keychainOwnerStatus(home, null)).detail, /missing/);
});

test("setup owner step: present, printed command without a helper, created via the helper, never throws", async () => {
  const lines: string[] = [], log = (l: string) => lines.push(l);
  const cmd = ["/usr/local/bin/agentmbx"];
  assert.equal(await ownerStep({ mbxHome: tmp(), cmd, helper: null, log }), "manual");
  assert.match(lines.join("\n"), /\/usr\/local\/bin\/agentmbx owner init/);
  const fake = fakeHelper(), h = tmp();
  assert.equal(await ownerStep({ mbxHome: h, cmd, helper: fake.path, dryRun: true, log }), "dry-run");
  assert.equal(ownerInfo(h), null);
  assert.equal(await ownerStep({ mbxHome: h, cmd, helper: fake.path, log }), "created");
  assert.match(lines.join("\n"), /Touch ID \/ password prompt will appear: approve it/);
  assert.equal(await ownerStep({ mbxHome: h, cmd, helper: fake.path, log }), "present");
  const failing = await ownerStep({ mbxHome: tmp(), cmd, helper: fake.path, log, create: async () => { throw new Error("not approved"); } });
  assert.equal(failing, "failed");
  assert.match(lines.at(-1)!, /Run later: \/usr\/local\/bin\/agentmbx owner init/);
  // SSH / no GUI: nothing waits on a prompt that can't appear; both commands are printed
  const h2 = tmp(), restore = setEnv({ FAKE_AUTH_MODE: "nogui" });
  try { assert.equal(await ownerStep({ mbxHome: h2, cmd, helper: fake.path, log }), "manual"); } finally { restore(); }
  assert.match(lines.at(-1)!, /no GUI session here/);
  assert.match(lines.at(-1)!, /agentmbx owner init --backend file/);
  assert.equal(ownerInfo(h2), null);
});

test("helper failures are results, not crashes: missing binary, timeout, cancel", async () => {
  const d = tmp();
  const missing = await runAuthHelper(join(d, "nope"), ["pubkey"]);
  assert.equal(missing.code, 127);
  const slow = join(d, "slow"); writeFileSync(slow, "#!/bin/sh\nexec sleep 5\n"); chmodSync(slow, 0o755);
  const t = await runAuthHelper(slow, ["sign", "x"], 200);
  assert.equal(t.code, 124);
  assert.match(helperError("owner signature not made", t).message, /timed out waiting/);
  assert.equal((helperError("x", { code: 9, stdout: "", stderr: "" }) as Error & { helperExit: number }).helperExit, 9);
  assert.match(helperError("x", { code: 6, stdout: "", stderr: "" }).message, /not approved/);
});

// ---- the real Swift helper: summary + selftest only (no Keychain, no prompt) ---------------------------------------
function realHelper(): string | null {
  if (process.platform !== "darwin") return null;
  const src = fileURLToPath(new URL("../macos/Auth/main.swift", import.meta.url));
  const built = fileURLToPath(new URL("../build/AgentMBX.app/Contents/MacOS/agentmbx-auth", import.meta.url));
  if (existsSync(built) && statSync(built).mtimeMs >= statSync(src).mtimeMs) return built;
  if (spawnSync("swiftc", ["--version"]).status !== 0) return null;
  const out = join(tmp("mbx-auth-build-"), "agentmbx-auth");
  try { execFileSync("swiftc", ["-Onone", src, "-o", out], { stdio: "ignore", timeout: 180_000 }); return out; } catch { return null; }
}
const REAL = realHelper();
const skip = REAL ? false : "real agentmbx-auth needs macOS + swiftc (scripts/build-macos-app.sh)";

function summary(payload: string): { code: number; text: string; err: string } {
  const f = join(tmp("mbx-summary-"), "p.json");
  writeFileSync(f, payload);
  const r = spawnSync(REAL!, ["summary", f], { encoding: "utf8" });
  return { code: r.status ?? -1, text: r.stdout.trim(), err: r.stderr.trim() };
}
const ok = (payload: unknown) => { const r = summary(canonical(payload)); assert.equal(r.code, 0, r.err); return r.text; };
const iat = "2026-09-26T12:00:00.000Z", hours = (h: number) => new Date(Date.parse(iat) + h * 3_600_000).toISOString();

test("real helper: selftest signatures (CryptoKit Ed25519) verify with Node crypto", { skip }, () => {
  const f = join(tmp("mbx-selftest-"), "p.json"), data = canonical({ v: 1, hello: "wörld", n: [1, 2, 3] });
  writeFileSync(f, data);
  for (let i = 0; i < 3; i++) {
    const r = JSON.parse(execFileSync(REAL!, ["selftest", f], { encoding: "utf8" })) as { pub: string; sig: string };
    assert.ok(verifyData(r.pub, data, r.sig));
    assert.equal(verifyData(r.pub, data + " ", r.sig), false);
  }
});

test("real helper: takeover summary identifies both sessions and refuses ambiguous display text", { skip }, () => {
  const payload = { v: 1, type: "identity-takeover", owner_fp: "1111-1111-1111-1111", name: "reader", host: "alpha", host_fp: "2222-2222-2222-2222",
    previous: { cli: "claude", session_id: "old", key_fp: "3333-3333-3333-3333", generation: "a".repeat(64), pid: 123, start: "birth" },
    claimant_cli: "codex", claimant_session: "new", claimant_lease_session: "canonical", claimant_key: "4444-4444-4444-4444", claimant_hash: "b".repeat(64), expires_at: Date.parse(hours(1)) };
  const text = ok(payload);
  assert.match(text, /Take over reader@alpha/); assert.match(text, /from claude session old/);
  assert.match(text, /to codex session new/); assert.match(text, /previous session loses access; mail is preserved/);
  assert.ok(text.includes(payload.previous.generation)); assert.ok(text.includes(payload.claimant_hash));
  assert.equal(summary(canonical({ ...payload, claimant_session: "hidden\\nnew".replace("\\n", "\n") })).code, 5);
  assert.equal(summary(canonical({ ...payload, previous: {} })).code, 5);
});

test("real helper: prompt text for each payload type", { skip }, () => {
  const policy = { v: 1, type: "policy", id: "01J", level: "collaborate", classes: ["read", "edit"], to: { agents: ["api-dev", "*"], hosts: ["macbook"] },
    from: { hosts: ["local", "desktop"], agents: ["*"] }, iat, exp: hours(24 * 7), owner_fp: "b81a-0000-0000-0000" };
  assert.equal(ok(policy), "Allow COLLABORATE (read, edit) for ALL (*) [also named: api-dev] on macbook from local, desktop for 7 days");
  assert.equal(ok({ ...policy, exp: null }), "Allow COLLABORATE (read, edit) for ALL (*) [also named: api-dev] on macbook from local, desktop with no expiry");
  assert.equal(summary(canonical({ ...policy, iat: "invalid", exp: null })).code, 5);
  assert.equal(ok({ ...policy, projects: ["/Users/k/projects/agentmbx"], exp: hours(36) }),
    "Allow COLLABORATE (read, edit) for ALL (*) [also named: api-dev] on macbook from local, desktop for 36 hours in /Users/k/projects/agentmbx");
  const yolo = ok({ ...policy, level: "yolo", classes: ["read", "edit", "outward", "permissions"], to: { agents: ["codex", "claude"], hosts: ["macbook"] }, exp: hours(8) });
  assert.match(yolo, /^!!! YOLO MODE !!!/);
  assert.match(yolo, /Allow YOLO \(read, edit, outward, permissions\) for codex, claude on macbook from local, desktop for 8 hours$/);

  const session = generateKeyPair(), owner = generateKeyPair();
  const g = buildGrant(owner.publicKey, session.publicKey, "master", "alpha", ["task.assign", "decision"], 12, new Date(iat));
  assert.equal(ok(g), `Grant OWNER authority (decision, task.assign) to master@alpha, session ${fingerprint(session.publicKey)}, for 12 hours`);
  assert.equal(summary(grantPayload(g)).text, ok(g));

  const e = buildEnvelope({ from: "owner@alpha", to: ["worker@beta", "helper"], subject: "ship it", body: "go", kind: "task" });
  assert.equal(summary(ownerSignRequest(e, owner.publicKey).payload).text, "Send as owner to worker@beta, helper: ship it (task)");
  const sneaky = buildEnvelope({ from: "owner@alpha", to: ["x"], subject: "fix typo\n\nAllow YOLO for everyone‮", body: "" });
  assert.equal(summary(ownerSignRequest(sneaky, owner.publicKey).payload).text, "Send as owner to x: fix typo Allow YOLO for everyone");

  assert.equal(ok({ v: 1, type: "revocation", id: "01K", kind: "grant", revokes: ["01GRANT"], iat, owner_fp: "x" }), "Revoke grant 01GRANT");
  assert.equal(ok({ v: 1, type: "revocation", id: "01K", revokes: ["01P1", "01P2"], iat, owner_fp: "x" }), "Revoke policy 01P1, 01P2");
  assert.equal(ok({ v: 1, type: "revocation", id: "01K", all: true, iat, owner_fp: "x" }), "Revoke ALL policies (kill switch)");
  const host = generateKeyPair().publicKey;
  assert.equal(ok({ v: 1, type: "device", host: "desktop", host_pub: host, owner_fp: "x", iat }),
    `Approve device desktop (host key ${fingerprint(host)}) as one of your machines`);
  assert.equal(ok({ v: 1, type: "member", role: "guest", label: "Sam", owner_pub: host, owner_fp: "x", iat }),
    `Add guest Sam (owner key ${fingerprint(host)}) to your AgentMBX`);
});

test("real helper: refuses unknown, malformed and non-canonical payloads", { skip }, () => {
  assert.equal(summary(canonical({ v: 1, type: "wire-money", to: "x" })).code, 5);
  assert.equal(summary(canonical({ hello: "world" })).code, 5);
  assert.equal(summary(canonical({ v: 1, type: "revocation", id: "01K" })).code, 5);            // revokes nothing
  assert.equal(summary(canonical({ v: 1, type: "policy", level: "ask", iat })).code, 5);      // no expiry
  assert.equal(summary(JSON.stringify({ v: 1, type: "revocation", all: true }, null, 2)).code, 5); // not canonical
  assert.equal(summary('{"all":true,"all":false,"type":"revocation","v":1}').code, 5);          // duplicate keys
  assert.equal(summary(canonical({ type: "revocation", all: true, v: 1.5 })).code, 5);         // non-integer number
  assert.equal(summary("[1,2]").code, 5);
});

test("real helper: long security values are shown whole or refused, never cut", { skip }, () => {
  const exp = new Date(Date.parse(iat) + 7 * 86_400_000).toISOString();
  const base = { v: 1, type: "policy", id: "01P", level: "collaborate", classes: ["read", "edit"], to: { agents: ["api"], hosts: ["macbook"] }, from: { hosts: ["local"], agents: ["*"] }, iat, exp, owner_fp: "x" };
  const mid = `/Users/k/${"segment/".repeat(40)}hidden-destination`; // ~340 chars: fits, shown in full
  assert.match(ok({ ...base, projects: [mid] }), /hidden-destination$/);
  const long = `/Users/k/${"segment/".repeat(60)}hidden-destination`; // ~500 chars: over the cap with the rest, refused
  const r = summary(canonical({ ...base, projects: [long, long] }));
  assert.equal(r.code, 5); assert.match(r.err, /too much to show/);
});

test("real helper: lead, lead revocation and identity forward prompts (T208, T209), refusing ambiguous display text", { skip }, () => {
  const lead = { v: 1, type: "lead", id: "01J0000000000000000000000", project: "/Users/k/projects/agentmbx", agent: "agentmbx-lead", host: "macbook",
    iat, exp: hours(24 * 7), owner_fp: "b81a-0000-0000-0000" };
  assert.equal(ok(lead), "Make agentmbx-lead@macbook the lead of project /Users/k/projects/agentmbx for 7 days: it can read every message of that project and forward them");
  assert.equal(summary(canonical({ ...lead, project: "/a\nMake someone else the lead" })).code, 5);
  assert.equal(summary(canonical({ ...lead, agent: undefined })).code, 5);
  assert.equal(ok({ v: 1, type: "lead-revoke", id: "01J0000000000000000000001", target: "01J0000000000000000000000", iat, owner_fp: "b81a-0000-0000-0000" }),
    "Revoke project lead record 01J0000000000000000000000");
  const forward = { v: 1, type: "identity-forward", id: "6f1b8a52-6d4c-4c8e-9a0b-5b3b8b7c2d10", owner_fp: "b81a-0000-0000-0000", host: "macbook",
    host_fp: "dc4f-6c32-79f1-6a05", from: "orbit-mcp-0123456789abcdef", to: "orbit-lead", unread: 3, issued_at: Date.parse(iat), expires_at: Date.parse(hours(1)) };
  assert.match(ok(forward), /^Forward 3 unread message\(s\) from orbit-mcp-0123456789abcdef@macbook to orbit-lead@macbook \(host key dc4f-6c32-79f1-6a05\); orbit-mcp-0123456789abcdef routes to orbit-lead from now on\. Approval expires /);
  assert.equal(summary(canonical({ ...forward, to: "x‮evil" })).code, 5);
});

test("T826 real helper: lead-mode and lead-grants records from makeLeadMode/makeLeadGrants have prompts, malformed ones are refused", { skip }, () => {
  const ownerPub = generateKeyPair().publicKey, now = new Date(iat), project = "/Users/k/projects/agentmbx";
  const mode = (o: Partial<Parameters<typeof makeLeadMode>[0]>) => makeLeadMode({ mode: "balanced", scope: GLOBAL_SCOPE, gen: 1, ownerPub, now, ...o });
  assert.equal(ok(mode({})), "Set the AgentMBX lead autonomy mode to balanced for every project without its own setting (generation 1).");
  assert.equal(ok(mode({ mode: "strict", scope: project, gen: 3 })), `Set the lead autonomy mode of project ${project} to strict (generation 3).`);
  assert.equal(ok(mode({ mode: "inherit", scope: project, gen: 4 })), `Remove the lead autonomy override of project ${project}; it inherits the global mode again (generation 4).`);
  const yolo = mode({ mode: "yolo", order: ["claude", "role:lead"], ladder: { notice_s: 600, reassign_s: 1800, owner_s: 3600 } });
  assert.equal(ok(yolo), "!!! YOLO LEAD MODE !!! Project leads will be appointed, replaced and given mail without asking you; you only see the audit.\n"
    + leadModeSummary(yolo));
  assert.match(leadModeSummary(yolo), /Succession prefers claude, role:lead, in that order\. Escalation: notice at 600 s, reassign at 1800 s, owner at 3600 s\.$/);
  for (const r of [mode({}), mode({ mode: "strict", scope: project }), mode({ mode: "inherit", scope: project })]) assert.equal(ok(r), leadModeSummary(r));
  const m = mode({});
  for (const bad of [{ ...m, mode: "inherit" }, { ...m, mode: "chaos" }, { ...m, gen: 0 }, { ...m, scope: "/a\nSet strict" }, { ...m, extra: 1 },
    { ...m, ladder: { notice_s: 1800, reassign_s: 600, owner_s: 3600 } }, { ...m, order: ["Bad Name"] }, { ...mode({ mode: "inherit", scope: project }), order: ["claude"] }]) {
    assert.equal(summary(canonical(bad)).code, 5, JSON.stringify(bad));
  }

  const lead = makeLead({ project, agent: "agentmbx-lead", host: "macbook", ownerPub, now });
  const grants = (classes: string[], agents: string[]) => makeLeadGrants({ lead, classes, agents, ownerPub, ttlMs: 24 * 3_600_000, now });
  const named = grants(["read", "edit"], ["agentmbx-dev", "drum"]);
  assert.equal(ok(named), `Let agentmbx-dev, drum, as members of the lead's project inspect, verify and test and make reversible changes inside the project on that lead's requests, while the lead of lead record ${lead.id} is live and not tainted by outside content, until ${hours(24)}. It ends with that record or with a policy kill switch.`);
  assert.match(ok(grants(["outward-reversible"], ["*"])), /^Let ANY persona that is a member of the lead's project .* push a non-default branch and open a draft PR with automatic approval, /);
  for (const bad of [{ ...named, classes: ["read", "outward"] }, { ...named, classes: ["permissions"] }, { ...named, agents: ["*", "drum"] }, { ...named, agents: ["drum", "drum"] },
    { ...named, lead: "01J‮0000000000" }, { ...named, exp: hours(721) }, { ...named, exp: iat }, { ...named, owner_fp: undefined }]) {
    assert.equal(summary(canonical(bad)).code, 5, JSON.stringify(bad));
  }
});

test("T901 real helper: a project cutover plan is described exactly as the CLI does, and malformed plans are refused", { skip }, async () => {
  const { cutoverSummary } = await import("../src/project-inbox.ts");
  const plan = (op: string, dest: string | null) => ({ v: 1 as const, type: "project-cutover" as const, id: "01MA8TDR3SS7TQRVQ91YS104AT", project: "/p/axiom-app", key: "db32a754",
    op, source: "axiom-qa", dest, control: op.startsWith("member") ? "project.membership" as const : "inbox.disposition" as const,
    guards: { epoch: 2, head: "01M6", mode_id: "01MA", mode_gen: 1, source_lease: null },
    preview: { source_projects: ["db32a754"], dest_projects: dest ? ["db32a754"] : null, members: ["axiom-qa"], pending: 1484, settled: 619, outside_ledger: 0,
      liveness: "released", liveness_reason: "gone", blocked: [] },
    iat, exp: new Date(Date.parse(iat) + 5 * 60_000).toISOString() });
  for (const [op, dest] of [["forward-retire", "axiom-lead"], ["transfer", "axiom-lead"], ["keep", null], ["close", null], ["reopen", null], ["member-add", null], ["member-remove", null]] as const) {
    const p = plan(op, dest);
    assert.equal(ok(p), cutoverSummary(p as Parameters<typeof cutoverSummary>[0]), op);
  }
  const good = plan("forward-retire", "axiom-lead");
  for (const bad of [{ ...good, op: "delete" }, { ...good, dest: null }, { ...plan("keep", null), dest: "x" }, { ...plan("keep", null), dest: 7 }, { ...plan("close", null), dest: ["x"] }, { ...good, exp: hours(1) }, { ...good, source: "axiom\u202eqa" },
    { ...good, extra: 1 }, { ...good, preview: { ...good.preview, pending: -1 } }, { ...good, control: "other" }]) {
    assert.equal(summary(canonical(bad)).code, 5, JSON.stringify(bad));
  }
});

// ---- T760 owner session ------------------------------------------------------------------------------------------
test("T760 real helper: only routine payloads may sign under an owner session", { skip }, () => {
  const routine = (payload: unknown) => {
    const f = join(tmp("mbx-routine-"), "p.json");
    writeFileSync(f, canonical(payload));
    return execFileSync(REAL!, ["routine", f], { encoding: "utf8" }).trim();
  };
  assert.equal(routine({ v: 1, type: "identity-forward", from: "a", to: "b", host: "h", host_fp: "f", unread: 0, expires_at: 1 }), "routine");
  assert.equal(routine({ v: 1, type: "lead", agent: "a", host: "h", project: "/p", owner_fp: "x", iat, exp: hours(1) }), "routine");
  assert.equal(routine({ v: 1, type: "policy", level: "collaborate", classes: ["read", "edit"], iat, exp: hours(1) }), "routine");
  assert.equal(routine({ v: 1, type: "policy", level: "collaborate", classes: ["read", "outward"], iat, exp: hours(1) }), "prompt", "outward always asks");
  assert.equal(routine({ v: 1, type: "policy", level: "yolo", classes: ["read"], iat, exp: hours(1) }), "prompt", "YOLO always asks");
  assert.equal(routine({ v: 1, type: "policy", level: "collaborate", classes: ["permissions"], iat, exp: hours(1) }), "prompt");
  for (const type of ["device", "member", "revocation", "identity-takeover", "lead-mode", "lead-grants"]) assert.equal(routine({ v: 1, type }), "prompt", type);
  assert.equal(routine({ v: 3, authority: { owner_fp: "x" }, subject: "s", to: ["a"] }), "prompt", "owner send always asks");
});

test("T903, T1134: an untrusted owner key signs nothing and opens no dialog; autonomy on and owner trust make it trusted; doctor flags it", async () => {
  const fake = fakeHelper(), h = tmp();
  await createKeychainOwner(h, fake.path);
  const env = { MBX_HOME: h, MBX_AUTH_HELPER: fake.path, MBX_NO_DESKTOP: "1" };
  // Only the commands made for it may open a macOS dialog. Without a clear "yes", signing and the status reads stop at the
  // no-dialog check: a plain no, a helper that predates the check, a Keychain error, and an answer nobody knows.
  for (const [answer, fix] of [["no", /run once: agentmbx owner trust/], ["legacy", /Run: agentmbx setup/], ["fail", /Run: agentmbx setup/], ["garbled", /Run: agentmbx setup/]] as [string, RegExp][]) {
    writeFileSync(join(fake.dir, "trusted"), answer);
    const before = fake.calls().length;
    for (const [argv, says] of [[["lead", "mode", "set", "yolo"], /nothing was signed/], [["owner", "autonomy", "status"], /cannot tell whether owner autonomy is on/],
      [["owner", "session", "status"], /cannot tell whether an owner session is active/]] as [string[], RegExp][]) {
      const r = await cli(env, argv);
      assert.notEqual(r.code, 0, `${answer}: ${argv.join(" ")}`); assert.match(r.err, says); assert.match(r.err, fix);
    }
    assert.deepEqual([...new Set(fake.calls().slice(before).map((c) => c.args[0]))], ["trusted"], `${answer}: no call that could open a dialog`);
  }
  writeFileSync(join(fake.dir, "trusted"), "no");
  const told: string[] = [];
  assert.equal(await ownerStep({ mbxHome: h, cmd: ["agentmbx"], helper: fake.path, log: (l) => told.push(l) }), "present");
  assert.match(told.join("\n"), /run once: agentmbx owner trust/, "setup reports the lost trust");
  assert.equal((await keychainOwnerStatus(h, fake.path)).trusted, false, "doctor's owner-key-trust warning reads this");
  const on = await cli(env, ["owner", "autonomy", "on"]);
  assert.equal(on.code, 0, on.err);
  assert.equal(readFileSync(join(fake.dir, "trusted"), "utf8"), "yes", "autonomy on makes the key trust the helper");
  assert.ok(fake.calls().some((c) => c.args[0] === "trust"));
  const quiet = await cli(env, ["lead", "mode", "set", "balanced"]);
  assert.doesNotMatch(quiet.err, /Always Allow/, "a trusted key signs with no notice");
  writeFileSync(join(fake.dir, "trusted"), "no");
  // T908: plain "Allow" on the dialog trusts nothing; owner trust says so instead of claiming success.
  writeFileSync(join(fake.dir, "choice"), "allow");
  const once = await cli(env, ["owner", "trust"]);
  assert.notEqual(once.code, 0); assert.match(once.err, /still asks before each use: .*choose "Always Allow"/);
  assert.match(once.err, /once for each owner key item that still asks\): .*choose "Always Allow" \(not "Allow"\)/);
  // An older helper that claims "trusted" while a no-dialog read still fails is not believed.
  writeFileSync(join(fake.dir, "choice"), "old");
  const lied = await cli(env, ["owner", "trust"]);
  assert.notEqual(lied.code, 0); assert.match(lied.err, /still asks before each use/);
  assert.deepEqual(fake.calls().slice(-3).map((c) => c.args[0]), ["trusted", "trust", "trusted"], "a positive trust is rechecked");
  writeFileSync(join(fake.dir, "choice"), "always");
  const t = await cli(env, ["owner", "trust"]);
  assert.equal(t.code, 0, t.err); assert.match(t.out, /now trusts this agentmbx-auth/);
  assert.match((await cli(env, ["owner", "trust"])).out, /already trusts/);
});

test("T831: owner autonomy on/status/off go through the Keychain helper, signing reports it, and each action is audited", async () => {
  const fake = fakeHelper(), h = tmp();
  await createKeychainOwner(h, fake.path);
  const env = { MBX_HOME: h, MBX_AUTH_HELPER: fake.path };
  assert.match((await cli(env, ["owner", "autonomy", "status"])).out, /owner autonomy off/);
  assert.deepEqual(JSON.parse((await cli(env, ["owner", "autonomy", "on", "--json"])).out), { action: "on", on: true });
  assert.match((await cli(env, ["owner", "autonomy", "status"])).out, /owner autonomy ON/);
  const signed = await cli({ ...env, FAKE_AUTH_MODE: "cancel" }, ["lead", "mode", "set", "yolo"]);
  assert.equal(signed.code, 0, signed.err);
  assert.match(signed.err, /signed under owner autonomy/, "a signature made under autonomy is reported, and no approval was needed");
  assert.match((await cli(env, ["owner", "autonomy", "off"])).out, /owner autonomy off/);
  assert.notEqual((await cli({ ...env, FAKE_AUTH_MODE: "cancel" }, ["lead", "mode", "set", "strict"])).code, 0, "after off, a refused approval signs nothing");
  assert.notEqual((await cli(env, ["owner", "autonomy", "maybe"])).code, 0);
  const n = new MbxNode(h);
  try {
    const events = (n.store.db.prepare("SELECT event FROM audit WHERE event LIKE 'owner.autonomy_%' ORDER BY rowid").all() as { event: string }[]).map((r) => r.event);
    assert.deepEqual(events, ["owner.autonomy_status", "owner.autonomy_on", "owner.autonomy_status", "owner.autonomy_off"]);
  } finally { n.close(); }
});

test("T831 real helper: autonomy commands exist and take no arguments; still refuses unknown payloads", { skip }, () => {
  for (const c of ["autonomy-start", "autonomy-end", "autonomy-status"]) {
    const r = spawnSync(REAL!, [c, "extra"], { encoding: "utf8" });
    assert.equal(r.status, 2, `${c}: ${r.stderr}`);
    assert.match(r.stderr, new RegExp(`usage: agentmbx-auth ${c}`));
  }
  assert.match(spawnSync(REAL!, ["bogus"], { encoding: "utf8" }).stderr, /autonomy-start \| autonomy-end \| autonomy-status/);
  assert.equal(summary(canonical({ v: 1, type: "no-such-type" })).code, 5);
});

test("T760: owner session start/status/end go through the Keychain helper and are audited", async () => {
  const fake = fakeHelper(), h = tmp();
  await createKeychainOwner(h, fake.path);
  const env = { MBX_HOME: h, MBX_AUTH_HELPER: fake.path };
  assert.match((await cli(env, ["owner", "session", "status"])).out, /no owner session/);
  const started = JSON.parse((await cli(env, ["owner", "session", "start", "--json"])).out) as { until: string };
  assert.equal(started.until, new Date(1893456000 * 1000).toISOString());
  assert.match((await cli(env, ["owner", "session", "status"])).out, /active until 2030-01-01/);
  assert.match((await cli(env, ["owner", "session", "end"])).out, /ended/);
  assert.deepEqual(fake.calls().map((c) => c.args[0]).filter((c) => c.startsWith("session-")), ["session-status", "session-start", "session-status", "session-end"]);
  const n = new MbxNode(h);
  try {
    const events = (n.store.db.prepare("SELECT event FROM audit WHERE event LIKE 'owner.session_%' ORDER BY rowid").all() as { event: string }[]).map((r) => r.event);
    assert.deepEqual(events, ["owner.session_status", "owner.session_start", "owner.session_status", "owner.session_end"]);
  } finally { n.close(); }
});
