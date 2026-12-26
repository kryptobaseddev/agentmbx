// T1046: every harness shows its session's mailbox name from the daemon's snapshot. The daemon writes
// hud/<cli>-<sid>.name (the bare name) beside the v1/v2 snapshots, so a speed-sensitive custom status line
// reads it with a shell `read` and no process spawn; setup installs each harness's display, or offers the
// nearest substitute where the harness has none (Codex).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { MbxNode } from "../src/node.ts";
import { HUD_NAME_UNKNOWN, hudNameText, hudSessionNamePath, hudSessionV2Path, writeHud } from "../src/hud.ts";
import { IdentityLeases, inspectLeaseProcess } from "../src/identity-leases.ts";
import { runSetup, type SetupCtx } from "../src/setup.ts";

const tmp = () => mkdtempSync(join(tmpdir(), "mbx-persona-"));
const bind = (n: MbxNode, name: string, cli: string, sid: string) => {
  n.bindSession({ agent: name, cli, session_id: sid, pid: process.pid, session_key: `k-${sid}` });
  return new IdentityLeases(n.store).claim(name, { pid: process.pid, start: inspectLeaseProcess(process.pid).start!, keyFp: "aaaa-bbbb-cccc-dddd", cli, sessionId: sid });
};
// The documented snippet: bash 3.2 compatible, builtins only (read is a builtin: no fork, no exec).
const SNIPPET = 'IFS= read -r mbx_name 2>/dev/null < "${MBX_HOME:-$HOME/.local/share/agentmbx}/hud/claude-$mbx_session.name" && printf "mbx %s" "$mbx_name"';
const render = (home: string, sid: string, cli = "claude") =>
  execFileSync("bash", ["-c", `mbx_session=${sid}; ${SNIPPET.replace("hud/claude-", `hud/${cli}-`)}; true`], { env: { ...process.env, MBX_HOME: home }, encoding: "utf8" });

test("the daemon writes the session's mailbox name file on claim, rewrites it on a new claim, removes it on release, and it renders", (t) => {
  const h = tmp(), n = new MbxNode(h, { host: "alpha" });
  t.after(() => { n.close(); rmSync(h, { recursive: true, force: true }); });
  const lease = bind(n, "drum", "claude", "sess-name-1");
  writeHud(n);
  const p = hudSessionNamePath(h, "claude", "sess-name-1");
  assert.equal(readFileSync(p, "utf8"), "drum\n");
  assert.equal(statSync(p).mode & 0o777, 0o600, "private like every hud file");
  const v2 = JSON.parse(readFileSync(hudSessionV2Path(h, "claude", "sess-name-1"), "utf8"));
  assert.equal(v2.identity.name, "drum", "the name file agrees with the mbx.status/v2 snapshot");
  assert.equal(render(h, "sess-name-1"), "mbx drum");
  assert.equal(render(h, "no-such-session"), "", "an unbound session renders nothing");

  // release (the real release deletes the binding row), then the same session claims another mailbox
  new IdentityLeases(n.store).release("drum", lease.token);
  n.store.db.prepare("DELETE FROM sessions WHERE session_id='sess-name-1'").run();
  writeHud(n);
  assert.ok(!existsSync(p), "release removes the name file on the next tick");
  assert.equal(render(h, "sess-name-1"), "");
  bind(n, "seg", "claude", "sess-name-1");
  writeHud(n);
  assert.equal(readFileSync(p, "utf8"), "seg\n", "a new claim rewrites it");
  assert.equal(render(h, "sess-name-1"), "mbx seg");
});

test("AGY's installed statusline script shows the mailbox name from the daemon-written line", (t) => {
  const h = tmp(), n = new MbxNode(h, { host: "alpha" });
  t.after(() => { n.close(); rmSync(h, { recursive: true, force: true }); });
  const sid = "8f14bc5a-ccf7-4285-9fb1-847ee6d4fce2";
  bind(n, "drum", "agy", sid);
  writeHud(n);
  const script = fileURLToPath(new URL("../skill/scripts/agy-statusline.sh", import.meta.url));
  const out = execFileSync("sh", [script], { input: JSON.stringify({ session_id: sid }), env: { ...process.env, MBX_HOME: h }, encoding: "utf8" });
  assert.match(out, /^mbx drum\b/);
  assert.equal(readFileSync(hudSessionNamePath(h, "agy", sid), "utf8"), "drum\n");
});

test("setup installs each harness's mailbox display, and offers Codex's substitute", () => {
  const home = tmp();
  try {
    const bins = new Set(["claude", "codex", "kimi", "agy", "opencode"]);
    const ctx: SetupCtx = { home, cmd: ["/usr/local/bin/agentmbx"], which: (b) => (bins.has(b) ? `/usr/local/bin/${b}` : null), useClis: false };
    const rows = runSetup(ctx, { mode: "install", only: ["claude", "codex", "kimi", "agy", "opencode"], stamp: "P1" });
    const added = (cli: string, kind: RegExp) => rows.some((r) => r.cli === cli && kind.test(r.item) && r.action === "added");
    assert.ok(added("claude", /^statusLine/), JSON.stringify(rows));
    assert.ok(added("kimi", /^\[status_line\]/), JSON.stringify(rows));
    assert.ok(added("agy", /^statusLine/), JSON.stringify(rows));
    assert.ok(added("opencode", /tui\.json plugin registration/), JSON.stringify(rows));
    const codex = rows.find((r) => r.cli === "codex" && r.item === "display");
    assert.equal(codex?.action, "manual");
    assert.match(codex!.note!, /openai\/codex#17827/);
    assert.match(codex!.note!, /codex-<thread id>\.name/);
    // a second install changes nothing and repeats no offer
    const again = runSetup(ctx, { mode: "install", only: ["claude", "codex", "kimi", "agy", "opencode"], stamp: "P2" });
    assert.deepEqual(again.filter((r) => r.action !== "unchanged" && r.action !== "skipped" && r.cli !== "skill"), []);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("the persona line has three states from the v2 snapshot: bound, unbound with its reason, unknown", (t) => {
  // pure: v2 `mailbox` wins when present (T1065/T1066), else identity.name; unknown is never called unbound
  assert.equal(hudNameText({ identity: { name: "drum", state: "bound" } }), "drum");
  assert.equal(hudNameText({ identity: { name: "drum", state: "bound" }, mailbox: "drum-mbx" }), "drum-mbx");
  assert.equal(hudNameText({ identity: { name: null, state: "unbound" } }), "(unbound: no identity)");
  assert.equal(hudNameText({ identity: { name: null, state: "unbound", lost_to: { name: "drum", cli: "opencode", session: "oc-b" } } }),
    "(unbound: drum is held by opencode oc-b)");
  assert.equal(hudNameText({ identity: { name: null, state: "ambiguous" } }), HUD_NAME_UNKNOWN);
  assert.equal(hudNameText({ identity: { name: null, state: "unknown" } }), HUD_NAME_UNKNOWN);
  assert.equal(hudNameText({ identity: { name: null, state: "bound" } }), HUD_NAME_UNKNOWN);

  // written by the daemon: a conversation whose mailbox another holder took gets its unbound reason
  const h = tmp(), n = new MbxNode(h, { host: "alpha" });
  t.after(() => { n.close(); rmSync(h, { recursive: true, force: true }); });
  n.bindSession({ agent: "drum", cli: "opencode", session_id: "oc-a", pid: process.pid, session_key: "key-a" });
  new IdentityLeases(n.store).claim("drum", { pid: process.pid, start: inspectLeaseProcess(process.pid).start!, keyFp: "ffff-0000-ffff-0000", cli: "opencode", sessionId: "oc-b" });
  writeHud(n);
  assert.equal(readFileSync(hudSessionNamePath(h, "opencode", "oc-a"), "utf8"), "(unbound: drum is held by opencode oc-b)\n");
  assert.equal(render(h, "oc-a", "opencode"), "mbx (unbound: drum is held by opencode oc-b)");
  // and the renderer passes an unknown line through as unknown
  writeFileSync(hudSessionNamePath(h, "opencode", "oc-x"), `${HUD_NAME_UNKNOWN}\n`);
  assert.equal(render(h, "oc-x", "opencode"), "mbx (unknown)");
});
