// T1083: every statusline shows one of three states, never blank: the bound persona, "unbound: <reason>", or unknown.
// The daemon writes .line and .name for unbound and unknown rows as well as bound ones, and a stale or absent
// daemon renders "mbx (unknown)". Renderers stay one file read: the sh scripts start no node, the CLI opens no store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { copyFileSync, existsSync, readFileSync, rmSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MbxNode } from "../src/node.ts";
import { HUD_LINE_NO_SESSION, HUD_LINE_UNKNOWN, HUD_NAME_UNKNOWN, hudAlivePath, hudDir, hudSessionLinePath, hudSessionNamePath, hudSessionV2Path, writeHud } from "../src/hud.ts";
import { IdentityLeases, _resetEvidenceCacheForTests, inspectLeaseProcess } from "../src/identity-leases.ts";
import { processEvidenceSpawns } from "../src/proc.ts";
import { STATUSLINE_CLIS } from "../src/harness/registry.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "mbx-sl-states-"));
const start = () => inspectLeaseProcess(process.pid).start!;
const bound = (n: MbxNode, name: string, cli: string, sid: string) => {
  n.bindSession({ agent: name, cli, session_id: sid, pid: process.pid, session_key: `k-${sid}` });
  new IdentityLeases(n.store).claim(name, { pid: process.pid, start: start(), keyFp: "aaaa-bbbb-cccc-dddd", cli, sessionId: sid });
};
// An OpenCode conversation whose mailbox another conversation took keeps its binding row: unbound, with a reason (T723).
const lost = (n: MbxNode, sid: string) => {
  n.bindSession({ agent: "lost", cli: "opencode", session_id: sid, pid: process.pid, session_key: "key-lost" });
  new IdentityLeases(n.store).claim("lost", { pid: process.pid, start: start(), keyFp: "ffff-0000-ffff-0000", cli: "opencode", sessionId: "oc-holder" });
};
const UNBOUND_LINE = "mbx unbound: lost held by opencode oc-holder\n";

test("AC2: writeHud writes .line and .name for an unbound row, and unknown when its snapshot cannot be built", (t) => {
  const h = tmp(), n = new MbxNode(h, { host: "alpha" });
  t.after(() => { n.close(); rmSync(h, { recursive: true, force: true }); });
  bound(n, "drum", "claude", "c-1");
  lost(n, "oc-a");
  writeHud(n);
  assert.equal(readFileSync(hudSessionLinePath(h, "opencode", "oc-a"), "utf8"), UNBOUND_LINE);
  assert.equal(readFileSync(hudSessionNamePath(h, "opencode", "oc-a"), "utf8"), "(unbound: lost is held by opencode oc-holder)\n");
  assert.match(readFileSync(hudSessionLinePath(h, "claude", "c-1"), "utf8"), /^mbx drum/);
  // the v2 snapshot fails (here: the device list): the row says unknown, never blank and never another mailbox
  n.peers = () => { throw new Error("peers unavailable"); };
  writeHud(n);
  assert.equal(readFileSync(hudSessionLinePath(h, "opencode", "oc-a"), "utf8"), `${HUD_LINE_NO_SESSION}\n`);
  assert.equal(HUD_LINE_NO_SESSION, "mbx unknown");
  assert.equal(readFileSync(hudSessionNamePath(h, "opencode", "oc-a"), "utf8"), `${HUD_NAME_UNKNOWN}\n`);
  assert.match(readFileSync(hudSessionLinePath(h, "claude", "c-1"), "utf8"), /^mbx drum/, "a bound row keeps its v1 line");
  // the binding goes: both files prune on the next tick
  n.store.db.prepare("DELETE FROM sessions WHERE session_id='oc-a'").run();
  writeHud(n);
  assert.ok(!existsSync(hudSessionLinePath(h, "opencode", "oc-a")) && !existsSync(hudSessionNamePath(h, "opencode", "oc-a")));
});

test("bound and unbound rows reuse the tick's process inventory: rows add no ps spawn", async (t) => {
  // A foreign live process (not this one, whose evidence is free) holds the bound lease, so the inventory has a real pid to read.
  const child = spawn("sleep", ["60"], { stdio: "ignore" });
  const h = tmp(), n = new MbxNode(h, { host: "alpha" });
  t.after(() => { child.kill(); n.close(); rmSync(h, { recursive: true, force: true }); });
  const pid = child.pid!;
  let childStart: string | null = null;
  for (let i = 0; i < 50 && !childStart; i++) { _resetEvidenceCacheForTests(); childStart = inspectLeaseProcess(pid).start; if (!childStart) await delay(20); }
  assert.ok(childStart, "the child's birth time is readable");
  const tick = () => { _resetEvidenceCacheForTests(); const before = processEvidenceSpawns.count; writeHud(n); return processEvidenceSpawns.count - before; };
  n.bindSession({ agent: "drum", cli: "claude", session_id: "c-1", pid, session_key: "k-c-1" });
  new IdentityLeases(n.store).claim("drum", { pid, start: childStart, keyFp: "aaaa-bbbb-cccc-dddd", cli: "claude", sessionId: "c-1" });
  tick(); // warm module-level state
  const one = tick();
  if (process.platform === "darwin") assert.ok(one > 0, "the inventory really reads ps here, so the comparison below is not vacuous");
  // more rows on the same process: a second bound session, and two unbound conversations whose mailbox it holds
  n.bindSession({ agent: "seg", cli: "claude", session_id: "c-2", pid, session_key: "k-c-2" });
  new IdentityLeases(n.store).claim("seg", { pid, start: childStart, keyFp: "aaaa-bbbb-cccc-eeee", cli: "claude", sessionId: "c-2" });
  for (const sid of ["oc-a", "oc-b"]) n.bindSession({ agent: "drum", cli: "opencode", session_id: sid, pid, session_key: "key-lost" });
  const many = tick();
  assert.equal(many, one, `four rows cost what one bound row costs (${one} spawn(s) for the shared inventory)`);
  assert.match(readFileSync(hudSessionLinePath(h, "claude", "c-2"), "utf8"), /^mbx seg/);
  assert.equal(readFileSync(hudSessionLinePath(h, "opencode", "oc-b"), "utf8"), "mbx unbound: drum held by claude c-1\n");
  const v2 = JSON.parse(readFileSync(hudSessionV2Path(h, "claude", "c-1"), "utf8"));
  assert.equal(v2.registration.lease.verified, true, "the bound row's lease is verified from the shared inventory");
});

test("a missing line while the daemon is live renders (unknown), never unbound: bound since the last tick, or a failed row", (t) => {
  const h = tmp(), n = new MbxNode(h, { host: "alpha" });
  t.after(() => { n.close(); rmSync(h, { recursive: true, force: true }); });
  bound(n, "drum", "claude", "c-1");
  writeHud(n);
  bound(n, "seg", "kimi", "k-new"); // bound after the tick: the daemon has not reported it yet
  const env = { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: h, MBX_NO_DESKTOP: "1", MBX_NO_UPDATE_CHECK: "1" };
  const cli = (c: string, sid: string) => spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "statusline", c], { input: JSON.stringify({ session_id: sid }), encoding: "utf8", timeout: 20_000, env }).stdout;
  const sh = (c: string, sid: string) => spawnSync("/bin/sh", [resolve(`skill/scripts/${c}-statusline.sh`)], { input: JSON.stringify({ session_id: sid }), encoding: "utf8", env: { ...process.env, MBX_HOME: h, PATH: "/bin:/usr/bin" } }).stdout;
  assert.equal(cli("kimi", "k-new"), `${HUD_LINE_UNKNOWN}\n`);
  assert.equal(sh("kimi", "k-new"), `${HUD_LINE_UNKNOWN}\n`);
  // a bound row whose step fails this tick writes no files and its old ones prune: still unknown, not unbound
  rmSync(hudSessionLinePath(h, "claude", "c-1"));
  for (const c of ["claude", "agy", "grok"]) assert.equal(sh(c, "c-1"), `${HUD_LINE_UNKNOWN}\n`, c);
  assert.equal(cli("claude", "c-1"), `${HUD_LINE_UNKNOWN}\n`);
  assert.equal(HUD_LINE_UNKNOWN, "mbx (unknown)");
});

const SCRIPTS = new Set(["claude", "kimi", "agy", "grok"]);
for (const cli of STATUSLINE_CLIS.filter((c) => c !== "codex")) {
  test(`AC1: ${cli} renders bound, unbound with its reason, unknown, and (unknown) for a stale or absent daemon`, (t) => {
    const h = tmp(), n = new MbxNode(h, { host: "alpha" });
    t.after(() => { n.close(); rmSync(h, { recursive: true, force: true }); });
    bound(n, "drum", cli, "s-bound");
    n.send({ from: "boss", to: ["drum"], subject: "hey", body: "b" }); // Kimi's line is alert-only: new mail shows it
    lost(n, "s-unbound");
    writeHud(n);
    // the unbound text is the daemon's, whatever the harness; only OpenCode and AGY keep such a row, so copy it
    if (cli !== "opencode") copyFileSync(hudSessionLinePath(h, "opencode", "s-unbound"), hudSessionLinePath(h, cli, "s-unbound"));
    const renderers: [string, (input: string) => string][] = [[`agentmbx statusline ${cli}`, (input) => {
      const r = spawnSync(process.execPath, [resolve("bin/agentmbx.js"), "statusline", cli], { input, encoding: "utf8", timeout: 20_000,
        env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: h, MBX_NO_DESKTOP: "1", MBX_NO_UPDATE_CHECK: "1" } });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    }]];
    if (SCRIPTS.has(cli)) renderers.push([`${cli}-statusline.sh`, (input) => {
      const r = spawnSync("/bin/sh", [resolve(`skill/scripts/${cli}-statusline.sh`)], { input, encoding: "utf8", env: { ...process.env, MBX_HOME: h, PATH: "/bin:/usr/bin" } });
      assert.equal(r.status, 0, r.stderr);
      return r.stdout;
    }]);
    const sid = (id: string) => JSON.stringify({ session_id: id });
    for (const [label, render] of renderers) {
      writeFileSync(hudAlivePath(h), String(Date.now()));
      assert.match(render(sid("s-bound")), /^mbx drum 1↑\n$/, `${label}: bound`);
      assert.equal(render(sid("s-unbound")), UNBOUND_LINE, `${label}: unbound with its reason`);
      assert.equal(render(sid("s-none")), `${HUD_LINE_UNKNOWN}\n`, `${label}: a session the daemon reported nothing for`);
      // Claude alone may fall back to its parent pid's file (here: this test process, bound as drum); where the
      // pid file's birth key differs from ps (Linux kernel ticks) it cannot say, so unknown, never blank
      if (label === "agentmbx statusline claude") assert.match(render("{}"), /^mbx (drum 1↑|unknown)\n$/, `${label}: the pid fallback`);
      else assert.equal(render("{}"), `${HUD_LINE_NO_SESSION}\n`, `${label}: no session id is unknown`);
      writeFileSync(hudAlivePath(h), String(Date.now() - 60_000));
      assert.equal(render(sid("s-bound")), `${HUD_LINE_UNKNOWN}\n`, `${label}: a stale daemon`);
      unlinkSync(hudAlivePath(h));
      assert.equal(render(sid("s-bound")), "mbx (unknown)\n", `${label}: no daemon at all`);
    }
    assert.ok(existsSync(hudDir(h)));
  });
}
