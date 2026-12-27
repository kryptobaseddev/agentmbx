// T921: setup writes Codex's config and hooks where Codex reads them: $CODEX_HOME when set, else ~/.codex.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

const bin = resolve("bin/agentmbx.js");
const setup = (home: string, extra: Record<string, string>) => spawnSync(process.execPath, [bin, "setup", "--yes", "--only", "codex", "--no-owner"], {
  cwd: home, encoding: "utf8", timeout: 60_000,
  env: { HOME: home, MBX_HOME: join(home, "mail"), XDG_CONFIG_HOME: join(home, ".config"), XDG_DATA_HOME: join(home, ".local/share"),
    XDG_STATE_HOME: join(home, ".local/state"), MBX_NO_UPDATE_CHECK: "1", MBX_NO_DESKTOP: "1", PATH: "/usr/bin:/bin", ...extra },
});

test("T921: setup --only codex honours an absolute CODEX_HOME and finds its own wiring there on the next run", t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-codex-home-")), codex = join(home, "custom-codex");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(codex);
  const first = setup(home, { CODEX_HOME: codex });
  assert.equal(first.status, 0, first.stderr + first.stdout);
  assert.match(readFileSync(join(codex, "config.toml"), "utf8"), /\[mcp_servers\.mbx\]/);
  assert.match(readFileSync(join(codex, "config.toml"), "utf8"), /^env_vars = \["CODEX_HOME"\]$/m);
  assert.match(readFileSync(join(codex, "hooks.json"), "utf8"), /hook (prompt|stop)/);
  assert.equal(existsSync(join(home, ".codex")), false, "nothing is written to ~/.codex");
  const again = setup(home, { CODEX_HOME: codex });
  assert.equal(again.status, 0, again.stderr + again.stdout);
  assert.doesNotMatch(again.stdout, /codex\s+(added|updated)/, `second run finds the wiring in CODEX_HOME:\n${again.stdout}`);
});

test("T874: Codex setup preserves other forwarded names when adding CODEX_HOME", t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-codex-env-")), file = join(home, ".codex", "config.toml");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".codex"));
  writeFileSync(file, '[mcp_servers.mbx]\ncommand = "agentmbx"\nargs = ["mcp"]\nenv_vars = ["LANG"]\n');
  for (let i = 0; i < 2; i++) {
    assert.equal(setup(home, {}).status, 0);
    assert.match(readFileSync(file, "utf8"), /^env_vars = \["LANG","CODEX_HOME"\]$/m);
  }
  const pinned = readFileSync(file, "utf8").replace('["LANG","CODEX_HOME"]', '["LANG"]') + '\n[mcp_servers.mbx.env]\nCODEX_HOME = "/custom"\n';
  writeFileSync(file, pinned);
  assert.equal(setup(home, {}).status, 0);
  assert.equal(readFileSync(file, "utf8"), pinned);
});

for (const [label, settings] of [
  ["pinned profile", 'env_vars = ["LANG"] # keep\n\n[mcp_servers.mbx.env]\nCODEX_HOME = "/custom"\n'],
  ["structured env_vars", 'env_vars = [{ name = "LANG" }] # keep\n'],
  ["inline pin", 'env = { CODEX_HOME = "/custom" }\nenv_vars = [\n  "LANG",\n]\n'],
] as const) test(`T874: repair a stale Codex launcher without changing ${label}`, t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-codex-repair-")), file = join(home, ".codex", "config.toml");
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, ".codex"));
  writeFileSync(file, '[mcp_servers.mbx]\ncommand = "/gone/old/agentmbx"\nargs = [\n  "old",\n]\n' + settings);
  assert.equal(setup(home, {}).status, 0);
  const repaired = readFileSync(file, "utf8");
  assert.doesNotMatch(repaired, /\/gone\/old|"old"/);
  assert.match(repaired, /^command = ".+"$/m);
  assert.match(repaired, /^args = \[.*"mcp"\]$/m);
  assert.match(repaired, /^default_tools_approval_mode = "approve"$/m);
  assert.match(repaired, /^startup_timeout_sec = 30$/m);
  assert.ok(repaired.endsWith(settings));
  assert.equal(repaired.includes('["CODEX_HOME"]'), false);
  assert.equal(setup(home, {}).status, 0);
  assert.equal(readFileSync(file, "utf8"), repaired);
});

test("T921: without CODEX_HOME, or with a relative one, setup keeps using ~/.codex", t => {
  const cases: Record<string, string>[] = [{}, { CODEX_HOME: "relative/codex" }];
  for (const env of cases) {
    const home = mkdtempSync(join(tmpdir(), "mbx-codex-home-"));
    t.after(() => rmSync(home, { recursive: true, force: true }));
    mkdirSync(join(home, ".codex"));
    const r = setup(home, env);
    assert.equal(r.status, 0, r.stderr + r.stdout);
    assert.match(readFileSync(join(home, ".codex", "config.toml"), "utf8"), /\[mcp_servers\.mbx\]/);
    assert.equal(existsSync(join(home, "relative")), false);
  }
});
