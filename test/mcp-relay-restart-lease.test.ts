// T1063: a daemon restart is not a session end. The relayed session keeps its lease (same token) across the restart; only the
// session's own end (the shim's stdin EOF) releases it.
import "./helpers/write-lock-guard.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { launcherScript } from "../src/launcher.ts";
import { startMcpRelay } from "../src/mcp-relay.ts";

const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "");

// macOS only, as the relay itself (the daemon proves each socket peer with lsof).
test("T1063: a daemon restart keeps the relayed session's lease and token; only stdin EOF releases it", { skip: process.platform !== "darwin" }, async (t) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-restart-")), home = join(root, "mail"), launcher = join(root, "agentmbx");
  writeFileSync(launcher, launcherScript({ node: process.execPath, entry: resolve("bin/agentmbx.js") }), { mode: 0o755 });
  const node = new MbxNode(home, { host: "alpha" });
  let relay = startMcpRelay(node);
  const client = new Client({ name: "relay-restart-test", version: "1" });
  t.after(async () => { await client.close().catch(() => {}); relay.stop(); node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  // No MBX_AGENT: the identity comes from an explicit claim, as in a real session, not from the launch environment.
  const env = { ...process.env, MBX_HOME: home, MBX_MCP_RELAY: "1", MBX_CLI: "claude", MBX_NO_DESKTOP: "1" } as Record<string, string>;
  delete env.AGENTMBX_DEV; delete env.MBX_AGENT;
  const transport = new StdioClientTransport({ command: "/bin/sh", args: [launcher, "mcp"], env, stderr: "ignore" });
  await client.connect(transport);
  const shim = transport.pid!;
  const claimed = await client.callTool({ name: "mbx_identity", arguments: { action: "register", name: "restart-dev", role: "dev" } });
  assert.notEqual(claimed.isError, true, text(claimed));
  const lease = () => node.store.db.prepare("SELECT token, holder_pid, released_at, release_reason FROM identity_leases WHERE name='restart-dev'").get() as
    { token: string; holder_pid: number; released_at: number | null; release_reason: string | null } | undefined;
  const before = lease();
  assert.ok(before && before.released_at === null && before.holder_pid === shim, JSON.stringify(before));

  // Daemon restart. The stop must leave the lease exactly as it was: not released, same token.
  relay.stop();
  assert.deepEqual(lease(), before, "a daemon stop never releases the session's lease");
  relay = startMcpRelay(node);
  for (let i = 0; i < 100 && relay.sessions.size === 0; i++) await new Promise(r => setTimeout(r, 100));
  assert.equal(relay.sessions.size, 1, "the shim registered with the restarted daemon");
  const again = text(await client.callTool({ name: "mbx_whoami", arguments: {} }));
  assert.match(again, /restart-dev/, `whoami after reconnect: ${again}`);
  const after = lease();
  assert.equal(after?.token, before.token, "the same lease token serves the session after the restart");
  assert.equal(after?.released_at, null);
  assert.equal(node.store.db.prepare("SELECT COUNT(*) AS n FROM audit WHERE event='identity.claim' AND json_extract(detail,'$.name')='restart-dev'").get()?.n, 1,
    "no release-then-claim: the restarted server re-claimed idempotently");

  // The session's own end: the client closes the shim's stdin, and only then is the lease released.
  await client.close();
  for (let i = 0; i < 100 && lease()?.released_at === null; i++) await new Promise(r => setTimeout(r, 100));
  assert.equal(lease()?.token, before.token);
  assert.notEqual(lease()?.released_at, null, "stdin EOF releases the lease");
  assert.equal(lease()?.release_reason, "released");
});
