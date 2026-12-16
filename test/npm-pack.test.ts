// T813: the npm tarball carries its third-party code in dist/vendor, so `npm i agentmbx` installs agentmbx alone (a
// consumer's zod, MCP SDK and so on are never split by ours). Packs this checkout, installs the tarball into an empty
// directory with no registry, and runs it there: version, doctor, an MCP start, the three ESM exports and their types.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const npm = process.platform === "win32" ? "npm.cmd" : "npm";

test("the packed tarball has no dependencies, installs alone and runs from a clean install", { timeout: 180_000 }, async t => {
  const root = mkdtempSync(join(tmpdir(), "mbx-npm-pack-"));
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  const home = join(root, "home"), app = join(root, "app"), cache = join(root, "npm-cache");
  for (const d of [home, app, join(home, ".config"), join(home, ".local/share"), join(home, ".local/state"), join(home, ".cache")]) mkdirSync(d, { recursive: true });
  // An isolated user: HOME, XDG dirs, npm cache and mailbox all live under root, never the real ones.
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: home, XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"),
    XDG_STATE_HOME: join(home, ".local/state"), XDG_CACHE_HOME: join(home, ".cache"), MBX_HOME: join(root, "mbx"), npm_config_cache: cache,
    MBX_NO_DESKTOP: "1", MBX_NO_UPDATE_CHECK: "1" };
  for (const k of ["AGENTMBX_DEV", "MBX_AGENT", "MBX_CLI", "MBX_MCP_REEXEC", "npm_config_prefix"]) delete env[k];
  const sh = (cmd: string, args: string[], cwd: string) => spawnSync(cmd, args, { cwd, env, encoding: "utf8", timeout: 120_000 });

  // AC1: the packed manifest declares no runtime dependencies, and installing the tarball installs agentmbx only.
  const packed = sh(npm, ["pack", "--ignore-scripts", "--json", "--pack-destination", root], resolve("."));
  assert.equal(packed.status, 0, packed.stderr);
  const [info] = JSON.parse(packed.stdout) as [{ filename: string; files: { path: string }[] }];
  const tgz = join(root, info.filename);
  assert.ok(info.files.some(f => f.path.startsWith("dist/vendor/")), "the tarball ships the bundled third-party code");
  writeFileSync(join(app, "package.json"), JSON.stringify({ name: "consumer", version: "1.0.0", private: true, type: "module" }));
  const installed = sh(npm, ["install", "--ignore-scripts", "--offline", "--no-audit", "--no-fund", tgz], app);
  assert.equal(installed.status, 0, installed.stderr);
  const pkgDir = join(app, "node_modules/agentmbx");
  const manifest = JSON.parse(readFileSync(join(pkgDir, "package.json"), "utf8")) as Record<string, unknown>;
  for (const field of ["dependencies", "optionalDependencies", "peerDependencies", "bundleDependencies", "bundledDependencies"])
    assert.equal(Object.keys((manifest[field] as object | undefined) ?? {}).length, 0, `packed package.json has no ${field}`);
  const tree = readdirSync(join(app, "node_modules")).filter(n => !n.startsWith("."));
  assert.deepEqual(tree, ["agentmbx"], "npm i of the tarball installs only agentmbx");
  assert.ok(!existsSync(join(pkgDir, "node_modules")), "no nested dependencies either");

  // AC2: the installed bin runs.
  const bin = join(app, "node_modules/.bin/agentmbx");
  const v = sh(bin, ["version", "--json"], app);
  assert.equal(v.status, 0, v.stderr);
  const ver = JSON.parse(v.stdout) as { version: string; install_kind: string };
  assert.equal(ver.version, manifest.version); assert.equal(ver.install_kind, "npm");
  const doctor = sh(bin, ["doctor", "--json"], app);
  assert.ok([0, 1, 2].includes(doctor.status ?? -1), `doctor exit ${doctor.status}: ${doctor.stderr}`);
  assert.equal(typeof JSON.parse(doctor.stdout), "object", "doctor --json prints one JSON document");
  const client = new Client({ name: "npm-pack-test", version: "1" });
  t.after(() => client.close().catch(() => {}));
  await client.connect(new StdioClientTransport({ command: bin, args: ["mcp"], cwd: app,
    env: { ...env, MBX_AGENT: "packer", MBX_CLI: "claude" } as Record<string, string> }));
  const tools = (await client.listTools()).tools.map(x => x.name);
  assert.ok(tools.includes("mbx_send") && tools.includes("mbx_whoami"), `MCP tools/list from the clean install: ${tools.join(",")}`);
  await client.close();

  // AC3: the three exports import as plain ESM from the clean install ...
  const probe = sh(process.execPath, ["--input-type=module", "-e", `
    const a = await import("agentmbx"), c = await import("agentmbx/core"), r = await import("agentmbx/relay");
    console.log(JSON.stringify({ a: typeof a.sendMessage, c: typeof c.openMailbox, r: Object.keys(r).length }));`], app);
  assert.equal(probe.status, 0, probe.stderr);
  const got = JSON.parse(probe.stdout) as { a: string; c: string; r: number };
  assert.equal(got.a, "function"); assert.equal(got.c, "function"); assert.ok(got.r > 0, "agentmbx/relay has exports");

  // ... and every .d.ts reachable from their types imports only node: builtins and the package's own files.
  const exportsMap = manifest.exports as Record<string, { types?: string } | string>;
  const roots = [".", "./core", "./relay"].map(k => join(pkgDir, (exportsMap[k] as { types: string }).types));
  const seen = new Set<string>(), bundled: string[] = [];
  const walk = (file: string) => {
    if (seen.has(file)) return; seen.add(file);
    const code = readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");
    for (const [, spec] of code.matchAll(/(?:(?<![\w$."'])from\s*|\bimport\s*\(\s*|^\s*import\s*)["']([^"']+)["']/gm)) {
      if (spec.startsWith(".")) walk(join(dirname(file), spec.replace(/\.(?:ts|js)$/, "") + ".d.ts"));
      else if (!spec.startsWith("node:")) bundled.push(`${file.slice(pkgDir.length + 1)} imports ${spec}`);
    }
  };
  roots.forEach(walk);
  assert.ok(seen.size > 3, "walked the public type closure");
  assert.deepEqual(bundled, [], "public .d.ts reference no bundled package");
});
