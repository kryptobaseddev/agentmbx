// T722: the CODEX_HOME a Codex thread lives in. Orca and other launchers run Codex with their own CODEX_HOME
// (Orca: ~/Library/Application Support/orca/codex-accounts/<id>/home), and a queue helper started with the daemon's
// default home answers "thread not found" for every such thread, so a pending notice could never be withdrawn.
import { globSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import type { Store } from "./store.ts";

const THREAD = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
export const codexHomeKey = (thread: string) => `codex-home:${thread.toLowerCase()}`;
export const defaultCodexHome = () => process.env.CODEX_HOME || join(homedir(), ".codex");
const isHome = (home: unknown): home is string => {
  if (typeof home !== "string" || !home || home.length > 1024 || /[\0\n\r]/.test(home) || !isAbsolute(home)) return false;
  try { return statSync(home).isDirectory(); } catch { return false; }
};
function rollouts(home: string, thread: string): string[] {
  if (!THREAD.test(thread)) return [];
  try { return globSync(`sessions/*/*/*/rollout-*-${thread.toLowerCase()}.jsonl`, { cwd: home }); } catch { return []; }
}

/** Activity evidence needs one exact file. Ambiguous or missing matches prove nothing. */
export function codexRolloutPath(home: string, thread: string): string | undefined {
  const found = rollouts(home, thread);
  return found.length === 1 ? join(home, found[0]) : undefined;
}

/** A missing CODEX_HOME is common in MCP. Never pin a fallback without an exact rollout. */
function discoverHome(thread: string, root: string, fallback: string): string | undefined {
  if (!THREAD.test(thread) || !isAbsolute(root)) return;
  if (rollouts(fallback, thread).length) return fallback;
  const orca = join(root, "Library", "Application Support", "orca", "codex-accounts");
  try {
    const found = globSync("*/home", { cwd: orca }).map(h => join(orca, h)).filter(h => rollouts(h, thread).length);
    return found.length === 1 ? found[0] : undefined;
  } catch { return undefined; }
}

/** The relay passes only client profile evidence. Retry a missing rollout after the first write. */
export function recordCodexHome(store: Store, thread: string, explicit?: string, root = homedir()): boolean {
  if (!THREAD.test(thread)) return false;
  const home = explicit || discoverHome(thread, root, join(root, ".codex"));
  if (!isHome(home)) return false;
  if (store.get(codexHomeKey(thread)) !== home) store.set(codexHomeKey(thread), home);
  return true;
}

/** Liveness checks must not scan every Orca account for each unregistered holder. */
export function recordedCodexHome(store: Pick<Store, "get">, thread: string): string | undefined {
  const recorded = store.get(codexHomeKey(thread));
  return isHome(recorded) ? recorded : undefined;
}

/**
 * The home a helper must use for `thread`: the recorded one, else whichever known home holds its rollout (sessions
 * started before the record existed), else the default. Orca's account homes are the only extra place searched.
 */
export function codexHomeFor(store: Store, thread: string): string {
  const recorded = recordedCodexHome(store, thread);
  if (recorded) return recorded;
  const fallback = defaultCodexHome();
  return discoverHome(thread, homedir(), fallback) ?? fallback;
}
