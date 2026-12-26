// T930: an in-process MCP server (started before the relay existed, or while the daemon was down) moves onto the daemon's
// relay at an idle point: it execs the launcher's relay shim with the same pid and stdio, and the daemon-hosted server takes
// the session over with the re-exec env (identity, provider, detached names). Anything that would stop it is recorded per
// pid in <home>/mcp-handover/<pid>.json, so doctor can say why a session still runs in-process.
import { accessSync, constants, mkdirSync, readdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createConnection } from "node:net";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { activeLauncher } from "./launcher.ts";
import { inspectLeaseProcess } from "./identity-leases.ts";

/** Set on the exec into the shim; seen again by an in-process server, it means the shim fell back to in-process. */
export const HANDOVER_AT_ENV = "MBX_MCP_HANDOVER_AT";
/** The shim's answer from the daemon when its first registration failed (written by the launcher). */
export const RELAY_REFUSED_ENV = "MBX_MCP_RELAY_REFUSED";
const RETRY_AFTER_FALLBACK_MS = 30 * 60_000;
export const DEFAULT_HANDOVER_CHECK_MS = 120_000;
const MIN_HANDOVER_CHECK_MS = 1000, MAX_HANDOVER_CHECK_MS = 2 ** 31 - 1; // setInterval's own limit

/** MBX_MCP_HANDOVER_CHECK_MS: unset, empty or not a number is the default; anything else is clamped to [1 s, 2^31-1 ms]. */
export function handoverCheckMs(value: string | undefined): number {
  const n = value === undefined || value.trim() === "" ? NaN : Number(value);
  return Number.isNaN(n) ? DEFAULT_HANDOVER_CHECK_MS : Math.min(MAX_HANDOVER_CHECK_MS, Math.max(MIN_HANDOVER_CHECK_MS, Math.floor(n)));
}

/** The launcher's own rule: on by default on macOS, MBX_MCP_RELAY=1 elsewhere, 0 turns it off. */
export const relayEnabled = (env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): boolean =>
  (env.MBX_MCP_RELAY ?? (platform === "darwin" ? "1" : "0")) === "1";

/** The control socket the launcher's shim registers on, from the session's own environment. */
export const shimControlPath = (env: NodeJS.ProcessEnv): string =>
  join(env.MBX_HOME || join(env.HOME || homedir(), ".local/share/agentmbx"), "mcp.sock");

const onPath = (bin: string, env: NodeJS.ProcessEnv): boolean => (env.PATH ?? "").split(delimiter).some((d) => {
  if (!d) return false;
  try { accessSync(join(d, bin), constants.X_OK); return true; } catch { return false; }
});

export type HandoverPlan = { launcher: string } | { blocked: string };

/** Everything that can be decided without the daemon. A blocked plan keeps the server in-process. */
export function handoverPlan(env: NodeJS.ProcessEnv, opts: { platform?: NodeJS.Platform; execve?: boolean; now?: number; launcher?: string | null } = {}): HandoverPlan {
  const platform = opts.platform ?? process.platform, now = opts.now ?? Date.now();
  if (env.MBX_MCP_HANDOVER === "0") return { blocked: "relay handover off (MBX_MCP_HANDOVER=0)" };
  if (!relayEnabled(env, platform)) return { blocked: `relay off (MBX_MCP_RELAY=${env.MBX_MCP_RELAY ?? `unset, off on ${platform}`})` };
  if (!(opts.execve ?? typeof process.execve === "function")) return { blocked: "this Node has no process.execve" };
  const at = Number(env[HANDOVER_AT_ENV]);
  if (Number.isFinite(at) && at > 0 && now - at < RETRY_AFTER_FALLBACK_MS)
    return { blocked: `the relay shim fell back to in-process after a handover at ${new Date(at).toISOString()}: ${env[RELAY_REFUSED_ENV]?.trim() || "the daemon relay stopped answering"}; retrying after ${new Date(at + RETRY_AFTER_FALLBACK_MS).toISOString()}` };
  const launcher = opts.launcher !== undefined ? opts.launcher : activeLauncher(env.HOME || homedir(), platform);
  if (!launcher) return { blocked: "no agentmbx launcher; run agentmbx setup" };
  try { accessSync(launcher, constants.X_OK); } catch { return { blocked: `launcher ${launcher} is not executable` }; }
  if (!onPath("nc", env)) return { blocked: "nc is not on PATH, which the relay shim needs" };
  return { launcher };
}

/** Is the daemon's relay answering on `path`? Resolves null when it is, else the reason. Any reply line counts: an unknown
 *  first word is answered with an error by every relay build and starts nothing. */
export function probeRelay(path: string, timeoutMs = 2000): Promise<string | null> {
  return new Promise((resolve) => {
    let done = false, out = "";
    const finish = (r: string | null) => { if (done) return; done = true; clearTimeout(timer); c.destroy(); resolve(r); };
    const c = createConnection(path);
    const timer = setTimeout(() => finish(`daemon relay at ${path} did not answer within ${timeoutMs} ms`), timeoutMs);
    c.on("data", (d) => { out += d; if (out.includes("\n")) finish(null); });
    c.on("end", () => finish(out ? null : `daemon relay at ${path} closed without answering`));
    c.on("error", (e: NodeJS.ErrnoException) => finish(`daemon relay unreachable at ${path} (${e.code ?? e.message})`));
    c.on("connect", () => c.end("MBXPROBE1\n"));
  });
}

const noteDir = (home: string) => join(home, "mcp-handover");
const notePath = (home: string, pid: number) => join(noteDir(home), `${pid}.json`);
export interface HandoverNote { pid: number; start: string | null; reason: string; at: string }

export function writeHandoverNote(home: string, note: HandoverNote): void {
  try {
    mkdirSync(noteDir(home), { recursive: true, mode: 0o700 });
    const tmp = `${notePath(home, note.pid)}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(note), { mode: 0o600 });
    renameSync(tmp, notePath(home, note.pid));
  } catch { /* diagnostics only */ }
}
export function clearHandoverNote(home: string, pid: number): void { try { unlinkSync(notePath(home, pid)); } catch { /* absent */ } }
export function readHandoverNote(home: string, pid: number): HandoverNote | null {
  try {
    const n = JSON.parse(readFileSync(notePath(home, pid), "utf8")) as Partial<HandoverNote>;
    return n.pid === pid && typeof n.reason === "string" && typeof n.at === "string" ? { pid, start: typeof n.start === "string" ? n.start : null, reason: n.reason.slice(0, 500), at: n.at } : null;
  } catch { return null; }
}

/**
 * The session keys a relay handover carries to its successor (same pid, same process birth), so the daemon-hosted server
 * re-binds with the same key: its claim of the lease it already holds is then the idempotent same-holder claim, and the
 * lease row (token, claimed_at, key fingerprint, session) is left exactly as it was. Never put in the environment, which
 * the shim forwards and `ps` shows; a 0600 file read once and removed by the next server of that pid.
 */
type KeyPair = { publicKey: string; privateKey: string };
export interface CarriedKeys { pid: number; start: string; base: KeyPair; sessions: Record<string, KeyPair> }
const keysPath = (home: string, pid: number) => join(noteDir(home), `${pid}.keys.json`);
const isKey = (k: unknown): k is KeyPair => !!k && typeof k === "object" && typeof (k as KeyPair).publicKey === "string"
  && typeof (k as KeyPair).privateKey === "string" && (k as KeyPair).publicKey.length < 200 && (k as KeyPair).privateKey.length < 200;
export function carryKeys(home: string, keys: CarriedKeys): void {
  mkdirSync(noteDir(home), { recursive: true, mode: 0o700 });
  const tmp = `${keysPath(home, keys.pid)}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(keys), { mode: 0o600 });
  renameSync(tmp, keysPath(home, keys.pid));
}
/** T1082: keys left for this pid that name this process birth (a reused pid's leftover file is not its keys). */
export function hasCarriedKeys(home: string, pid: number, start: string | null): boolean {
  if (!start) return false;
  try { const k = JSON.parse(readFileSync(keysPath(home, pid), "utf8")) as Partial<CarriedKeys>; return k.pid === pid && k.start === start; }
  catch { return false; }
}
/** T1082: at daemon start, drop the carried keys of a shim that died while no daemon ran (dead pid, or a reused pid's other birth). */
export function sweepCarriedKeys(home: string): void {
  let files: string[];
  try { files = readdirSync(noteDir(home)); } catch { return; }
  for (const f of files) {
    const pid = Number(/^(\d+)\.keys\.json$/.exec(f)?.[1]);
    if (!Number.isSafeInteger(pid) || pid <= 0) continue;
    const p = inspectLeaseProcess(pid);
    if (p.alive === null) continue; // unknown liveness proves nothing
    let start: unknown;
    try { start = (JSON.parse(readFileSync(keysPath(home, pid), "utf8")) as Partial<CarriedKeys>).start; } catch { start = undefined; }
    if (p.alive === false || (p.start !== null && p.start !== start)) dropCarriedKeys(home, pid);
  }
}
export function dropCarriedKeys(home: string, pid: number): void { try { unlinkSync(keysPath(home, pid)); } catch { /* absent */ } }
/** The keys a handover left for this pid and birth, removed as they are read; null when there are none or they are not ours. */
export function takeCarriedKeys(home: string, pid: number, start: string | null): Omit<CarriedKeys, "pid" | "start"> | null {
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(keysPath(home, pid), "utf8")); } catch { return null; }
  dropCarriedKeys(home, pid);
  const k = raw as Partial<CarriedKeys>;
  if (!start || k.pid !== pid || k.start !== start || !isKey(k.base) || !k.sessions || typeof k.sessions !== "object") return null;
  const sessions = Object.fromEntries(Object.entries(k.sessions).filter((e): e is [string, KeyPair] => isKey(e[1])));
  return { base: k.base, sessions };
}
