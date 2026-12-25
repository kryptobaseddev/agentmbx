import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { ulid } from "../src/crypto.ts";
import { hookSessionIdentity } from "../src/hook-connection.ts";
import { identityControlKey } from "../src/identity-control.ts";
import { localLeadSeat } from "../src/lead-seat.ts";
import { MbxNode } from "../src/node.ts";
import { resolveProject } from "../src/project-key.ts";
import { projectOf } from "../src/registry.ts";
import { bindWakeLease } from "./helpers/wake-lease.ts";

const UNKNOWN = "[mbx] Identity unknown: call mbx_whoami first. Don't claim or register until it confirms no identity.";
const DEAD = 2147483647;

/** T1043 reboot fixture: builder's lease names this provider session, its holder died with the reboot, and the
 *  project's lead seat advanced to epoch 2. A temp HOME only. */
function reboot(t: TestContext, cli: string, sid: string) {
  const home = mkdtempSync(join(tmpdir(), "mbx-t1043-")), node = new MbxNode(home, { host: "alpha" });
  t.after(() => { node.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const cwd = join(home, "project"); mkdirSync(cwd);
  bindWakeLease(node, { agent: "builder", cli, session_id: sid, pid: process.pid, cwd });
  const key = node.sessionsFor("builder")[0].session_key!;
  node.store.db.prepare("DELETE FROM kv WHERE k IN (?,?)").run(identityControlKey(cli, sid), `mcp-process:${key}`);
  node.store.db.prepare("UPDATE identity_leases SET holder_pid=? WHERE name='builder'").run(DEAD);
  node.store.db.prepare("UPDATE sessions SET pid=? WHERE agent='builder'").run(DEAD);
  const project = projectOf(cwd)!, seat = localLeadSeat(node.store), seatKey = resolveProject(project).key;
  seat.compareAndSwap(seatKey, 0, { kind: "owner", ref: ulid() });
  seat.compareAndSwap(seatKey, 1, { kind: "owner", ref: ulid() });
  const run = (source: string) => spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "hook", "session-start", "--cli", cli], {
    input: JSON.stringify({ session_id: sid, cwd, source }), encoding: "utf8", timeout: 10_000,
    env: { ...process.env, HOME: home, MBX_HOME: home, AGENTMBX_DEV: "1", MBX_AGENT: "unrelated" },
  });
  return { node, project, run };
}

test("T1043 AC1 reboot: a held seat at epoch 2 prints the identity and epoch, never a claim invitation, on startup and resume", t => {
  for (const [cli, sid] of [["codex", "real-session"], ["claude", "c1043-session"]] as const) {
    const f = reboot(t, cli, sid);
    assert.deepEqual(hookSessionIdentity(f.node, cli, sid, f.project), { name: "builder", epoch: 2 });
    for (const source of ["startup", "resume"]) {
      const out = f.run(source);
      assert.equal(out.status, 0, out.stderr);
      // Claude's dead connector is still T573 resuming (it names the identity too); Codex reaches the T1043 lookup.
      const expected = cli === "claude" ? /Resuming builder@alpha/ : /This session holds builder@alpha \(lead seat epoch 2\): call mbx_whoami, then mbx_catchup\./;
      assert.match(out.stdout, expected, `${cli} ${source}`);
      assert.doesNotMatch(out.stdout, /no mailbox identity yet|"action":"claim"|"action":"register"|Resume identity unconfirmed/, `${cli} ${source}`);
    }
  }
});

test("T1043 AC2 a lookup that throws or exceeds its bound is unknown, never unbound", t => {
  const f = reboot(t, "codex", "real-session");
  let now = 0;
  assert.equal(hookSessionIdentity(f.node, "codex", "real-session", f.project, 250, () => (now += 300)), "unknown");
  f.node.store.db.exec("ALTER TABLE identity_leases RENAME TO identity_leases_gone");
  assert.equal(hookSessionIdentity(f.node, "codex", "real-session", f.project), "unknown");
  f.node.store.db.exec("ALTER TABLE identity_leases_gone RENAME TO identity_leases");
  f.node.store.db.prepare("DELETE FROM identity_leases WHERE name='builder'").run(); // a binding with no lease is not an absence
  const out = f.run("startup");
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, new RegExp(UNKNOWN.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.doesNotMatch(out.stdout, /no mailbox identity yet/);
});

test("T1043 AC3 confirmed absence keeps the existing unbound guidance", t => {
  const f = reboot(t, "codex", "real-session");
  assert.equal(hookSessionIdentity(f.node, "codex", "fresh-session", f.project), "none");
  const out = spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "hook", "session-start", "--cli", "codex"], {
    input: JSON.stringify({ session_id: "fresh-session", cwd: f.project, source: "startup" }), encoding: "utf8", timeout: 10_000,
    env: { ...process.env, HOME: f.node.home, MBX_HOME: f.node.home, AGENTMBX_DEV: "1", MBX_AGENT: "unrelated" },
  });
  assert.equal(out.status, 0, out.stderr);
  assert.match(out.stdout, /no mailbox identity yet/);
  assert.doesNotMatch(out.stdout, /Identity unknown|This session holds/);
  // Another live session holding the bound name is not this session's seat.
  f.node.store.set("name:codex:fresh-session", "builder");
  assert.equal(hookSessionIdentity(f.node, "codex", "fresh-session", f.project), "none");
});
