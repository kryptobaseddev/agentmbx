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

/** Does another computer have this identity too? An unknown computer is no evidence. */
export function copiedIdentity(home: string): boolean {
  if (sharedKey(home)) return true;
  const recorded = read<{ computer?: unknown }>(join(home, COMPUTER_FILE))?.computer;
  if (typeof recorded !== "string") return false;
  const now = computerHash();
  return now !== null && now !== recorded;
}

export const FRESH_IDENTITY_FIX = "on the copy run: agentmbx host fresh-identity --host <new name>";
export const KEEP_SHARED_KEY = "agentmbx host fresh-identity --keep-shared-key";

/** Why the daemon may not start under this key, or null. */
export function sharedKeyRefusal(home: string): string | null {
  const mark = sharedKey(home);
  return !mark || mark.kept_at ? null : `the host key of this computer is shared with another computer, so the daemon does not start: each would take the other's mail. Run: agentmbx host fresh-identity --host <new name>. Only the owner may decide to keep the shared key: ${KEEP_SHARED_KEY}`;
}

/** The owner's explicit word that this computer keeps the key it has. False when nothing marks it as copied. */
export function keepSharedKey(home: string): boolean {
  if (!copiedIdentity(home)) return false;
  if (sharedKey(home)) writePrivate(join(home, SHARED_FILE), { v: 1, key: hostPub(home), kept_at: new Date().toISOString() });
  recordComputer(home, true);
  return true;
}

/** Pairing needs two names. The same key as well means that one computer is a copy, and a new name alone would not help. */
export const sameNameError = (ours: string, theirs: string): string => ours === theirs
  ? `peer has the same host name and the same host key as this host: one of the two computers is a copy; ${FRESH_IDENTITY_FIX}`
  : "peer has the same host name as this host; rename one (config.json)";
