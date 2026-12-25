import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { connectorKey } from "../src/diagnostics.ts";
import { oversizedMcpChecks } from "../src/doctor.ts";
import type { MbxProcess } from "../src/mcp-lifecycle.ts";
import { MbxNode } from "../src/node.ts";

test("doctor --processes dispatch is read-only and cannot combine with --fix", t => {
  const root = mkdtempSync(join(tmpdir(), "mbx-process-doctor-")); t.after(() => rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: join(root, "uninitialized") };
  const run = (args: string[]) => spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "doctor", ...args], { env, encoding: "utf8", timeout: 10000 });
  const result = run(["--processes"]); assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /MCP\/watch process|inventory unavailable/);
  assert.deepEqual(readdirSync(root), [], "process diagnosis does not initialize MBX_HOME");
  const rejected = run(["--processes", "--fix"]); assert.equal(rejected.status, 2);
  assert.match(rejected.stderr, /read-only; omit --fix/); assert.deepEqual(readdirSync(root), []);
  const help = run(["--help"]); assert.equal(help.status, 0); assert.match(help.stdout, /--processes/);
});

test("doctor flags an MCP process over 500 MiB RSS with its pid, age and reported build (T933)", t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-oversized-")), node = new MbxNode(home, { host: "alpha" });
  t.after(() => { node.close(); rmSync(home, { recursive: true, force: true }); });
  const now = Date.UTC(2026, 11, 21, 3, 8), start = "ps-utc:Mon Dec 14 16:50:00 2026";
  node.store.set(connectorKey(73198), JSON.stringify({ v: 1, pid: 73198, start, version: "0.5.80", build: "x", tools: [], cli: "codex", at: new Date(now).toISOString() }));
  const proc = (pid: number, mib: number, kind: "mcp" | "watch" = "mcp"): MbxProcess =>
    ({ kind, pid, ppid: 46867, start, alive: true, clientPid: null, client: "unknown", rssBytes: mib * 1024 ** 2 });
  const checks = oversizedMcpChecks(node, [proc(73198, 1743), proc(73199, 140), proc(73200, 900, "watch"), { ...proc(73201, 600), start: null }], now);
  assert.deepEqual(checks.map(c => [c.subject, c.level]), [["73198", "warn"], ["73201", "warn"]]);
  assert.equal(checks[0].label, "MCP server pid 73198 uses 1743 MiB RSS (over 500 MiB): age 6d10h, build 0.5.80");
  assert.match(checks[1].label, /pid 73201 .* age unknown, build unknown$/, "no birth: neither age nor another birth's report is claimed");
});
