// T1154: Codex has no custom status line and Kimi's would replace its footer, so at rest neither shows its mailbox.
// Inside Orca the pane has a title of its own, apart from the tab's name; the daemon keeps it at "mbx <name> <n>↑".
//
// Who writes: a hook has no tty and the daemon never writes to anyone's terminal, so the only writer is Orca's own CLI
// (`terminal set-pane-title`), run by the daemon once per change, for the pane that the session's own hook named from its
// environment. A plain terminal has no such API and its current title cannot be read back, so nothing is written there:
// hud/<cli>-<session>.name stays the source for it (docs/persona-display.md).
//
// kv holds only addresses and memory, never mailbox state: `pane:<leaf>` is the top-level session whose hook last ran in that pane;
// `pane-title:<leaf>` is the text last settled and the titles this host may have written there. Any other title is the owner's.
import { execFile } from "node:child_process";
import { closeSync, existsSync, globSync, openSync, readFileSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { codexRolloutPath } from "./codex-home.ts";
import { HUD_ALIVE_MAX_MS, HUD_NAME_UNKNOWN, hudAlivePath, type HudTitles } from "./hud.ts";
import type { MbxNode } from "./node.ts";
import { procSeams } from "./proc.ts";

const PANE_CLIS: readonly string[] = ["codex", "kimi"];
/** The Orca whose `terminal show` was checked to report an explicit pane title (`paneTitle`). An older one may not, and then an owner's title would be invisible. */
const ORCA_MIN = [1, 4, 323];
const ORCA_TIMEOUT_MS = 1500, RETRY_MS = 60_000, FORGET_MS = 30 * 24 * 3_600_000;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

interface Pane { cli: string; sid: string; handle: string; orca: string; data: string | null; at: number }
/** `dirty`: a write was started and its result is not known yet, so `seen` cannot be trusted until the title is read back. */
interface Written { seen: string; ours: string[]; dirty?: boolean }
type OrcaReply = { ok?: boolean; error?: { code?: string }; result?: { terminal?: { leafId?: string; paneTitle?: string } } } | null;

const parse = <T>(v: string | undefined): T | null => { try { return v ? JSON.parse(v) as T : null; } catch { return null; } };
const written = (node: MbxNode, leaf: string): Written => parse<Written>(node.store.get(`pane-title:${leaf}`)) ?? { seen: "", ours: [] };

function orcaSupported(version: string | undefined): boolean {
  const v = /^(\d+)\.(\d+)\.(\d+)/.exec(version ?? "")?.slice(1).map(Number);
  if (!v) return false;
  for (let i = 0; i < 3; i++) if (v[i] !== ORCA_MIN[i]) return v[i]! > ORCA_MIN[i]!;
  return true;
}

/** Which program a command line runs, by its executable only: Codex's arguments carry paths and text that name other CLIs. */
function program(args: string): { name: string; script: boolean } {
  const [exe = "", script = ""] = args.split(" ").map(a => basename(a)), viaNode = exe === "node" || exe === "bun";
  return { name: (viaNode ? script.replace(/\.[cm]?js$/, "") : exe).replace(/^kimi-code$/, "kimi"), script: viaNode };
}

/**
 * Is `pid` the program in the foreground of a terminal that Orca itself hosts? The environment alone does not say so: a harness
 * started by another agent's tool, or inside tmux, inherits the outer pane's ids. So the provider (or its npm launcher
 * right above it) must lead its terminal's foreground process group, and the first ancestor off that terminal must be Orca.
 */
export function foregroundInOrca(cli: string, pid: number): boolean {
  let listing: string;
  try {
    listing = procSeams.ps(["-A", "-ww", "-o", "pid=,ppid=,pgid=,tpgid=,tty=,args="],
      { timeout: 1000, stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, LC_ALL: "C" } });
  } catch { return false; }
  const table = new Map<number, { ppid: number; pgid: number; tpgid: number; tty: string; args: string }>();
  for (const line of listing.split("\n")) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(-?\d+)\s+(\S+)\s+(.+)$/.exec(line);
    if (m) table.set(Number(m[1]), { ppid: Number(m[2]), pgid: Number(m[3]), tpgid: Number(m[4]), tty: m[5]!, args: m[6]! });
  }
  const p = table.get(pid);
  if (!p || /^\?+$/.test(p.tty) || p.pgid !== p.tpgid) return false;
  const self = program(p.args);
  if (self.name !== cli) return false;
  if (p.pgid !== pid) { // an npm install: `node …/codex` leads and the real binary is its child
    const leader = p.ppid === p.pgid ? table.get(p.pgid) : undefined;
    const above = leader && program(leader.args);
    if (self.script || !above?.script || above.name !== cli) return false;
  }
  let up = table.get(p.ppid);
  for (let i = 0; up && up.tty === p.tty && i < 16; i++) up = table.get(up.ppid);
  return !!up && /^\?+$/.test(up.tty) && /^\/.*\/orca-terminal-host(?: |$)/.test(up.args);
}

/**
 * Did the user open this conversation in the harness's own TUI? Subagent threads run hooks in the same process with their own
 * session id, so the process cannot say; the harness's own record of the conversation can. No readable record: no proof.
 */
function topLevel(cli: string, sid: string, env: NodeJS.ProcessEnv): boolean {
  if (!/^[\w-]{1,128}$/.test(sid)) return false;
  try {
    if (cli === "kimi") { // Kimi subagents share the session id of their conversation
      const root = join(env.KIMI_CODE_HOME || join(homedir(), ".kimi-code"), "sessions"), found = globSync(`*/${sid}/state.json`, { cwd: root });
      const s = found.length === 1 ? JSON.parse(readFileSync(join(root, found[0]!), "utf8")) as { id?: unknown; clientKind?: unknown } : null;
      return s?.id === sid && s.clientKind === "cli";
    }
    const path = codexRolloutPath(env.CODEX_HOME || join(homedir(), ".codex"), sid);
    if (!path) return false;
    const fd = openSync(path, "r"), head = Buffer.alloc(1 << 18);
    try {
      const line = head.toString("utf8", 0, readSync(fd, head, 0, head.length, 0)).split("\n", 1)[0]!;
      const meta = (JSON.parse(line) as { payload?: { id?: unknown; session_id?: unknown; source?: unknown } }).payload;
      return meta?.id === sid && meta.session_id === sid && meta.source === "cli";
    } finally { closeSync(fd); }
  } catch { return false; }
}

/**
 * From the session's own hook: remember which Orca pane it runs in. A later top-level conversation in the pane replaces the one
 * before it; without that proof the old record stays. True when the pane's record is this session.
 */
export function recordPane(node: MbxNode, cli: string, sid: string, env: NodeJS.ProcessEnv = process.env, pid = process.ppid): boolean {
  if (!PANE_CLIS.includes(cli)) return false;
  const handle = env.ORCA_TERMINAL_HANDLE ?? "", leaf = env.ORCA_PANE_KEY?.split(":")[1] ?? "", bin = env.ORCA_CLI_BIN_DIR ?? "";
  if (!/^term_[0-9a-f-]{36}$/i.test(handle) || !UUID.test(leaf) || !isAbsolute(bin) || !orcaSupported(env.ORCA_APP_VERSION)) return false;
  if (env.ORCA_ENVIRONMENT || env.ORCA_PAIRING_CODE) return false; // the handle belongs to another machine's Orca
  const orca = join(bin, "orca"), data = env.ORCA_USER_DATA_PATH || null;
  const prior = parse<Pane>(node.store.get(`pane:${leaf}`));
  if (prior?.cli === cli && prior.sid === sid && prior.handle === handle && prior.orca === orca && prior.data === data) return true;
  if (!existsSync(orca) || !topLevel(cli, sid, env) || !foregroundInOrca(cli, pid)) return false;
  node.store.set(`pane:${leaf}`, JSON.stringify({ cli, sid, handle, orca, data, at: Date.now() } satisfies Pane));
  return true;
}

const orcaCall = (p: Pane, verb: string, ...args: string[]): Promise<OrcaReply> => new Promise((resolve) =>
  execFile(p.orca, ["terminal", verb, "--terminal", p.handle, ...args, "--json"], { timeout: ORCA_TIMEOUT_MS, killSignal: "SIGKILL", encoding: "utf8",
    env: { HOME: homedir(), PATH: "/usr/bin:/bin", ...(p.data ? { ORCA_USER_DATA_PATH: p.data } : {}) } },
  (_error, out) => resolve(parse<NonNullable<OrcaReply>>(out)))); // a refusal exits 1 and still prints its JSON

/** `"pane_title": false` in config.json turns titles off and clears ours; read per pass, so no restart. */
function enabled(home: string): boolean {
  try { return (JSON.parse(readFileSync(join(home, "config.json"), "utf8")) as { pane_title?: unknown }).pane_title !== false; } catch { return true; }
}

const running = new WeakSet<MbxNode>();
const retries = new WeakMap<MbxNode, Map<string, number>>();

/**
 * Bring each recorded pane's title to its session's text from this tick (writeHud's result). No text (released, exited, pid
 * reused, or turned off) clears our title; null (this tick could not tell) leaves it. An unchanged text spawns nothing.
 */
export async function paneTitlePass(node: MbxNode, titles: HudTitles, only?: string, now = Date.now()): Promise<void> {
  if (running.has(node)) return;
  const rows = node.store.db.prepare("SELECT k,v FROM kv WHERE k >= 'pane:' AND k < 'pane;'").all() as { k: string; v: string }[];
  if (!rows.length) return;
  running.add(node);
  const retryAt = retries.get(node) ?? new Map<string, number>();
  retries.set(node, retryAt);
  try {
    const on = enabled(node.home);
    for (const { k, v } of rows) {
      const leaf = k.slice(5), key = `pane-title:${leaf}`, p = parse<Pane>(v);
      if (!p || (only && leaf !== only) || (retryAt.get(leaf) ?? 0) > now) continue;
      const forget = () => node.store.db.prepare("DELETE FROM kv WHERE k IN (?,?)").run(k, key);
      const save = (w: Written) => node.store.set(key, JSON.stringify(w));
      const title = on ? titles.get(`${p.cli}-${p.sid}`) : undefined;
      if (title === null) continue;
      const want = title ?? "", was = written(node, leaf);
      if (was.seen === want && !was.dirty) { if (!want && now - p.at > FORGET_MS) forget(); continue; }
      const shown = await orcaCall(p, "show");
      const terminal = shown?.ok ? shown.result?.terminal : undefined;
      if (!terminal) {
        if (shown?.error?.code === "terminal_handle_stale") forget(); else retryAt.set(leaf, now + RETRY_MS);
        continue;
      }
      if (terminal.leafId !== leaf) { forget(); continue; }
      if (node.store.get(k) !== v) continue; // another session took the pane meanwhile: its own text next tick
      const current = terminal.paneTitle?.trim() ?? "";
      // Not ours: the owner (or another program) named this pane. Leave it, and look again only when our text changes.
      if (current && !was.ours.includes(current)) { save({ seen: want, ours: [] }); continue; }
      if (current !== want) {
        save({ seen: was.seen, ours: [...new Set([...was.ours, want])].filter(Boolean), dirty: true }); // before the write: if its answer is lost, the title is still known as ours and read back
        if (!(await orcaCall(p, "set-pane-title", "--title", want))?.ok) { retryAt.set(leaf, now + RETRY_MS); continue; }
      }
      save({ seen: want, ours: want ? [want] : [] });
      retryAt.delete(leaf);
    }
  } finally { running.delete(node); }
}

/** From the session's own hook: with the daemon down nobody updates the title, so ours says the state is unknown. The next daemon tick corrects it. */
export async function markStalePane(node: MbxNode, cli: string, sid: string, env: NodeJS.ProcessEnv = process.env, now = Date.now()): Promise<void> {
  const leaf = env.ORCA_PANE_KEY?.split(":")[1], p = parse<Pane>(node.store.get(`pane:${leaf}`));
  if (!leaf || p?.cli !== cli || p.sid !== sid || p.handle !== env.ORCA_TERMINAL_HANDLE || !written(node, leaf).ours.length) return;
  let alive = 0; try { alive = Number(readFileSync(hudAlivePath(node.home), "utf8")); } catch { /* no heartbeat */ }
  if (now - alive > HUD_ALIVE_MAX_MS) await paneTitlePass(node, new Map([[`${cli}-${sid}`, `mbx ${HUD_NAME_UNKNOWN}`]]), leaf, now);
}
