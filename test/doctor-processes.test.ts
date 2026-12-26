import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { connectorKey } from "../src/diagnostics.ts";
import { doctor, doctorJson, oversizedMcpChecks } from "../src/doctor.ts";
import type { MbxProcess } from "../src/mcp-lifecycle.ts";
import { MbxNode } from "../src/node.ts";
import { procSeams } from "../src/proc.ts";

test("doctor shares process and harness observations for one run only", async t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-doctor-snapshot-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const data = join(home, "data");
  new MbxNode(data, { host: "scratch" }).close();
  let listings = 0, detections = 0, unavailable = false;
  const ps = procSeams.ps;
  t.mock.method(procSeams, "ps", (...args: Parameters<typeof ps>) => {
    if (!args[0].includes("pid=,ppid=,rss=,args=")) return ps(...args);
    listings++;
    if (unavailable) throw new Error("unavailable");
    return `${process.pid} 1 614400 agentmbx mcp\n`;
  });
  const ctx = { home, cmd: ["agentmbx"], useClis: false, which: (name: string) => {
    if (name === "agy") detections++;
    return null;
  } };
  const run = async () => doctorJson(await doctor(ctx, data), "scratch").checks;
  const first = await run();
  assert.deepEqual([listings, detections], [1, 1]);
  assert.match(first.find(c => c.id === "mcp-orphans")!.label, /1 unknown of 1/);
  assert.match(first.find(c => c.id === "mcp-relay")!.label, /1 in-process \(600 MiB RSS\)/);
  assert.equal(first.find(c => c.id === "mcp-oversized")?.subject, String(process.pid));
  unavailable = true;
  const second = await run();
  assert.deepEqual([listings, detections], [2, 2]);
  assert.match(second.find(c => c.id === "mcp-orphans")!.label, /unavailable/);
  assert.match(second.find(c => c.id === "mcp-relay")!.label, /unknown in-process/);
  assert.ok(!second.some(c => c.id === "mcp-oversized"));
});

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
