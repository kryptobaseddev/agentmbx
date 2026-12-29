import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { installDesktopPlugin, removeDesktopPlugin, writeDesktopPlugin } from "../src/kimi-desktop.ts";
import { shJoin } from "../src/setup.ts";

test("T871: the desktop wrapper and all three hooks run the quoted CLI with intact arguments", t => {
  const dir = mkdtempSync(join(tmpdir(), "mbx user's plugin "));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const cli = join(dir, "echo args.cjs");
  writeFileSync(cli, "console.log(JSON.stringify(process.argv.slice(2)))");
  writeDesktopPlugin(dir, shJoin([process.execPath, cli]), "1.2.3");
  const plugin = JSON.parse(readFileSync(join(dir, "kimi.plugin.json"), "utf8"));
  assert.equal(plugin.name, "agentmbx");
  assert.equal(plugin.version, "1.2.3");
  const mcp = plugin.mcpServers.mbx;
  assert.deepEqual(mcp, { command: "./bin/agentmbx", args: ["mcp"], env: { MBX_CLI: "kimi" } });
  const run = (file: string, args: string[]) => JSON.parse(execFileSync(file, args, { cwd: dir, encoding: "utf8" }));
  assert.deepEqual(run(mcp.command, [...mcp.args, "two words", ""]), ["mcp", "two words", ""]);
  assert.deepEqual(plugin.hooks.map(({ event, command, timeout }: { event: string; command: string; timeout: number }) =>
    [event, run("sh", ["-c", command]), timeout]), [
    ["SessionStart", ["hook", "session-start", "--cli", "kimi"], 10],
    ["UserPromptSubmit", ["hook", "prompt", "--cli", "kimi"], 10],
    ["Stop", ["hook", "stop", "--cli", "kimi"], 10],
  ]);
});

test("T871: install tolerates unsupported reload, refuses plugin errors and removes by ID", async t => {
  const dir = mkdtempSync(join(tmpdir(), "mbx-kimi-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const desktop = { dir, pid: process.pid, url: "ws://127.0.0.1:1/control", token: "fixture" };
  const calls: unknown[] = [];
  let hasErrors = false;
  class Control {
    onopen!: () => void;
    onmessage!: (event: { data: string }) => void;
    constructor(url: string, init: { headers: Record<string, string> }) {
      assert.equal(url, desktop.url);
      assert.equal(init.headers.Authorization, "Bearer fixture");
      queueMicrotask(() => this.onopen());
    }
    send(frame: string) {
      const { id, method, params } = JSON.parse(frame);
      calls.push([method, params]);
      const reply = method === "kimiPlugin.reloadActiveSessions"
        ? { error: { code: -32601, message: "unknown method" } }
        : { result: { mcpServerCount: 1, hookCount: 3, hasErrors } };
      this.onmessage({ data: JSON.stringify({ id, ...reply }) });
    }
    close() {}
  }
  const socket = Object.getOwnPropertyDescriptor(globalThis, "WebSocket")!;
  t.after(() => { Object.defineProperty(globalThis, "WebSocket", socket); });
  Object.defineProperty(globalThis, "WebSocket", { value: Control, configurable: true });
  await assert.rejects(installDesktopPlugin(desktop, dir), /no plugin/);
  writeDesktopPlugin(dir, "agentmbx", "1.2.3");
  assert.deepEqual(await installDesktopPlugin(desktop, dir), { mcp: 1, hooks: 3 });
  await removeDesktopPlugin(desktop);
  assert.deepEqual(calls, [
    ["kimiPlugin.installPlugin", { source: dir }],
    ["kimiPlugin.reloadActiveSessions", {}],
    ["kimiPlugin.removePlugin", { id: "agentmbx" }],
  ]);
  hasErrors = true;
  await assert.rejects(installDesktopPlugin(desktop, dir), /reported errors/);
});
