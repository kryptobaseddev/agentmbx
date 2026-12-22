// T728: one agentmbx-owned launcher that every harness config and the background service run.
// Configs used to name the node and the entry script of whichever install ran setup (for example
// ~/.local/share/mise/installs/node/24.21.0/...), so a Node upgrade, a version-manager switch or a
// reinstall under another Node broke every harness at once. The launcher records the install it runs
// and finds another Node and package when the recorded ones are gone, so only this file ever changes.
// macOS and Linux only; Windows keeps the direct command until its own launcher exists.
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const LAUNCHER_MARKER = "# agentmbx launcher (T728)";

/** The stable path every config and the service invoke. */
export const launcherPath = (home = homedir()): string => join(home, ".local/share/agentmbx/bin/agentmbx");

export const launcherSupported = (platform: NodeJS.Platform = process.platform): boolean => platform !== "win32";

/** What the launcher runs: a standalone (SEA) binary, or a node plus the agentmbx entry script. */
export type LauncherTarget = { sea: string } | { node: string; entry: string };

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** A Homebrew node is recorded by its unversioned symlink, never the Cellar path a `brew upgrade` deletes. */
export function stableNodePath(execPath = process.execPath, candidates = ["/opt/homebrew/bin/node", "/usr/local/bin/node", "/home/linuxbrew/.linuxbrew/bin/node"]): string {
  if (!/\/Cellar\/node(@\d+)?\//.test(execPath)) return execPath;
  let real: string;
  try { real = realpathSync(execPath); } catch { return execPath; }
  for (const c of candidates) { try { if (realpathSync(c) === real) return c; } catch { /* absent */ } }
  return execPath;
}

/** The install this process runs. */
export function currentLauncherTarget(sea: boolean): LauncherTarget {
  if (sea) return { sea: realpathSync(process.execPath) };
  return { node: stableNodePath(), entry: realpathSync(fileURLToPath(new URL("../bin/agentmbx.js", import.meta.url))) };
}

/** T836: the relay is on by default on macOS, whose nc speaks -U and passes end of input on; elsewhere MBX_MCP_RELAY=1 turns it on. */
export function launcherScript(t: LauncherTarget, platform: NodeJS.Platform = process.platform): string {
  const relayDefault = platform === "darwin" ? 1 : 0;
  const sea = "sea" in t ? t.sea : "", node = "node" in t ? t.node : "", entry = "entry" in t ? t.entry : "";
  return `#!/bin/sh
${LAUNCHER_MARKER}. Written by \`agentmbx setup\`; do not edit.
# Every harness config and the background service run this file, so upgrading Node, switching
# version managers or reinstalling agentmbx never rewrites them: only the three lines below change.
AGENTMBX_SEA=${q(sea)}
AGENTMBX_NODE=${q(node)}
AGENTMBX_ENTRY=${q(entry)}
# T836: with MBX_MCP_RELAY=1 (the default on macOS; 0 turns it off) the session's MCP server runs inside the daemon and this shell stays as a thin relay
# (sh and nc, a few MB instead of a node process). The session socket disappears when the daemon ends the session;
# while it exists a dropped connection means the daemon restarted, so the relay registers again.
if [ "$1" = "mcp" ] && [ $# -eq 1 ] && [ "\${MBX_MCP_RELAY:-${relayDefault}}" = 1 ] && command -v nc >/dev/null 2>&1; then
  _h="\${MBX_HOME:-$HOME/.local/share/agentmbx}"; _c="$_h/mcp.sock"; _s="$_h/r/$$.sock"; _n=0; _t=0
  _d="$(printf '%s' "$(pwd -P)" | base64 | tr -d '\\n')"; _e="$(env -0 | base64 | tr -d '\\n')"
  # T937: Claude holds socket posts it cannot trace to its own children, so the daemon never posts to the Claude session socket.
  # It sends a wake count to $_w, and this shim (Claude's child) posts the notice. Only the leading digits of each line are
  # used, and the text is a fixed template, so a process that writes to $_w can inject nothing else. One nc and one sh while
  # idle; they stop with the shim (EXIT trap, before the node fallback), and on the daemon's empty line once the shim is gone.
  _w="$_h/r/$$.w.sock"; _f="$_h/r/$$.w.fifo"; _wn=""; _wl=""
  _wstop() { [ -z "$_wn" ] || kill "$_wn" "$_wl" 2>/dev/null; _wn=""; rm -f "$_w" "$_f"; }
  if [ -S "\${CLAUDE_CODE_MESSAGING_SOCKET:-}" ] && [ "\${CLAUDE_CODE_MESSAGING_SOCKET##*/}" = "$PPID.sock" ] && [ "\${MBX_SESSION_SOCKET:-1}" != 0 ] \\
    && mkdir -p "$_h/r" && rm -f "$_w" "$_f" && mkfifo -m 600 "$_f"; then
    _a=""; case "\${CLAUDE_CODE_MESSAGING_TOKEN:-}" in ""|*[!A-Za-z0-9_.-]*) ;; *) _a="{\\"type\\":\\"auth\\",\\"token\\":\\"$CLAUDE_CODE_MESSAGING_TOKEN\\"}" ;; esac
    (umask 077; exec nc -klU "$_w" </dev/null >"$_f" 2>/dev/null) & _wn=$!
    (while IFS= read -r _l; do
      kill -0 $$ 2>/dev/null || break
      _k="\${_l%%[!0-9]*}"
      case "$_k" in ""|0*) continue ;; ?????*) _k=9999 ;; esac
      { [ -z "$_a" ] || printf '%s\\n' "$_a"; printf '{"type":"user","message":{"role":"user","content":"[mbx] %s new: read mbx_inbox"}}\\n' "$_k"; } \\
        | nc -w 2 -U "$CLAUDE_CODE_MESSAGING_SOCKET"
    done <"$_f"; kill "$_wn" 2>/dev/null; rm -f "$_w" "$_f") </dev/null >/dev/null 2>&1 & _wl=$!
    trap _wstop EXIT
  fi
  while :; do
    _r=""; [ -S "$_c" ] && _r="$(printf 'MBXRELAY1 %s %s %s %s %s\\n' "$$" "$PPID" "$_n" "$_d" "$_e" | nc -U "$_c" 2>/dev/null)"
    if [ "$_r" = ok ]; then
      _t=0; nc -U "$_s" 2>/dev/null
      [ -S "$_s" ] || exit 0
      _n=$((_n + 1))
    else
      # T930: the in-process server names why the relay was not used (doctor shows it).
      if [ "$_n" -eq 0 ]; then MBX_MCP_RELAY_REFUSED="\${_r:-no daemon relay at $_c}"; export MBX_MCP_RELAY_REFUSED; _wstop; trap - EXIT; break; fi
      _t=$((_t + 1)); if [ "$_t" -gt 60 ]; then MBX_MCP_RESUMED=1; export MBX_MCP_RESUMED; _wstop; trap - EXIT; break; fi
      sleep 1
    fi
  done
fi
# T898: the Claude prompt hook asks the daemon first (sh and nc, no node start). "full", no daemon or no answer within 2 s runs the
# node hook below with the same input. The heredoc expands $_hj once; its text is never re-scanned, so the input cannot run commands.
# T923: the Claude Stop hook does the same (MBXSTOP1) while MBX_STOP_DIGEST is unset; the daemon does not see the hook's environment.
# T973: Codex prompt and stop and agy prompt, post-tool and stop too, each with its own word (the daemon formats per provider).
# agy's prompt keeps node while MBX_SELF_WATCH or MBX_KIMI_WATCH is set: its watcher note reads them. The trailing "date +%s"
# lets the daemon count nc's 2 s from this shim's start, so it never commits an answer after the node fallback has run.
_m=""
if [ "$1" = hook ] && [ "$3" = --cli ] && [ $# -eq 4 ] && [ "\${MBX_HOOK_RELAY:-${relayDefault}}" = 1 ] && [ "\${MBX_HOOK_FASTPATH:-1}" != 0 ]; then
  case "$4:$2" in
    claude:prompt) _m=MBXHOOK1 ;; claude:stop) _m=MBXSTOP1 ;; codex:prompt) _m=MBXCODEXHOOK1 ;; codex:stop) _m=MBXCODEXSTOP1 ;;
    agy:prompt) [ -n "\${MBX_SELF_WATCH+x}\${MBX_KIMI_WATCH+x}" ] || _m=MBXAGYHOOK1 ;; agy:post-tool) _m=MBXAGYPOST1 ;; agy:stop) _m=MBXAGYSTOP1 ;;
  esac
  [ "$2" = stop ] && [ -n "\${MBX_STOP_DIGEST:-}" ] && _m=""
fi
if [ -n "$_m" ] && command -v nc >/dev/null 2>&1; then
  _c="\${MBX_HOME:-$HOME/.local/share/agentmbx}/mcp.sock"
  if [ -S "$_c" ]; then
    _hj="$(cat)"
    _r="$(printf '%s %s %s %s\\n' "$_m" "$PPID" "$(printf '%s' "$_hj" | base64 | tr -d '\\n')" "$(date +%s)" | nc -w 2 -U "$_c" 2>/dev/null)"
    case "$_r" in
      ok) exit 0 ;;
      "ok "*) printf '%s' "\${_r#ok }" | base64 -d 2>/dev/null; exit 0 ;;
    esac
  fi
fi
if [ -n "\${_hj+x}" ] && [ -n "$AGENTMBX_SEA" ] && [ -x "$AGENTMBX_SEA" ]; then exec "$AGENTMBX_SEA" "$@" <<AGENTMBX_JSON_END
$_hj
AGENTMBX_JSON_END
fi
if [ -n "$AGENTMBX_SEA" ] && [ -x "$AGENTMBX_SEA" ]; then exec "$AGENTMBX_SEA" "$@"; fi
node="$AGENTMBX_NODE"
if [ ! -x "$node" ]; then
  # The recorded node is gone (upgraded or uninstalled): use the first node on PATH, then the usual places.
  node=""
  _ifs="$IFS"; IFS=:
  for d in $PATH /opt/homebrew/bin /usr/local/bin /home/linuxbrew/.linuxbrew/bin /usr/bin; do
    if [ -n "$d" ] && [ -x "$d/node" ]; then node="$d/node"; break; fi
  done
  IFS="$_ifs"
fi
entry="$AGENTMBX_ENTRY"
if [ -n "$node" ] && [ ! -f "$entry" ]; then
  # The recorded package is gone: a global npm install sits beside its node (<prefix>/bin/node, <prefix>/lib/node_modules).
  entry="$(dirname "$node")/../lib/node_modules/agentmbx/bin/agentmbx.js"
fi
if [ -z "$node" ] || [ ! -f "$entry" ]; then
  echo "agentmbx: cannot find node and the agentmbx package (this launcher, $0, last ran $AGENTMBX_ENTRY). Reinstall agentmbx, then run: agentmbx setup" >&2
  exit 127
fi
# T838: an MCP server runs once per agent session, so its young generation is kept small (about 20% less memory each).
if [ "$1" = "mcp" ]; then exec "$node" --max-semi-space-size=1 "$entry" "$@"; fi
if [ -n "\${_hj+x}" ]; then exec "$node" "$entry" "$@" <<AGENTMBX_JSON_END
$_hj
AGENTMBX_JSON_END
fi
exec "$node" "$entry" "$@"
`;
}

/** The target recorded in an existing launcher, or null when there is none or it is not ours. */
export function readLauncherTarget(path: string): LauncherTarget | null {
  let text: string;
  try { text = readFileSync(path, "utf8"); } catch { return null; }
  if (!text.includes(LAUNCHER_MARKER)) return null;
  const v = (k: string) => {
    const m = new RegExp(`^${k}='((?:[^']|'\\\\'')*)'$`, "m").exec(text);
    return m ? m[1].replace(/'\\''/g, "'") : "";
  };
  const sea = v("AGENTMBX_SEA");
  return sea ? { sea } : { node: v("AGENTMBX_NODE"), entry: v("AGENTMBX_ENTRY") };
}

/** Write the launcher atomically when its content differs. Returns whether it changed. */
export function installLauncher(target: LauncherTarget, home = homedir()): boolean {
  const path = launcherPath(home), text = launcherScript(target);
  try { if (readFileSync(path, "utf8") === text) return false; } catch { /* absent */ }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.new.${process.pid}`;
  writeFileSync(tmp, text, { mode: 0o755 });
  chmodSync(tmp, 0o755);
  renameSync(tmp, path);
  return true;
}

/** The launcher, when it exists and is ours. */
export function activeLauncher(home = homedir(), platform: NodeJS.Platform = process.platform): string | null {
  if (!launcherSupported(platform)) return null;
  const path = launcherPath(home);
  return existsSync(path) && readLauncherTarget(path) ? path : null;
}

/** Self-heal: repoint a launcher whose recorded install is gone at this running install. */
export function healLauncher(sea: boolean, home = homedir()): boolean {
  const path = activeLauncher(home);
  if (!path) return false;
  const t = readLauncherTarget(path)!;
  const live = "sea" in t ? existsSync(t.sea) : existsSync(t.node) && existsSync(t.entry);
  return live ? false : installLauncher(currentLauncherTarget(sea), home);
}
