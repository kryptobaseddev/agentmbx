import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { codexHooks } from "../src/codex-hook-trust.ts";
import { hookCommand } from "../src/setup.ts";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const nativeHash = (s: string) => `sha256:${sha(s)}`;
const events = [
  ["sessionStart", "session_start", "session-start"], ["userPromptSubmit", "user_prompt_submit", "prompt"],
  ["permissionRequest", "permission_request", "permission"], ["stop", "stop", "stop"],
];

function fixture(t: TestContext) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "mbx-hook-trust-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const path = join(home, "hooks.json");
  const config = join(home, "config.toml");
  const manifest = join(home, "review.json");
  const dataPath = join(home, "fixture.json");
  const dir = join(home, "agentmbx-hook-enrollment");
  const pending = join(dir, "pending.json");
  const writes = join(home, "writes.jsonl");
  const bin = join(home, "codex");
  const command = ["/opt/agentmbx"];
  const hooks = events.map(([eventName, key, subcommand], displayOrder) => ({
    key: `${path}:${key}:0:0`, eventName, handlerType: "command", command: `${command[0]} hook ${subcommand} --cli codex`,
    async: false, matcher: null, timeoutSec: 10, statusMessage: null, additionalContextLimit: null,
    sourcePath: path, source: "user", pluginId: null, environmentId: null, displayOrder,
    enabled: true, isManaged: false, currentHash: nativeHash(key),
  }));
  const foreign = { ...hooks[3], key: `${path}:stop:1:0`, command: "FOREIGN_SECRET", currentHash: nativeHash("foreign") };
  const baseline = { mcp_servers: { other: { token: "CONFIG_SECRET" } },
    hooks: { state: { [foreign.key]: { enabled: true, trusted_hash: nativeHash("previous foreign") } } } };
  const data = { config: baseline, hooks: [...hooks, foreign], mode: "normal", starts: 0, codexVersion: "0.172.0" };
  writeFileSync(config, "");
  writeFileSync(path, "{}");
  writeFileSync(bin, `#!${process.execPath}
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { createHash } = require("node:crypto");
const { createInterface } = require("node:readline");
const path = require("node:path");
const home = process.env.CODEX_HOME;
const file = path.join(home, "fixture.json");
const d = JSON.parse(fs.readFileSync(file));
const save = () => fs.writeFileSync(file, JSON.stringify(d));
const hash = x => "sha256:" + createHash("sha256").update(JSON.stringify(x)).digest("hex");
const send = (id, result) => console.log(JSON.stringify({id, result}));
const configPath = path.join(home, "config.toml");
let initialized = false;
assert.deepEqual(process.argv.slice(2), ["app-server", "--listen", "stdio://"]);
d.starts++;
save();
const lines = createInterface({input:process.stdin});
lines.on("close", () => { if (d.mode === "bad-close" && wrote) process.exitCode = 13; });
let wrote = false;
lines.on("line", line => {
  const {method, id, params} = JSON.parse(line);
  if (method === "initialize") {
    assert.equal(params.capabilities.experimentalApi, true);
    if (d.mode === "hang") return;
    if (d.mode === "exit") process.exit(12);
    if (d.mode === "malformed") return console.log("{ bad JSON SECRET");
    return send(id, {codexHome:home, userAgent:"agentmbx/" + (d.mode === "version" ? "9.0.0" : d.codexVersion) + " (fixture)"});
  }
  if (method === "initialized") { initialized = true; return; }
  assert.equal(initialized, true);
  if (method === "config/read") {
    assert.deepEqual(params, {cwd:home, includeLayers:true});
    return send(id, {config:d.config, origins:{}, layers:[
      {name:{type:"user",file:configPath}, version:hash(d.config), config:d.config},
      {name:{type:"system",file:"/etc/codex/config.toml"}, version:hash({}), config:{}}
    ]});
  }
  if (method === "hooks/list") {
    assert.deepEqual(params, {cwds:[home]});
    const hooks = d.hooks.map(h => {
      const trusted = d.config.hooks.state[h.key]?.trusted_hash;
      return {...h,trustStatus:trusted === h.currentHash ? "trusted" : trusted ? "modified" : "untrusted"};
    });
    return send(id, {data:[{cwd:home,hooks,warnings:[],errors:[]}]});
  }
  assert.equal(method, "config/batchWrite");
  assert.equal(params.expectedVersion, hash(d.config));
  assert.equal(params.filePath, null);
  assert.equal(params.reloadUserConfig, true);
  assert.equal(params.edits.length, 1);
  const [edit] = params.edits;
  assert.equal(edit.keyPath, "hooks.state");
  assert.equal(edit.mergeStrategy, "upsert");
  assert.deepEqual(edit.value,Object.fromEntries(d.hooks.slice(0,4).map(h => [h.key,{trusted_hash:h.currentHash}])));
  const receiptPath = path.join(home, "agentmbx-hook-enrollment", "pending.json");
  assert.equal(JSON.parse(fs.readFileSync(receiptPath)).state, "prepared");
  assert.equal(fs.statSync(receiptPath).mode & 511, 384);
  fs.appendFileSync(path.join(home, "writes.jsonl"), JSON.stringify(params) + "\\n");
  if (d.mode === "conflict")
    return console.log(JSON.stringify({id,error:{code:-32600,message:"SECRET",data:{config_write_error_code:"configVersionConflict"}}}));
  if (d.mode === "abort-before-write") process.exit(4);
  Object.assign(d.config.hooks.state, edit.value);
  const version = hash(d.config);
  if (d.mode === "drift") d.config.concurrent = true;
  save();
  wrote = true;
  if (d.mode === "abort-after-write") process.exit(5);
  if (d.mode === "timeout-after-write") return;
  if (d.mode === "malformed-ack") return send(id, {status:"unexpected"});
  send(id, {status:"ok",filePath:configPath,version});
});
`, { mode: 0o700 });
  const save = (next: typeof data) => writeFileSync(dataPath, JSON.stringify(next));
  const read = (): typeof data => JSON.parse(readFileSync(dataPath, "utf8"));
  save(data);
  const options = { bin, home, cwd: home, command, timeoutMs: 800 };
  const inspect = () => codexHooks({ inspect: true }, options);
  const review = async () => {
    const result = await inspect();
    const content = JSON.stringify(result, null, 2);
    writeFileSync(manifest, content);
    return { result, content, args: { manifest, sha256: sha(content) } };
  };
  const enroll = (args: { manifest: string; sha256: string }) => codexHooks(args, options);
  const setMode = (mode: string) => save({ ...read(), mode });
  const attempts = () => existsSync(writes) ? readFileSync(writes, "utf8").trim().split("\n").length : 0;
  return { home, manifest, baseline, dir, pending, inspect, review, enroll, read, save, setMode, attempts };
}

test("inventory redacts unrelated material and enrollment verifies four hashes in a fresh process", async t => {
  const f = fixture(t);
  const { result, content, args } = await f.review();
  assert.ok("hooks" in result);
  assert.equal(result.hooks.length, 4);
  assert.ok(result.hooks.every(h => h.trustStatus === "untrusted"));
  assert.equal(result.otherHooksNeedingReview, 1);
  assert.doesNotMatch(content, /FOREIGN_SECRET|CONFIG_SECRET/);
  assert.ok(!existsSync(f.dir));
  await assert.rejects(f.enroll({ ...args, sha256: "0".repeat(64) }), /SHA-256/);
  const applied = await f.enroll(args);
  assert.ok("status" in applied && applied.status === "verified" && applied.operation === "enrolled");
  assert.equal(applied.manualReviewRequired, true);
  assert.equal(applied.configChanged, false);
  assert.equal(applied.otherHooksChanged, false);
  assert.equal(f.read().starts, 3);
  assert.equal(f.attempts(), 1);
  assert.equal(f.read().config.mcp_servers.other.token, "CONFIG_SECRET");
  assert.ok(!existsSync(f.pending));
  const [archive] = readdirSync(f.dir);
  const path = join(f.dir, archive);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.doesNotMatch(readFileSync(path, "utf8"), /FOREIGN_SECRET|CONFIG_SECRET/);

  const changed = f.read();
  changed.config.mcp_servers.other.token = "BENIGN_NEW_VALUE";
  f.save(changed);
  const noOp = await f.enroll(args);
  assert.ok("status" in noOp && noOp.status === "verified" && noOp.operation === "no-op");
  assert.equal(f.attempts(), 1);
  assert.deepEqual(readdirSync(f.dir), [archive]);
});

// T821: currentHash values Codex 0.178.0 (rust-v0.178.0) reported over app-server hooks/list for the four hooks setup writes
// with command /opt/agentmbx; keys are `<hooks.json>:<snake_event>:<group>:<handler>`, exactly as in 0.172.0.
const CODEX_178_HASHES: Record<string, string> = {
  session_start: "sha256:b896826bc84f9a691c1d84ab8e8e74e5da118ddc9e4344606ca621aad57abc19",
  user_prompt_submit: "sha256:759989ae1e284ee03cb3149d7413baff4aebfc5fe4aed55e59442ac6d4d73d18",
  permission_request: "sha256:a00b5cb7ebbae3da65ba7d1ac09a30b8b8403eda3e754756f1dd32b3eae70152",
  stop: "sha256:e9edff56ae0766cd765c3296901c57e80009cd35d357cb5801fb141fccab54e5",
};

test("T821: Codex 0.178.0 enrolls its real hashes under the same key format, and a 0.172.0 review cannot cross versions", async t => {
  const f = fixture(t);
  const old = await f.review();
  const data = f.read();
  data.codexVersion = "0.178.0";
  for (const hook of data.hooks.slice(0, 4)) hook.currentHash = CODEX_178_HASHES[hook.key.split(":").at(-3)!];
  f.save(data);
  await assert.rejects(f.enroll(old.args), /identity or exact hook definitions changed/);
  const { result, args } = await f.review();
  assert.ok("codexVersion" in result && result.codexVersion === "0.178.0");
  for (const hook of result.hooks) {
    const [, event, group, handler] = /^(.*\/hooks\.json):([a-z_]+):(\d+):(\d+)$/.exec(hook.key)!.slice(1);
    assert.equal(hook.key, `${hook.sourcePath}:${event}:${group}:${handler}`);
    assert.equal(hook.currentHash, CODEX_178_HASHES[event]);
  }
  const applied = await f.enroll(args);
  assert.ok("status" in applied && applied.status === "verified" && applied.operation === "enrolled");
  const state = f.read().config.hooks.state as Record<string, { trusted_hash?: string }>;
  assert.deepEqual(Object.values(CODEX_178_HASHES).sort(),
    result.hooks.map(h => state[h.key].trusted_hash).sort());
});

test("modified, substituted, and out-of-scope AgentMBX definitions cannot be enrolled", async t => {
  const f = fixture(t);
  const { args } = await f.review();
  const original = f.read();
  for (const patch of [{ timeoutSec: 11 }, { command: "foreign" }, { source: "project" }]) {
    const changed = structuredClone(original);
    Object.assign(changed.hooks[0], patch);
    f.save(changed);
    await assert.rejects(f.enroll(args), /unchanged AgentMBX SessionStart definition/);
  }
  assert.equal(f.attempts(), 0);
});

test("foreign composite hashes are opaque and legacy state migration blocks a write", async t => {
  const f = fixture(t);
  const current = f.read();
  const foreign = current.hooks[4];
  foreign.currentHash += "/content";
  current.config.hooks.state[foreign.key].trusted_hash += "/old-content";
  f.save(current);
  const { args } = await f.review();
  await assert.rejects(f.enroll(args), /migrate existing hook state/);
  assert.equal(f.attempts(), 0);
});

test("a stale review fails locally and a native CAS refusal is retained without retry", async t => {
  const f = fixture(t);
  const { args, content } = await f.review();
  const expired = JSON.stringify({ ...JSON.parse(content), inspectedAt: new Date(0).toISOString() });
  writeFileSync(args.manifest, expired);
  await assert.rejects(f.enroll({ ...args, sha256: sha(expired) }), /stale/);
  writeFileSync(args.manifest, content);
  const changed = f.read();
  changed.config.mcp_servers.other.token = "DIFFERENT";
  f.save(changed);
  await assert.rejects(f.enroll(args), /stale/);
  assert.equal(f.attempts(), 0);
  const fresh = await f.review();
  f.setMode("conflict");
  const result = await f.enroll(fresh.args);
  assert.ok("status" in result && result.status === "refused");
  assert.match(result.detail ?? "", /configVersionConflict/);
  assert.doesNotMatch(result.detail ?? "", /SECRET/);
  assert.equal(f.attempts(), 1);
  assert.ok(!existsSync(f.pending));
});

test("unsupported and malformed servers, timeouts, and EOF fail closed", async t => {
  const f = fixture(t);
  for (const [mode, reason] of [
    ["version", /Unsupported Codex version/], ["malformed", /Invalid JSON/],
    ["hang", /timed out/], ["exit", /EOF/],
  ] as const) {
    f.setMode(mode);
    await assert.rejects(f.inspect(), reason);
  }
  assert.equal(f.attempts(), 0);
});

test("post-send failures reconcile read-only and retain the pending receipt", async t => {
  for (const mode of ["abort-before-write", "abort-after-write", "timeout-after-write", "malformed-ack", "bad-close"]) {
    await t.test(mode, async t => {
      const f = fixture(t);
      const { args } = await f.review();
      f.setMode(mode);
      const first = await f.enroll(args);
      assert.ok("status" in first && first.status === "outcome-unknown");
      const saved = readFileSync(f.pending, "utf8");
      assert.equal(JSON.parse(saved).state, "outcome-unknown");
      const second = await f.enroll(args);
      assert.ok("operation" in second && second.operation === "read-only-reconciliation");
      assert.equal(second.status, mode === "abort-before-write" ? "outcome-unknown" : "verified");
      assert.equal(readFileSync(f.pending, "utf8"), saved);
      assert.equal(f.attempts(), 1);
    });
  }
});

test("fresh verification reports concurrent config drift separately from selected trust", async t => {
  const f = fixture(t);
  const { args } = await f.review();
  f.setMode("drift");
  const result = await f.enroll(args);
  assert.ok("operation" in result && result.operation === "enrolled");
  assert.equal(result.configChanged, true);
  assert.equal(result.otherHooksChanged, false);
  assert.equal(result.agentmbxHooksTrusted, true);
});

// T864: the CLI must be safe for an orchestrator that keys only on the exit status.
// The only codex on PATH is the fixture RPC server. Neither command sees the user's home.
test("built codex-hooks CLI exits cleanly only after verification without concurrent drift", async t => {
  const entry = realpathSync(resolve("bin/agentmbx.js"));
  for (const [mode, status, exit] of [
    ["normal", "verified", 0], ["conflict", "refused", 1],
    ["abort-after-write", "outcome-unknown", 1], ["drift", "verified", 1],
  ] as const) {
    await t.test(mode, t => {
      const f = fixture(t);
      const data = f.read();
      for (const [i, [, , subcommand]] of events.entries())
        data.hooks[i].command = hookCommand([process.execPath, entry], subcommand, "codex");
      f.save(data);
      const run = (...args: string[]) => spawnSync(process.execPath, [entry, "codex-hooks", ...args], {
        cwd: f.home, encoding: "utf8", timeout: 20_000,
        env: { HOME: f.home, PATH: f.home, CODEX_HOME: f.home, MBX_HOME: join(f.home, "mail"), MBX_NO_UPDATE_CHECK: "1" },
      });
      const review = run("inspect");
      assert.equal(review.status, 0, review.stderr);
      assert.equal(JSON.parse(review.stdout).hooks.length, 4);
      assert.doesNotMatch(review.stdout, /FOREIGN_SECRET|CONFIG_SECRET/);
      assert.equal(f.attempts(), 0);
      writeFileSync(f.manifest, review.stdout);
      f.setMode(mode);
      const result = run("enroll", "--manifest", f.manifest, "--sha256", sha(review.stdout));
      assert.equal(result.status, exit, result.stderr);
      const receipt = JSON.parse(result.stdout);
      assert.equal(receipt.status, status);
      if (status === "verified") assert.equal(receipt.concurrentDrift, mode === "drift");
      assert.equal(f.attempts(), 1);
    });
  }
});
