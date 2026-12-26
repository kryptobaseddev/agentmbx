// T1083: every statusline shows one of three states, never blank: the bound persona, "unbound: <reason>", or unknown.
// The daemon writes .line and .name for unbound and unknown rows as well as bound ones, and a stale or absent
// daemon renders "mbx (unknown)". Renderers stay one file read: the sh scripts start no node, the CLI opens no store.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, readFileSync, rmSync, mkdtempSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MbxNode } from "../src/node.ts";
import { HUD_LINE_DAEMON_DOWN, HUD_LINE_NO_BINDING, HUD_LINE_NO_SESSION, HUD_NAME_UNKNOWN, hudAlivePath, hudDir, hudSessionLinePath, hudSessionNamePath, writeHud } from "../src/hud.ts";
import { IdentityLeases, inspectLeaseProcess } from "../src/identity-leases.ts";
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

test("unbound rows reuse the tick's process inventory: no ps spawn per tick", (t) => {
  const h = tmp(), n = new MbxNode(h, { host: "alpha" });
  t.after(() => { n.close(); rmSync(h, { recursive: true, force: true }); });
  lost(n, "oc-a");
  n.bindSession({ agent: "lost", cli: "opencode", session_id: "oc-b", pid: process.pid, session_key: "key-lost" });
  writeHud(n); // warm: the first tick may read this process's own evidence once
  const before = processEvidenceSpawns.count;
  for (let i = 0; i < 5; i++) writeHud(n, Date.now());
  assert.equal(processEvidenceSpawns.count - before, 0, "five ticks over unbound rows spawn no ps");
  assert.equal(readFileSync(hudSessionLinePath(h, "opencode", "oc-b"), "utf8"), UNBOUND_LINE);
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
      assert.equal(render(sid("s-none")), `${HUD_LINE_NO_BINDING}\n`, `${label}: a session with no binding`);
      // Claude alone may fall back to its parent pid's file (here: this test process, bound as drum); where the
      // pid file's birth key differs from ps (Linux kernel ticks) it cannot say, so unknown, never blank
      if (label === "agentmbx statusline claude") assert.match(render("{}"), /^mbx (drum 1↑|unknown)\n$/, `${label}: the pid fallback`);
      else assert.equal(render("{}"), `${HUD_LINE_NO_SESSION}\n`, `${label}: no session id is unknown`);
      writeFileSync(hudAlivePath(h), String(Date.now() - 60_000));
      assert.equal(render(sid("s-bound")), `${HUD_LINE_DAEMON_DOWN}\n`, `${label}: a stale daemon`);
      unlinkSync(hudAlivePath(h));
      assert.equal(render(sid("s-bound")), "mbx (unknown)\n", `${label}: no daemon at all`);
    }
    assert.equal(HUD_LINE_NO_BINDING, "mbx unbound: no persona");
    assert.ok(existsSync(hudDir(h)));
  });
}
