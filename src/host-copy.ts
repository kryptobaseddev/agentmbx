// T1187: notices that this host's identity is shared with another computer: a home copied from elsewhere (the recorded
// computer differs), or the shared key restored by `host fresh-identity --undo`. Only a one-way hash of the hardware id is kept.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./crypto.ts";
import { writePrivate } from "./identity-change.ts";

const COMPUTER_FILE = "computer.json", SHARED_FILE = "shared-key.json";

/** macOS: the hardware UUID. Linux: the machine id of the installation, so a disk clone that keeps it is not noticed. Else null. */
function readComputerId(): string | null {
  try {
    if (process.platform === "darwin") return /"IOPlatformUUID" = "([^"]+)"/.exec(execFileSync("/usr/sbin/ioreg", ["-rd1", "-c", "IOPlatformExpertDevice"],
      { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "ignore"] }))?.[1] ?? null;
    if (process.platform === "linux") return readFileSync("/etc/machine-id", "utf8").trim() || null;
  } catch { /* not readable: unknown */ }
  return null;
}
/** Test seam. Production never reassigns it. */
export const computerSeams = { id: readComputerId };

const computerHash = (): string | null => { const id = computerSeams.id(); return id ? sha256(`agentmbx-computer:${id}`) : null; };
function read<T>(path: string): T | null { try { return JSON.parse(readFileSync(path, "utf8")) as T; } catch { return null; } }
const hostPub = (home: string) => read<{ publicKey?: string }>(join(home, "host.key"))?.publicKey;

/** Remember which computer this identity runs on. A recorded one stays, so that a copy is noticed. */
export function recordComputer(home: string, replace = false): void {
  const path = join(home, COMPUTER_FILE);
  if (!replace && existsSync(path)) return;
  const computer = computerHash();
  if (computer) writePrivate(path, { v: 1, computer });
}

interface SharedKey { v: 1; key: string; kept_at?: string }
/** The mark for the key that is in force now. An unreadable mark counts, a mark for an earlier key does not. */
function sharedKey(home: string): Partial<SharedKey> | null {
  const path = join(home, SHARED_FILE);
  if (!existsSync(path)) return null;
  const mark = read<SharedKey>(path);
  return !mark ? {} : mark.key === hostPub(home) ? mark : null;
}
export function markSharedKey(home: string): void { writePrivate(join(home, SHARED_FILE), { v: 1, key: hostPub(home) }); }

/**
 * What speaks for another computer with this identity. "restored": an undo put the shared key back. "kept": the owner then kept it.
 * "computer-changed": the hardware id differs from the recorded one: a copy, or this computer after a repair. An unknown id is no evidence.
 */
export function copyState(home: string): "restored" | "kept" | "computer-changed" | null {
  const mark = sharedKey(home);
  if (mark) return mark.kept_at ? "kept" : "restored";
  const recorded = read<{ computer?: unknown }>(join(home, COMPUTER_FILE))?.computer;
  if (typeof recorded !== "string") return null;
  const now = computerHash();
  return now !== null && now !== recorded ? "computer-changed" : null;
}

export const FRESH_IDENTITY = "agentmbx host fresh-identity --host <new name> --apply";
export const KEEP_SHARED_KEY = "agentmbx host fresh-identity --keep-shared-key";
const SAME_COMPUTER = "agentmbx host fresh-identity --same-computer";

/** The finding and the way out, for doctor, `host rotate` and the daemon. Null on a normal computer. */
export function copyNotice(home: string): { label: string; fix: string } | null {
  switch (copyState(home)) {
    case "restored": return { label: "another computer has the host key of this one too: an undo put the shared key back",
      fix: `run: ${FRESH_IDENTITY}. To keep the shared key instead is the owner's decision alone, made at a terminal: ${KEEP_SHARED_KEY}` };
    case "kept": return { label: "another computer has the host key of this one too, and the owner kept it on purpose", fix: `one step ends that: ${FRESH_IDENTITY}` };
    case "computer-changed": return { label: "this AgentMBX identity may have been copied from another computer, or the hardware id of this computer changed",
      fix: `if this is a copy, run: ${FRESH_IDENTITY}. If it is the same computer after a repair, or the old computer is gone for good, the owner confirms that at a terminal: ${SAME_COMPUTER}` };
    default: return null;
  }
}

/** Why the daemon may not start under this key, or null. */
export function sharedKeyRefusal(home: string): string | null {
  if (copyState(home) !== "restored") return null;
  const { label, fix } = copyNotice(home)!;
  return `the daemon does not start, because each computer would take the other's mail: ${label}. ${fix}`;
}

/** Record what the owner confirmed (ownerDecides in fresh-identity.ts asks). "keep": the key stays although it is shared. "same": nobody shares it. */
export function recordDecision(home: string, decision: "keep" | "same"): void {
  if (decision === "keep") writePrivate(join(home, SHARED_FILE), { v: 1, key: hostPub(home), kept_at: new Date().toISOString() });
  recordComputer(home, true);
}

/** Pairing needs two names. The same key as well means that one computer is a copy, and a new name alone would not help. */
export const sameNameError = (ours: string, theirs: string): string => ours === theirs
  ? `peer has the same host name and the same host key as this host: one of the two computers is a copy; on the copy run: ${FRESH_IDENTITY}`
  : "peer has the same host name as this host; rename one (config.json)";
