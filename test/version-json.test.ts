// T804: `agentmbx version --json` is the agentmbx.version/v1 adoption probe cleo reads (ADR-100 2.2): this install, the
// daemon (observed, never started), per-harness setup state, and every other agentmbx install on the host.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync, chmodSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";
import { CLIS } from "../src/setup.ts";
import { ENVELOPE_VERSION } from "../src/envelope.ts";
import { SCHEMA_VERSION } from "../src/store.ts";
import { MbxNode } from "../src/node.ts";
import { otherInstalls, VERSION_SCHEMA } from "../src/doctor.ts";
import { version } from "../src/version.ts";

const CLI = resolve("bin/agentmbx.js");

/** A second npm-style install (package.json + bin/agentmbx.js) and a PATH dir whose `agentmbx` links to it. */
function secondInstall(root: string, v: string): { bin: string; dir: string } {
  const pkg = join(root, "lib/node_modules/agentmbx");
  mkdirSync(join(pkg, "bin"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "agentmbx", version: v }));
  writeFileSync(join(pkg, "bin/agentmbx.js"), "#!/usr/bin/env node\n");
  chmodSync(join(pkg, "bin/agentmbx.js"), 0o755);
  const dir = join(root, "bin");
  mkdirSync(dir, { recursive: true });
  symlinkSync(join(pkg, "bin/agentmbx.js"), join(dir, "agentmbx"));
  return { bin: join(dir, "agentmbx"), dir };
}

test("version --json reports this install, the daemon, harness setup state and a second install", (t) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-version-json-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home"), mbx = join(root, "mbx");
  mkdirSync(home);
  const other = secondInstall(join(root, "other"), "0.0.1");
  // This install reached through PATH too: it must not be listed as another one.
  const selfDir = join(root, "self-bin");
  mkdirSync(selfDir);
  symlinkSync(CLI, join(selfDir, "agentmbx"));
  // The second install reached twice is listed once.
  const twice = join(root, "twice");
  mkdirSync(twice);
  symlinkSync(other.bin, join(twice, "agentmbx"));
  const r = spawnSync(process.execPath, [CLI, "version", "--json"], { encoding: "utf8", timeout: 60_000,
    env: { ...process.env, AGENTMBX_DEV: "1", HOME: home, MBX_HOME: mbx, PATH: [selfDir, other.dir, twice].join(delimiter) } });
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.deepEqual(Object.keys(doc), ["schema", "version", "protocol", "install_kind", "bin", "node", "platform", "daemon", "store", "harnesses", "other_installs"]);
  assert.equal(doc.protocol, String(ENVELOPE_VERSION));
  assert.deepEqual(doc.store, { path: join(mbx, "mbx.db"), schema_version: null }, "no store yet: null, and none is created");
  assert.equal(doc.schema, VERSION_SCHEMA);
  assert.equal(doc.version, version());
  assert.equal(doc.install_kind, "dev");
  assert.equal(doc.bin, realpathSync(CLI));
  assert.equal(doc.node, process.versions.node);
  assert.equal(doc.platform, `${process.platform}-${process.arch}`);
  assert.deepEqual(doc.daemon, { running: false, reachable: false, version: null, pid: null }, "an uninitialized home has no daemon, and none is started");
  assert.deepEqual(Object.keys(doc.harnesses).sort(), [...CLIS].sort());
  for (const [cli, h] of Object.entries(doc.harnesses as Record<string, Record<string, unknown>>)) {
    assert.deepEqual(Object.keys(h), ["detected", "mcp_registered", "hooks_installed", "current"], cli);
    for (const v of Object.values(h)) assert.equal(typeof v, "boolean", cli);
    assert.equal(h.mcp_registered, false, `${cli}: an empty home has nothing wired`);
    assert.equal(h.current, false, cli);
  }
  const mine = doc.other_installs.filter((i: { path: string }) => i.path.startsWith(root));
  assert.deepEqual(mine, [{ path: other.bin, version: "0.0.1" }], "the second install, once, with its path and version; never this one");
});

test("version --json reads the store's schema version read-only; a daemon that does not answer is not running", (t) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-version-json-store-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const mbx = join(root, "mbx");
  new MbxNode(mbx, { host: "alpha", port: 1 }).close(); // port 1: nothing answers there
  const r = spawnSync(process.execPath, [CLI, "version", "--json"], { encoding: "utf8", timeout: 60_000,
    env: { ...process.env, AGENTMBX_DEV: "1", HOME: root, MBX_HOME: mbx } });
  assert.equal(r.status, 0, r.stderr);
  const doc = JSON.parse(r.stdout);
  assert.deepEqual(doc.store, { path: join(mbx, "mbx.db"), schema_version: SCHEMA_VERSION });
  assert.deepEqual(doc.daemon, { running: false, reachable: false, version: null, pid: null }, "running only when the daemon answered");
});

test("otherInstalls: none when only this install is reachable", (t) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-version-json-self-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  symlinkSync(CLI, join(root, "agentmbx"));
  assert.deepEqual(otherInstalls({ pathEnv: root, home: root, self: CLI }).filter((i) => i.path.startsWith(root)), []);
});

test("version text output is unchanged, and --json refuses --check", () => {
  const env = { ...process.env, AGENTMBX_DEV: "1" };
  const text = spawnSync(process.execPath, [CLI, "version"], { encoding: "utf8", env });
  assert.equal(text.stdout, `agentmbx ${version()} (dev, node ${process.versions.node}, ${process.platform}-${process.arch})\n`);
  const both = spawnSync(process.execPath, [CLI, "version", "--json", "--check"], { encoding: "utf8", env });
  assert.notEqual(both.status, 0);
  assert.equal(both.stdout, "");
});
