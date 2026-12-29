// T1154: a Codex or Kimi session at rest shows its mailbox name and unread count in its Orca pane title. A fake `orca` holds
// one pane and logs each call, so "written only on change" and "the owner's title stays" are observed at the CLI itself.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hudAlivePath, writeHud } from "../src/hud.ts";
import { IdentityLeases, inspectLeaseProcess } from "../src/identity-leases.ts";
import { MbxNode } from "../src/node.ts";
import { foregroundInOrca, markStalePane, paneTitlePass, recordPane } from "../src/pane-title.ts";
import { procSeams } from "../src/proc.ts";

const LEAF = "9bb344af-54e6-43eb-a588-1c7d40b39d71", TAB = "c1b8f9d8-29f7-46af-a5f3-a485a30f8345";
const S1 = "01a2af21-ade0-72e2-8c40-b51ed1bc34e0", S2 = "01a2af36-2f14-7e22-9fb6-b273b90ec655";
const HANDLE = "term_874bead7-6d88-4692-900d-0194f05c3a86";
const HOST = "50 1 50 0 ?? /Users/k/Library/Application Support/orca/daemon-host/Orca Agents.app/Contents/Resources/daemon/bin/orca-terminal-host --listen /x";
const inPane = (args: string) => [HOST, "60 50 60 99 ttys002 /usr/bin/login", "61 60 61 99 ttys002 -/bin/zsh", `99 61 99 99 ttys002 ${args}`].join("\n");
const withPs = <T>(listing: string, fn: () => T): T => { const real = procSeams.ps; procSeams.ps = () => listing; try { return fn(); } finally { procSeams.ps = real; } };

function setup(t: TestContext) {
  const h = mkdtempSync(join(tmpdir(), "mbx-pane-")), n = new MbxNode(h, { host: "alpha" }), bin = join(h, "bin");
  t.after(() => { n.close(); rmSync(h, { recursive: true, force: true }); });
  mkdirSync(bin);
  // terminal <verb> --terminal <handle> [--title <text>] --json
  writeFileSync(join(bin, "orca"), `#!/bin/sh
d="$(dirname "$0")"; echo "$2" >> "$d/calls"
[ -e "$d/stale" ] && { echo '{"ok":false,"error":{"code":"terminal_handle_stale"}}'; exit 1; }
[ -e "$d/hang-$4" ] && { trap '' TERM; sleep 3; exit 0; }
[ "$2" = set-pane-title ] && { printf %s "$6" > "$d/title"; [ -e "$d/lost" ] && exit 1; echo '{"ok":true}'; exit 0; }
leaf="$(cat "$d/leaf-$4" 2>/dev/null || echo ${LEAF})"
title="$(cat "$d/title" 2>/dev/null)"
[ -n "$title" ] && title=",\\"paneTitle\\":\\"$title\\""
echo "{\\"ok\\":true,\\"result\\":{\\"terminal\\":{\\"leafId\\":\\"$leaf\\"$title}}}"
`);
  chmodSync(join(bin, "orca"), 0o755);
  const env = { ORCA_TERMINAL_HANDLE: HANDLE, ORCA_PANE_KEY: `${TAB}:${LEAF}`, ORCA_CLI_BIN_DIR: bin, ORCA_APP_VERSION: "1.4.323", CODEX_HOME: join(h, "codex"), KIMI_CODE_HOME: join(h, "kimi") };
  // what Codex and Kimi themselves write about a conversation; the default is one the user opened in the TUI
  const evidence = (cli: string, sid: string, over: object = {}) => {
    const dir = cli === "codex" ? join(h, "codex/sessions/2026/12/28") : join(h, "kimi/sessions/wd_x", sid);
    mkdirSync(dir, { recursive: true });
    if (cli === "codex") writeFileSync(join(dir, `rollout-2026-12-28T00-00-00-${sid}.jsonl`), JSON.stringify({ type: "session_meta", payload: { id: sid, session_id: sid, source: "cli", originator: "codex-tui", ...over } }) + "\n{}\n");
    else writeFileSync(join(dir, "state.json"), JSON.stringify({ id: sid, clientKind: "cli", agents: { main: { type: "main" } }, ...over }));
  };
  for (const cli of ["codex", "kimi"]) for (const sid of [S1, S2]) evidence(cli, sid);
  const read = (f: string) => { try { return readFileSync(join(bin, f), "utf8"); } catch { return ""; } };
  const bind = (agent: string, cli: string, sid: string) => {
    n.bindSession({ agent, cli, session_id: sid, pid: process.pid, session_key: `k-${sid}` });
    return new IdentityLeases(n.store).claim(agent, { pid: process.pid, start: inspectLeaseProcess(process.pid).start!, keyFp: "aaaa-bbbb-cccc-dddd", cli, sessionId: sid });
  };
  return { h, n, bin, env, bind, evidence, pane: () => JSON.parse(n.store.get(`pane:${LEAF}`) ?? "null")?.sid as string | undefined, title: () => read("title"), calls: () => read("calls").split("\n").filter(Boolean).length,
    own: (text: string) => writeFileSync(join(bin, "title"), text),
    record: (cli: string, sid: string, e: NodeJS.ProcessEnv = env) => withPs(inPane(cli), () => recordPane(n, cli, sid, e, 99)),
    tick: () => paneTitlePass(n, writeHud(n)),
    release: (agent: string, sid: string, token: string) => { new IdentityLeases(n.store).release(agent, token); n.store.db.prepare("DELETE FROM sessions WHERE session_id=?").run(sid); } };
}

for (const cli of ["codex", "kimi"]) test(`${cli}: the pane title shows the name and unread count, changes only with them, and clears on release`, async (t) => {
  const p = setup(t), lease = p.bind("drum", cli, S1);
  p.record(cli, S1);
  await p.tick();
  assert.equal(p.title(), "mbx drum", "shown at rest, with no new mail");
  const calls = p.calls();
  await p.tick(); await p.tick();
  assert.equal(p.calls(), calls, "an unchanged title starts no process");
  p.n.send({ from: "boss", to: ["drum"], subject: "one", body: "b" });
  await p.tick();
  assert.equal(p.title(), "mbx drum 1↑");
  p.release("drum", S1, lease.token);
  await p.tick();
  assert.equal(p.title(), "", "released: cleared");
  p.bind("seg", cli, S1);
  await p.tick();
  assert.equal(p.title(), "mbx seg", "the same session under another mailbox");
});

test("a title the owner set is never overwritten or cleared", async (t) => {
  const p = setup(t);
  p.own("Axiom-Lead");
  const lease = p.bind("drum", "codex", S1);
  p.record("codex", S1);
  await p.tick();
  assert.equal(p.title(), "Axiom-Lead", "set before ours");
  p.own("");
  p.n.send({ from: "boss", to: ["drum"], subject: "one", body: "b" });
  await p.tick();
  assert.equal(p.title(), "mbx drum 1↑", "a free slot is used at the next change");
  p.own("My tab");
  p.release("drum", S1, lease.token);
  await p.tick();
  assert.equal(p.title(), "My tab", "set over ours: release leaves it");
});

test("the pane follows the session whose hook last ran there; a step that cannot tell leaves the title", async (t) => {
  const p = setup(t);
  p.bind("drum", "codex", S1);
  p.record("codex", S1);
  await p.tick();
  await paneTitlePass(p.n, new Map([[`codex-${S1}`, null]]));
  assert.equal(p.title(), "mbx drum");
  p.record("codex", S2); // /new in the same process: the old thread keeps its binding, the pane shows the new thread
  await p.tick();
  assert.equal(p.title(), "", "never the previous conversation's mailbox");
});

test("pane_title: false clears ours and stops; a stale handle is forgotten", async (t) => {
  const p = setup(t), cfg = join(p.h, "config.json"), config = JSON.parse(readFileSync(cfg, "utf8"));
  p.bind("drum", "kimi", S1);
  p.record("kimi", S1);
  await p.tick();
  writeFileSync(cfg, JSON.stringify({ ...config, pane_title: false }));
  await p.tick();
  assert.equal(p.title(), "");
  const calls = p.calls();
  p.n.send({ from: "boss", to: ["drum"], subject: "one", body: "b" });
  await p.tick();
  assert.equal(p.calls(), calls, "off: no process");
  writeFileSync(cfg, JSON.stringify(config));
  writeFileSync(join(p.bin, "stale"), "");
  await p.tick();
  assert.equal(p.n.store.get(`pane:${LEAF}`), undefined);
});

test("with the daemon down, the session's next hook marks our title unknown; the next tick corrects it", async (t) => {
  const p = setup(t);
  p.bind("drum", "codex", S1);
  p.record("codex", S1);
  await p.tick();
  await markStalePane(p.n, "codex", S1, p.env);
  assert.equal(p.title(), "mbx drum", "a live daemon keeps it");
  writeFileSync(hudAlivePath(p.h), "1");
  await markStalePane(p.n, "codex", S1, p.env);
  assert.equal(p.title(), "mbx (unknown)");
  await p.tick();
  assert.equal(p.title(), "mbx drum");
});

test("only the foreground harness of an Orca pane names it: nested, tmux, background, remote, old Orca and other CLIs do not", (t) => {
  const p = setup(t);
  const ok = (listing: string, pid = 99) => withPs(listing, () => foregroundInOrca("codex", pid));
  assert.ok(ok(inPane("codex")));
  assert.ok(ok(inPane("node /opt/homebrew/bin/codex") + "\n100 99 99 99 ttys002 /opt/vendor/codex", 100), "npm launcher above the binary");
  assert.ok(!ok(inPane("claude")), "the foreground program is another CLI");
  assert.ok(!ok(inPane("codex") + "\n100 99 99 99 ttys002 /bin/sh child", 100), "a child of Codex that is not Codex");
  assert.ok(!ok(inPane("codex") + "\n100 99 99 99 ttys002 codex exec", 100), "a Codex started by Codex itself, not by its npm launcher");
  assert.ok(!ok(inPane("claude") + "\n100 99 100 99 ttys002 codex exec", 100), "a background job of another harness");
  assert.ok(!ok(inPane("claude") + "\n100 99 99 99 ttys002 codex exec", 100), "another harness's own process group");
  assert.ok(!ok(inPane("claude") + "\n100 99 100 100 ttys009 codex", 100), "a nested terminal");
  assert.ok(!ok(inPane("claude") + "\n100 99 100 0 ?? codex app-server", 100), "no terminal");
  assert.ok(!ok("70 1 70 0 ?? tmux new -s orca\n71 70 71 99 ttys009 -zsh\n99 71 99 99 ttys009 codex"), "tmux keeps the pane ids it was started with");
  assert.ok(!ok(""));
  const none = () => assert.equal(p.n.store.get(`pane:${LEAF}`), undefined);
  p.record("claude", S1); none();
  p.record("codex", S1, { ...p.env, ORCA_APP_VERSION: "1.4.322" }); none();
  p.record("codex", S1, { ...p.env, ORCA_ENVIRONMENT: "box" }); none();
  p.record("codex", S1, {}); none();
  assert.ok(!existsSync(join(p.bin, "calls")), "a hook that names no pane runs nothing");
});

test("another session id under the same process replaces the record only with proof that it is the top-level conversation", (t) => {
  const p = setup(t);
  p.record("codex", S1);
  for (const over of [{ session_id: S1, source: { subagent: { thread_spawn: {} } } }, { source: "exec", originator: "codex_exec" }, { id: S1 }]) {
    p.evidence("codex", S2, over);
    p.record("codex", S2);
    assert.equal(p.pane(), S1, JSON.stringify(over));
  }
  rmSync(join(p.h, "codex"), { recursive: true });
  p.record("codex", S2);
  assert.equal(p.pane(), S1, "no rollout: no proof");
  p.evidence("codex", S2);
  p.record("codex", S2);
  assert.equal(p.pane(), S2, "/new in the TUI");
  p.evidence("kimi", S1, { clientKind: "web" });
  p.record("kimi", S1);
  assert.equal(p.pane(), S2, "a hosted Kimi conversation");
  p.evidence("kimi", S1);
  p.record("kimi", S1);
  assert.equal(p.pane(), S1);
});

test("with the daemon down, a nested session's hook leaves the parent's title alone", async (t) => {
  const p = setup(t);
  p.bind("drum", "codex", S1);
  p.record("codex", S1);
  await p.tick();
  writeFileSync(hudAlivePath(p.h), "1");
  await markStalePane(p.n, "codex", S2, p.env);
  await markStalePane(p.n, "kimi", S1, p.env);
  await markStalePane(p.n, "codex", S1, { ...p.env, ORCA_TERMINAL_HANDLE: HANDLE.replace("874b", "0000") });
  assert.equal(p.title(), "mbx drum");
});

for (const off of [false, true]) test(`a title written without an answer is cleared after ${off ? "pane_title: false" : "release"}`, async (t) => {
  const p = setup(t), cfg = join(p.h, "config.json"), lease = p.bind("drum", "codex", S1);
  p.record("codex", S1);
  writeFileSync(join(p.bin, "lost"), "");
  await p.tick();
  assert.equal(p.title(), "mbx drum", "applied, but the answer was lost");
  rmSync(join(p.bin, "lost"));
  if (off) writeFileSync(cfg, JSON.stringify({ ...JSON.parse(readFileSync(cfg, "utf8")), pane_title: false }));
  else p.release("drum", S1, lease.token);
  await paneTitlePass(p.n, writeHud(p.n), undefined, Date.now() + 61_000);
  assert.equal(p.title(), "");
  const calls = p.calls();
  await paneTitlePass(p.n, writeHud(p.n), undefined, Date.now() + 122_000);
  assert.equal(p.calls(), calls, "read back once, then quiet");
});

test("an orca that ignores SIGTERM is cut off at the limit, and the next pane still gets its title", async (t) => {
  const p = setup(t), leaf = LEAF.replace("9bb3", "abb3"), handle = HANDLE.replace("874b", "1111");
  p.bind("drum", "codex", S1); p.bind("seg", "codex", S2);
  p.record("codex", S1);
  p.record("codex", S2, { ...p.env, ORCA_TERMINAL_HANDLE: handle, ORCA_PANE_KEY: `${TAB}:${leaf}` });
  writeFileSync(join(p.bin, `hang-${HANDLE}`), ""); // its own child keeps the output pipe open for 3 s, too
  writeFileSync(join(p.bin, `leaf-${handle}`), leaf);
  const started = Date.now();
  await p.tick();
  assert.equal(p.title(), "mbx seg");
  assert.ok(Date.now() - started < 2_500, `took ${Date.now() - started} ms`);
});
