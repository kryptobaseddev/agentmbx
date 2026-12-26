#!/bin/sh
# Optional MBX segment for an Antigravity (agy) statusLine command (T725). Pure sh: awk, date and
# one cat — no node startup on the render path. Reads the daemon-written HUD snapshot for the
# conversation whose session_id Antigravity pipes on stdin; stacks with the built-in status line
# when stack_with_default is true. T1083: never blank: a stale heartbeat prints "mbx (unknown)",
# an unbound conversation its reason.
set -f
json=$(cat 2>/dev/null) || exit 0
# Only the TOP-LEVEL "session_id" counts, and only when its value is a string. A small awk scanner
# tracks strings, escapes and nesting depth, so a nested key never supplies the id, whether it
# comes before or after the top-level one, and a null, number or object id renders nothing.
sid=$(printf '%s' "$json" | LC_ALL=C awk '
BEGIN { RS = "\001" }
{
  n = length($0); d = 0; ins = 0; esc = 0; tok = ""; key = ""; expectkey = 0; want = 0
  for (i = 1; i <= n; i++) {
    c = substr($0, i, 1)
    if (ins) {
      if (esc) { esc = 0; tok = tok c; continue }
      if (c == "\\") { esc = 1; tok = tok c; continue }
      if (c != "\"") { tok = tok c; continue }
      ins = 0
      if (d == 1 && want) { print tok; exit }
      if (d == 1 && expectkey) { key = tok; expectkey = 0 }
      continue
    }
    if (want && c != "\"" && c !~ /[ \t\r\n]/) exit
    if (c == "\"") { ins = 1; tok = ""; continue }
    if (c == "{" || c == "[") { d++; if (d == 1 && c == "{") expectkey = 1; continue }
    if (c == "}" || c == "]") { d--; continue }
    if (d == 1 && c == ",") { expectkey = 1; key = ""; continue }
    if (d == 1 && c == ":" && key == "session_id") want = 1
  }
}')
# T1083: never blank. No usable session id: unknown. A stale or absent daemon heartbeat: (unknown).
# A live daemon with no line for this session reported no state for it: (unknown), never unbound. The
# daemon writes the line for bound, unbound (with the reason) and unknown bindings alike.
case "$sid" in
  *[!A-Za-z0-9_-]*|'') echo "mbx unknown"; exit 0 ;;
esac
hud="${MBX_HOME:-$HOME/.local/share/agentmbx}/hud"
alive=$(cat "$hud/.alive" 2>/dev/null) || alive=
case "$alive" in
  *[!0-9]*|'') echo "mbx (unknown)"; exit 0 ;;
esac
now=$(( $(date +%s) * 1000 )) # seconds is macOS-portable; the 10 s staleness budget absorbs the rounding
[ $(( now - alive )) -le 10000 ] || { echo "mbx (unknown)"; exit 0; } # a future-dated alive (clock skew) is negative: passes
cat "$hud/agy-$sid.line" 2>/dev/null || echo "mbx (unknown)"
