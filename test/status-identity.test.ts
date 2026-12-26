// Status displays resolve the exact mailbox of a provider session: session id, then the provider process's live holder,
// else unbound. Never a directory name (T310).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MbxNode } from "../src/node.ts";
import { IdentityLeases } from "../src/identity-leases.ts";
import { resolveStatusIdentity, type StatusBirth } from "../src/status-identity.ts";
import { recordSessionHint, sessionHintKey } from "../src/registry.ts";
import { hookSessionIdentity } from "../src/hook-connection.ts";
import { inspectLeaseProcess } from "../src/identity-leases.ts";

test("status identity: session id, then the provider pid's live holder, else unbound or ambiguous", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-status-id-"));
  const n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true }); });
  const leases = new IdentityLeases(n.store, { inspect: () => ({ alive: true, start: "fixture" }) });
  let k = 0;
  const hold = (name: string, sid: string, pid: number) => {
    const keyFp = `aaaa-bbbb-cccc-000${++k}`;
    leases.claim(name, { pid: process.pid, start: "fixture", keyFp, cli: "claude", sessionId: sid });
    n.store.db.prepare("INSERT INTO sessions (agent,cli,session_id,cwd,pid,session_key,channel,updated_at) VALUES (?,?,?,?,?,NULL,0,?)")
      .run(name, "claude", sid, "/shared", pid, new Date().toISOString());
  };
  hold("app-dev", "sid-a", 111);
  n.registerAgent("app"); // the folder-named mailbox another CLI registered first: never a fallback
  assert.deepEqual(resolveStatusIdentity(n, "claude", { sessionId: "sid-a" }), { name: "app-dev", state: "bound", resolved_by: "session_id" });
  assert.deepEqual(resolveStatusIdentity(n, "claude", { sessionId: "sid-after-clear", pid: 111 }), { name: "app-dev", state: "bound", resolved_by: "pid", via: { pid: 111, session_id: "sid-a" } });
  assert.deepEqual(resolveStatusIdentity(n, "claude", { sessionId: "unknown", pid: 999 }), { name: null, state: "unbound", resolved_by: null });
  assert.equal(resolveStatusIdentity(n, "codex", { sessionId: "sid-a" }).state, "unbound", "another provider's binding never matches");
  hold("app-review", "sid-b", 111);
  assert.deepEqual(resolveStatusIdentity(n, "claude", { pid: 111 }), { name: null, state: "ambiguous", resolved_by: null, candidates: ["app-dev", "app-review"] });
  const lease = n.store.db.prepare("SELECT token FROM identity_leases WHERE name='app-review'").get() as { token: string };
  leases.release("app-review", lease.token);
  assert.equal(resolveStatusIdentity(n, "claude", { pid: 111 }).name, "app-dev", "a released holder no longer counts");
});

// T1045: `claude --resume <old>` continues under a new id. The MCP server's binding row still names <old>; the hooks
// recorded the new id as a session hint under the Claude pid. Births are injected: no real process is read.
function resumedFixture(t: import("node:test").TestContext) {
  const home = mkdtempSync(join(tmpdir(), "mbx-status-hint-"));
  const n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true }); });
  const leases = new IdentityLeases(n.store, { inspect: () => ({ alive: true, start: "fixture" }) });
  let k = 0;
  const hold = (name: string, sid: string, pid: number) => {
    leases.claim(name, { pid: process.pid, start: "fixture", keyFp: `aaaa-bbbb-cccc-100${++k}`, cli: "claude", sessionId: sid });
    n.store.db.prepare("INSERT INTO sessions (agent,cli,session_id,cwd,pid,session_key,channel,updated_at) VALUES (?,?,?,?,?,NULL,0,?)")
      .run(name, "claude", sid, "/p", pid, new Date().toISOString());
  };
  const births = new Map<number, string | null>([[72410, "ps-utc:Fri Dec 25 16:23:03 2026"]]);
  const birth: StatusBirth = (pid) => ({ start: births.get(pid) ?? null });
  hold("agentmbx-lead", "68c3e237-old", 72410);
  recordSessionHint(n.store, "claude", 72410, "ps-utc:Fri Dec 25 16:23:03 2026", "2406427c-new");
  return { n, leases, hold, births, birth };
}

test("T1045 AC1: a live session hint naming the reported id resolves through that pid's binding", (t) => {
  const { n, birth } = resumedFixture(t);
  assert.deepEqual(resolveStatusIdentity(n, "claude", { sessionId: "2406427c-new", birth }), { name: "agentmbx-lead", state: "bound", resolved_by: "pid", via: { pid: 72410, session_id: "68c3e237-old" } });
  assert.deepEqual(resolveStatusIdentity(n, "claude", { sessionId: "68c3e237-old", birth }), { name: "agentmbx-lead", state: "bound", resolved_by: "session_id" });
  assert.equal(resolveStatusIdentity(n, "codex", { sessionId: "2406427c-new", birth }).state, "unbound", "a claude hint never answers another provider");
  assert.equal(resolveStatusIdentity(n, "claude", { sessionId: "someone-else", birth }).state, "unbound", "an id no hint names stays unbound");
  // A Kimi process's other session id is another conversation: its hint never resolves the process's binding.
  n.store.db.prepare("INSERT INTO sessions (agent,cli,session_id,cwd,pid,session_key,channel,updated_at) VALUES ('agentmbx-lead','kimi','k-old','/p',72410,NULL,0,?)").run(new Date().toISOString());
  recordSessionHint(n.store, "kimi", 72410, "ps-utc:Fri Dec 25 16:23:03 2026", "k-new");
  assert.equal(resolveStatusIdentity(n, "kimi", { sessionId: "k-new", birth }).state, "unbound");
});

test("T1045 AC3: a dead or reborn pid, an expired hint, or two live bindings never resolve a name", (t) => {
  const { n, hold, births, birth } = resumedFixture(t);
  const q = () => resolveStatusIdentity(n, "claude", { sessionId: "2406427c-new", birth });
  births.set(72410, null); // dead
  assert.deepEqual(q(), { name: null, state: "unbound", resolved_by: null });
  births.set(72410, "ps-utc:Fri Dec 25 18:00:00 2026"); // reborn: same pid, another process
  assert.deepEqual(q(), { name: null, state: "unbound", resolved_by: null });
  births.set(72410, "ps-utc:Fri Dec 25 16:23:03 2026");
  assert.equal(q().state, "bound");
  const key = sessionHintKey("claude", 72410), hint = JSON.parse(n.store.get(key)!);
  n.store.set(key, JSON.stringify({ ...hint, at: Date.now() - 25 * 3_600_000 })); // expired
  assert.deepEqual(q(), { name: null, state: "unbound", resolved_by: null });
  n.store.set(key, JSON.stringify(hint));
  hold("agentmbx-review", "other-sid", 72410); // two live bindings under that pid
  assert.deepEqual(q(), { name: null, state: "ambiguous", resolved_by: null, candidates: ["agentmbx-lead", "agentmbx-review"] });
  // Two live provider processes whose hooks both name the id: no single process, so nothing resolves.
  hold("app-dev", "x-sid", 555);
  births.set(555, "ps-utc:Fri Dec 25 17:00:00 2026");
  recordSessionHint(n.store, "claude", 555, "ps-utc:Fri Dec 25 17:00:00 2026", "2406427c-new");
  assert.deepEqual(q(), { name: null, state: "unbound", resolved_by: null });
});

test("T1045 AC3: a hinted pid whose old row names a mailbox another session now holds resolves nothing (status and hook)", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-status-lost-"));
  const n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true }); });
  const leases = new IdentityLeases(n.store, { inspect: () => ({ alive: true, start: "fixture" }) });
  // Claude Q holds orbit-dev under SQ; Claude P (pid 72410 for status, this test process for the hook) kept its S1 row
  // after its own lease expired, then continued as S2 and its hook recorded that hint.
  leases.claim("orbit-dev", { pid: process.pid, start: "fixture", keyFp: "aaaa-bbbb-cccc-2001", cli: "claude", sessionId: "SQ" });
  for (const pid of [72410, process.pid]) n.store.db.prepare("INSERT INTO sessions (agent,cli,session_id,cwd,pid,session_key,channel,updated_at) VALUES ('orbit-dev','claude',?,'/p',?,NULL,0,?)")
    .run(`S1-${pid}`, pid, new Date().toISOString());
  const birth: StatusBirth = (pid) => ({ start: pid === 72410 ? "ps-utc:Fri Dec 25 16:23:03 2026" : null });
  recordSessionHint(n.store, "claude", 72410, "ps-utc:Fri Dec 25 16:23:03 2026", "S2");
  assert.deepEqual(resolveStatusIdentity(n, "claude", { sessionId: "S2", birth }), { name: null, state: "unbound", resolved_by: null });
  assert.deepEqual(resolveStatusIdentity(n, "claude", { pid: 72410 }), { name: null, state: "unbound", resolved_by: null });
  // The hook path, with this process's real birth as the hint's (the evidence the hook itself reads).
  recordSessionHint(n.store, "claude", process.pid, inspectLeaseProcess(process.pid).start, "S2-hook");
  assert.equal(hookSessionIdentity(n, "claude", "S2-hook", null, 5000), "none");
});
