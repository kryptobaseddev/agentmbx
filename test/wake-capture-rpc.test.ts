// T1092: a send's delivery receipts capture the live recipient's wake identity. Inside an MBXRPC1 request the request's own view
// answers its pids, so the capture never reads the full process table (ps -A: 30-40 ms on a busy host, cold every 2 s).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { bindWakeLease } from "./helpers/wake-lease.ts";
import { MbxNode } from "../src/node.ts";
import { findIdentityControl, publishIdentityControl } from "../src/identity-control.ts";
import { captureWakeIdentity } from "../src/wake-identity.ts";
import { _resetProcCache, procReadSeams, procSeams, ProcView, residentStartOf, withProcView } from "../src/proc.ts";

test("T1092: a wake capture inside an MBXRPC1 request answers from the request's view and reads no process table", t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-t1092-")), n = new MbxNode(home, { host: "alpha" }), oldDesktop = process.env.MBX_NO_DESKTOP;
  process.env.MBX_NO_DESKTOP = "1";
  const prior = { platform: procSeams.platform, ps: procSeams.ps, readSync: procReadSeams.readSync };
  t.after(() => {
    Object.assign(procSeams, { platform: prior.platform, ps: prior.ps }); procReadSeams.readSync = prior.readSync; _resetProcCache();
    if (oldDesktop === undefined) delete process.env.MBX_NO_DESKTOP; else process.env.MBX_NO_DESKTOP = oldDesktop;
    n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  bindWakeLease(n, { agent: "worker", cli: "claude", session_id: "ses_t1092", pid: process.ppid });
  const session = n.sessionsFor("worker")[0]!, d = findIdentityControl(n.store, "claude", "ses_t1092");
  const starts = new Map([[d.parent_pid, d.parent_start], [d.mcp_pid, d.mcp_start]]);
  // The request's targeted reads answer the recorded births; a full table read (ps -A) is recorded and fails.
  const tables: string[][] = [];
  procSeams.platform = "darwin";
  procSeams.ps = (args) => { if (args.includes("-A")) tables.push(args); throw new Error("no ps here"); };
  procReadSeams.readSync = (pids) => new Map(pids.map((pid) => [pid, starts.has(pid) ? { ppid: 1, start: starts.get(pid)! } : null]));
  _resetProcCache(); // a cold cache: neither pid is a remembered birth, the case that read the table before the lease write
  assert.equal(residentStartOf(d.parent_pid), null);
  const guard = withProcView(new ProcView(), () => captureWakeIdentity(n, session));
  assert.ok(guard, "the view's fresh reads prove the session and its holder");
  assert.deepEqual(tables, [], "no full process table read on an MBXRPC1 send's answer path");
});

// The session's other mbx connector published the control endpoint, so the authority is rebuilt from the lease (T646), which walks the holder's parents.
for (const [name, up, captured] of [["holder under the session", "session", true], ["holder of another tree", "other", false], ["unreadable holder parent", "unread", false]] as const)
  test(`T1110: a capture rebuilt from the lease reads no process table (${name})`, t => {
    const home = mkdtempSync(join(tmpdir(), "mbx-rebuilt-")), n = new MbxNode(home, { host: "alpha" }), oldDesktop = process.env.MBX_NO_DESKTOP;
    process.env.MBX_NO_DESKTOP = "1";
    const prior = { platform: procSeams.platform, ps: procSeams.ps, readSync: procReadSeams.readSync };
    t.after(() => {
      Object.assign(procSeams, { platform: prior.platform, ps: prior.ps }); procReadSeams.readSync = prior.readSync; _resetProcCache();
      if (oldDesktop === undefined) delete process.env.MBX_NO_DESKTOP; else process.env.MBX_NO_DESKTOP = oldDesktop;
      n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    });
    bindWakeLease(n, { agent: "worker", cli: "claude", session_id: "ses_rebuilt", pid: process.ppid });
    const session = n.sessionsFor("worker")[0]!, d = findIdentityControl(n.store, "claude", "ses_rebuilt"), wrapper = 999_001;
    publishIdentityControl(n.store, { ...d, control_key: "0000-0000-0000-0001", generation: null, agent: "", mcp_pid: 999_002 });
    const procs = new Map([[d.parent_pid, { ppid: 1, start: d.parent_start }], [d.mcp_pid, { ppid: wrapper, start: d.mcp_start }],
      ...(up === "unread" ? [] : [[wrapper, { ppid: up === "session" ? d.parent_pid : 1, start: d.parent_start }] as const])]);
    const tables: string[][] = [];
    procSeams.platform = "darwin";
    procSeams.ps = (args) => { if (args.includes("-A")) tables.push(args); throw new Error("no ps here"); };
    procReadSeams.readSync = (pids) => new Map(pids.map((pid) => [pid, procs.get(pid) ?? null]));
    _resetProcCache();
    const guard = withProcView(new ProcView(), () => captureWakeIdentity(n, session));
    assert.equal(!!guard, captured);
    assert.deepEqual(tables, [], "no full process table read on an MBXRPC1 send's answer path");
  });
