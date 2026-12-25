// T967: a harness that SIGKILLs the relay shim (Antigravity stopping an MCP instance) or closes its stdin gets a clean stop:
// the shim's nc exits and the daemon session ends within about 100 ms, so nc never holds the harness's stdout.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFileSync, spawn } from "node:child_process";
import type { Socket } from "node:net";
import { MbxNode } from "../src/node.ts";
import { launcherScript } from "../src/launcher.ts";
import { shimPeer, startMcpRelay } from "../src/mcp-relay.ts";

/** The shim's data-phase nc (on its session socket), not the registration nc that exits by itself. */
const ncOf = (shim: number) => String(execFileSync("/bin/ps", ["-A", "-o", "pid=,ppid=,args="])).split("\n")
  .map(l => l.trim().split(/\s+/)).find(f => Number(f[1]) === shim && f[2] === "nc" && f.at(-1)?.endsWith(`/r/${shim}.sock`))?.[0];
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

// The relay is a macOS default, but these paths are the daemon's own and run on Linux too. There the socket peer is not proven
// (the kernel and lsof reads are macOS-shaped), and the stdin case needs macOS nc, which half-closes on stdin EOF (OpenBSD nc
// without -N does not).
const hasNc = (() => { try { execFileSync("/bin/sh", ["-c", "command -v nc"]); return true; } catch { return false; } })();
// T974: "mid-proof" lands the kill or the stdin EOF while the daemon still proves the session connection's peer (slow on a loaded
// runner: macos-15-intel). The registration's proof runs at once; the session connection's is held: for SIGKILL until the test
// ends, for stdin EOF until the daemon has read that EOF.
for (const how of ["SIGKILL", "stdin EOF", "SIGKILL mid-proof", "stdin EOF mid-proof"] as const) test(`T967: ${how} of the relay shim stops its nc and ends the daemon session within 100 ms`,
  { skip: process.platform === "win32" || !hasNc || (how.startsWith("stdin EOF") && process.platform !== "darwin") }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-relaykill-")), home = join(root, "mail"), launcher = join(root, "agentmbx");
  writeFileSync(launcher, launcherScript({ node: process.execPath, entry: resolve("bin/agentmbx.js") }), { mode: 0o755 });
  const node = new MbxNode(home, { host: "alpha" });
  const proof = process.platform === "darwin" ? shimPeer : async () => true;
  let proofs = 0;
  const held = (sock: Socket) => proofs++ === 0 ? Promise.resolve() : how === "SIGKILL mid-proof" ? new Promise<void>(() => {})
    : sock.readableEnded ? Promise.resolve() : new Promise<void>(r => sock.once("end", () => r()));
  const relay = startMcpRelay(node, how.endsWith("mid-proof") ? { peer: (sock, pid) => held(sock).then(() => proof(sock, pid)) }
    : process.platform === "darwin" ? {} : { peer: async () => true });
  const env = { ...process.env, MBX_HOME: home, MBX_MCP_RELAY: "1", MBX_AGENT: "", MBX_CLI: "agy", MBX_NO_DESKTOP: "1" } as Record<string, string>;
  delete env.AGENTMBX_DEV;
  // The harness keeps the shim's stdin open after a SIGKILL, as agy does while it waits for the instance's stdout to close. Node
  // closes a dead child's stdin pipe itself, so for SIGKILL the write end belongs to another process (a sleep) that keeps it open.
  const holder = spawn("/bin/sleep", ["30"], { stdio: ["ignore", "pipe", "ignore"] });
  const shim = spawn("/bin/sh", [launcher, "mcp"], { env, stdio: [how.startsWith("stdin EOF") ? "pipe" : holder.stdout, "pipe", "ignore"] });
  let eof = false;
  shim.stdout!.on("end", () => { eof = true; }).resume();
  t.after(() => { shim.kill("SIGKILL"); holder.kill(); relay.stop(); node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  let nc: number | undefined;
  for (let i = 0; i < 200 && !(relay.sessions.size && (nc = Number(ncOf(shim.pid!)) || undefined)); i++) await new Promise(r => setTimeout(r, 50));
  assert.ok(nc && relay.sessions.size === 1, "the shim registered and runs its data-phase nc");
  const at = performance.now();
  if (how.startsWith("stdin EOF")) shim.stdin!.end(); else shim.kill("SIGKILL");
  while ((alive(nc) || relay.sessions.size || !eof) && performance.now() - at < 2000) await new Promise(r => setTimeout(r, 5));
  const took = performance.now() - at;
  assert.equal(alive(nc), false, "the shim's nc is gone");
  assert.equal(relay.sessions.size, 0, "the daemon session ended");
  assert.ok(eof, "nothing holds the harness's end of the shim's stdout");
  assert.ok(took < 100, `stopped in ${Math.round(took)} ms`);
});
