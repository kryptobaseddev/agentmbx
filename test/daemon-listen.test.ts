// T1177: one command opens and closes the local network, pairing stops when nobody can reach this computer, and setup
// leaves an existing address alone. The service manager is a stand-in that really starts the daemon in a home of its own.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import { MbxNode } from "../src/node.ts";
import { listensLocally } from "../src/service.ts";

const exec = promisify(execFile), entry = resolve("bin/agentmbx.js"), mac = process.platform === "darwin";
const freePort = () => new Promise<number>((done) => { const s = createServer().listen(0, "127.0.0.1", () => { const { port } = s.address() as { port: number }; s.close(() => done(port)); }); });

async function computer(t: TestContext, bind?: string) {
  const home = mkdtempSync(join(tmpdir(), "mbx-listen-")), mbx = join(home, "mail"), bin = join(home, "bin"), pid = join(home, "pid"), port = await freePort();
  const stop = () => { if (existsSync(pid)) try { process.kill(Number(readFileSync(pid, "utf8"))); } catch { /* gone */ } };
  t.after(() => { stop(); rmSync(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); });
  mkdirSync(bin);
  // Installing or restarting ends the old daemon and starts a new one, unless the home has a file named "broken".
  for (const tool of ["systemctl", "launchctl"]) writeFileSync(join(bin, tool), `#!/bin/sh
[ -f "${join(home, "broken")}" ] && exit 0
case "$*" in *restart*|*kickstart*|*enable*|*bootstrap*)
  [ -f "${pid}" ] && kill "$(/bin/cat "${pid}")" 2>/dev/null && /bin/sleep 1
  "${process.execPath}" "${entry}" daemon >/dev/null 2>&1 & echo $! > "${pid}" ;;
esac
`, { mode: 0o700 });
  if (bind) new MbxNode(mbx, { host: "alpha", port, bind }).close();
  const label = "com.agentmbx.test.listen", env = { HOME: home, MBX_HOME: mbx, PATH: bin, AGENTMBX_DEV: "1", MBX_SERVICE_LABEL: label, MBX_NO_MDNS: "1", MBX_NO_DESKTOP: "1", MBX_NO_UPDATE_CHECK: "1" };
  const service = join(home, mac ? `Library/LaunchAgents/${label}.plist` : ".config/systemd/user/agentmbx.service");
  const cli = (args: string[], more: Record<string, string> = {}) => exec(process.execPath, [entry, ...args], { cwd: home, env: { ...env, ...more }, timeout: 40_000 })
    .then((r) => ({ ...r, code: 0 }), (e: { stdout: string; stderr: string; code: number }) => e);
  const config = () => JSON.parse(readFileSync(join(mbx, "config.json"), "utf8")) as Record<string, unknown>;
  const listening = async () => (JSON.parse((await cli(["doctor", "--json"])).stdout) as { checks: { id: string; severity: string; label: string }[] }).checks.find((c) => c.id === "listening");
  /** A daemon somebody started in a terminal. */
  const byHand = async () => {
    const d = spawn(process.execPath, [entry, "daemon"], { cwd: home, env, stdio: ["ignore", "pipe", "ignore"] }), gone = once(d, "exit");
    const end = async () => { if (d.exitCode === null && d.signalCode === null) d.kill(); await gone; };
    t.after(end);
    let out = "";
    d.stdout.on("data", (x) => { out += x; });
    await t.waitFor(() => assert.match(out, / listening on /), { timeout: 20_000 });
    return { stop: end };
  };
  return { home, mbx, byHand, port, cli, config, listening, installed: () => { mkdirSync(dirname(service), { recursive: true }); writeFileSync(service, `MBX_HOME=${mbx}`); } };
}

test("which addresses only this computer can reach", () => {
  assert.deepEqual(["127.0.0.1", "127.1.2.3", "::1", "localhost", "0.0.0.0", "::", "192.168.1.5"].map(listensLocally), [true, true, true, true, false, false, false]);
});

test("daemon listen lan and local set the address, restart the service and say which one is in force; doctor names it", { timeout: 180_000 }, async (t) => {
  const c = await computer(t, "127.0.0.1");
  writeFileSync(join(c.mbx, "config.json"), JSON.stringify({ ...c.config(), retention_days: 30 }));
  c.installed();
  for (const [to, bind, where] of [["lan", "0.0.0.0", "the local network"], ["local", "127.0.0.1", "this computer only"]] as const) {
    const r = await c.cli(["daemon", "listen", to]);
    assert.equal(r.code, 0, r.stdout + r.stderr);
    assert.match(r.stdout, new RegExp(`now listens on ${where} \\(${bind.replaceAll(".", "\\.")}:${c.port}\\)`));
    assert.deepEqual([c.config().bind, c.config().retention_days, c.config().host], [bind, 30, "alpha"]);
    assert.match((await c.cli(["daemon", "listen", to])).stdout, /already listens on/);
    assert.match((await c.listening())?.label ?? "", new RegExp(where));
  }
  // The file says one thing and the running daemon does another: doctor says so.
  writeFileSync(join(c.mbx, "config.json"), JSON.stringify({ ...c.config(), bind: "0.0.0.0" }));
  const drift = await c.listening();
  assert.equal(drift?.severity, "warn");
  assert.match(drift.label, /running daemon listens on this computer only .* config\.json says the local network/);
});

test("without a service the address is saved, and the command does not claim that it is in force", async (t) => {
  const c = await computer(t, "127.0.0.1"), r = await c.cli(["daemon", "listen", "lan"]);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /saved: the local network .*No daemon runs/);
  assert.equal(c.config().bind, "0.0.0.0");
  assert.equal((await c.cli(["daemon", "listen", "everywhere"])).code === 0, false);
  assert.equal(c.config().bind, "0.0.0.0");
});

test("pair and join stop with the command while this computer listens only to itself", async (t) => {
  const c = await computer(t, "127.0.0.1");
  for (const args of [["pair"], ["pair", "--compare", "127.0.0.1:1"], ["join", "127.0.0.1:1", "7K3M-QX9D-4HTR"]]) {
    const r = await c.cli(args);
    assert.notEqual(r.code, 0, args.join(" "));
    assert.match(r.stderr, /listens only to itself .* agentmbx daemon listen lan/, args.join(" "));
    assert.doesNotMatch(r.stdout, /agentmbx join/);
  }
  // An address somebody named is the only one that leads here: no address of the local network and no mDNS name beside it.
  const { stdout } = await c.cli(["pair"], { MBX_ADVERTISE: "tunnel.example.test:7373" });
  assert.deepEqual(stdout.match(/agentmbx join \S+/g), ["agentmbx join tunnel.example.test:7373"]);
  assert.doesNotMatch(stdout, /mDNS/);
  await c.cli(["daemon", "listen", "lan"]);
  assert.match((await c.cli(["pair"])).stdout, /agentmbx join /);
});

test("a saved address that is not in force yet does not open pairing: the running daemon says where it listens", { timeout: 120_000 }, async (t) => {
  const c = await computer(t, "127.0.0.1"), daemon = await c.byHand();
  const saved = await c.cli(["daemon", "listen", "lan"]);
  assert.match(saved.stdout, /until then the old address stays in force/);
  assert.equal(c.config().bind, "0.0.0.0");
  for (const args of [["pair"], ["join", "127.0.0.1:1", "7K3M-QX9D-4HTR"]]) {
    const r = await c.cli(args);
    assert.notEqual(r.code, 0, args.join(" "));
    assert.match(r.stderr, /listens only to itself \(127\.0\.0\.1\).*stop it and start it again/, args.join(" "));
    assert.doesNotMatch(r.stdout, /agentmbx join/);
  }
  assert.deepEqual((await c.cli(["pair"], { MBX_ADVERTISE: "tunnel.example.test:7373" })).stdout.match(/agentmbx join \S+/g), ["agentmbx join tunnel.example.test:7373"]);
  await daemon.stop();
  await c.byHand();
  assert.match((await c.cli(["pair"])).stdout, /mDNS/, "after the restart the new address is in force");
});

test("setup --bind sets a new computer up closed, never changes an existing address, and fails when no daemon runs", { timeout: 180_000 }, async (t) => {
  const setup = ["setup", "--only", "daemon", "--no-owner", "--yes"], fresh = await computer(t);
  assert.notEqual((await fresh.cli([...setup, "--bind", "home"])).code, 0);
  const first = await fresh.cli([...setup, "--bind", "127.0.0.1", "--host", "alpha"]);
  assert.equal(fresh.config().bind, "127.0.0.1", first.stdout + first.stderr);
  const open = await computer(t, "0.0.0.0"), again = await open.cli([...setup, "--bind", "127.0.0.1"]);
  assert.equal(again.code, 0, again.stdout + again.stderr);
  assert.match(again.stdout, /--bind ignored .*agentmbx daemon listen lan\|local/);
  assert.doesNotMatch(again.stdout, /not complete/);
  assert.equal(open.config().bind, "0.0.0.0");
  // The service manager takes the service, but nothing comes up.
  const silent = await computer(t, "127.0.0.1");
  writeFileSync(join(silent.home, "broken"), "");
  const r = await silent.cli(setup);
  assert.equal(r.code, 1);
  assert.match(r.stdout, /no daemon answers on port[^]*Setup is not complete: no AgentMBX daemon runs/);
});
