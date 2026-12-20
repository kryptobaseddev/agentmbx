// T885. Two sibling processes represent Orca workers in the same checkout. Only
// one has the live Claude provider/holder pair recorded in the isolated store.
// No desktop, credentials, network, ps mocks or running provider are required.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { identityGeneration, publishIdentityControl } from "../src/identity-control.ts";
import { IdentityLeases, inspectLeaseProcess } from "../src/identity-leases.ts";
import { MbxNode } from "../src/node.ts";

test("Orca workers sharing a name and project cannot share the leased Claude mailbox", { timeout: 60_000 }, async t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-orca-")), node = new MbxNode(home, { host: "alpha" });
  const agent = "same-worker", cli = "claude", session = "session-a";
  t.after(() => { node.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10 }); });

  async function worker(id: string) {
    const child = spawn(process.execPath, ["--input-type=module", "-e", `
      import { spawn, spawnSync } from "node:child_process";
      process.title = process.env.MBX_AGENT;
      // A separate live child gives the lease a real holder pid and birth time.
      const holder = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"] });
      process.on("disconnect", () => holder.stdin.end());
      process.on("message", args => {
        const { status, stdout, stderr } = spawnSync(process.execPath, [process.argv[1], ...args], {
          encoding: "utf8", timeout: 10_000
        });
        process.send({ status, stdout, stderr });
      });
      process.send(holder.pid);
    `, resolve("bin/agentmbx.js")], {
      cwd: home, stdio: ["ignore", "ignore", "inherit", "ipc"],
      env: { PATH: process.env.PATH, HOME: home, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_NO_DESKTOP: "1",
        MBX_CLI: cli, MBX_AGENT: agent, CLAUDE_CODE_SESSION_ID: id, ORCA_PANE_KEY: "pane-" + id,
        ORCA_TERMINAL_HANDLE: "term-" + id, ORCA_TAB_ID: "tab-" + id },
    });
    const exited = once(child, "exit");
    t.after(async () => { if (child.connected) child.disconnect(); await exited; });
    const [holder] = await once(child, "message");
    assert.ok(child.pid && Number.isInteger(holder));
    return { pid: child.pid, holder, async run(...args: string[]) {
      const reply = once(child, "message");
      child.send([...args, "--cli", cli, "--as", agent, ...(!args.includes("--session") ? ["--session", session] : [])]);
      const [result] = await reply;
      return result;
    } };
  }

  const owner = await worker(session), other = await worker("session-b");
  const start = inspectLeaseProcess(owner.holder).start, parentStart = inspectLeaseProcess(owner.pid).start;
  assert.ok(start && parentStart);
  node.registerAgent(agent, { role: "reader" });
  node.bindSession({ agent, cli, session_id: session, cwd: home, pid: owner.pid });
  const keyFp = "aaaa-bbbb-cccc-dddd";
  const lease = new IdentityLeases(node.store).claim(agent, { pid: owner.holder, start, keyFp, cli, sessionId: session });
  publishIdentityControl(node.store, { v: 1, cli, session_id: session, lease_session_id: session, control_key: keyFp,
    agent, generation: identityGeneration(lease.token), mcp_pid: owner.holder, mcp_start: start, parent_pid: owner.pid, parent_start: parentStart });
  const message = node.send({ from: "sender", to: [agent], subject: "private-subject", body: "private-body" }).envelope.id;

  // A passive HUD can describe the live holder. That fact grants this sibling
  // no mailbox authority, and its own unbound session must not inherit the HUD.
  const hud = ["status", "--json", "--schema", "mbx.status/v2"];
  const ownView = await other.run(...hud, "--session", "session-b");
  assert.equal(ownView.status, 0, ownView.stderr);
  assert.equal(JSON.parse(ownView.stdout).identity.state, "unbound");
  const live = await other.run(...hud);
  assert.equal(live.status, 0, live.stderr);
  const view = JSON.parse(live.stdout);
  assert.equal(view.identity.name, agent);
  assert.equal(view.registration.lease.verified, true);
  assert.doesNotMatch(live.stdout, /private-subject|private-body/);

  // Even passing the *correct* provider/session and --as cannot transfer authority.
  for (const args of [["status", "--json"], ["whoami"], ["inbox", "--json"], ["read", message], ["ack", message]]) {
    const denied = await other.run(...args);
    assert.equal(denied.status, 1, args[0]);
    assert.match(denied.stderr, /no current identity lease/);
    assert.doesNotMatch(denied.stdout + denied.stderr, /private-subject|private-body/);
  }
  assert.equal(node.inbox(agent)[0].state, "delivered");
  const status = await owner.run("status", "--json");
  assert.equal(status.status, 0, status.stderr);
  assert.equal(JSON.parse(status.stdout).session_id, session);
  assert.equal(JSON.parse(status.stdout).unread, 1);
  assert.match((await owner.run("whoami")).stdout, /same-worker@alpha/);
  assert.match((await owner.run("inbox", "--json")).stdout, /private-subject/);
  assert.match((await owner.run("read", message)).stdout, /private-body/);
  assert.equal((await owner.run("ack", message)).status, 0);
  assert.equal(node.inbox(agent).length, 0);
});
