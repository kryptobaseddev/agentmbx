# Which mailbox is this session? (T1046)

Every harness shows its session's mailbox name from one source: the daemon's `mbx.status/v2` snapshot.
The daemon resolves each bound session once per tick and writes, under `$MBX_HOME/hud/` (default
`~/.local/share/agentmbx/hud/`, private 0700/0600, atomic temp-and-rename, rewritten only on change):

| File | Content | Read by |
|---|---|---|
| `<cli>-<session>.v2.json` | the `mbx.status/v2` snapshot (also `GET /v1/status`, `agentmbx status --schema mbx.status/v2`) | the OpenCode sidebar, the Claude mod (over `/v1/status`) |
| `<cli>-<session>.line` | the pre-rendered segment: `mbx <name>(<role>) <counts>` when bound, `mbx unbound: <reason>` when the daemon says unbound, `mbx unknown` when it cannot say (T1083) | `agentmbx statusline <cli>` and the bundled `skill/scripts/<cli>-statusline.sh` |
| `<cli>-<session>.name` | one line from the v2 snapshot: the mailbox name when bound (the v2 `mailbox` field when present, else `identity.name`), `(unbound: <reason>)` when the daemon says unbound, `(unknown)` when it cannot say | custom status lines (one shell `read`, no process) |

A claim writes the files on the next tick, a release (or a dead holder) removes them on the next tick,
and a new claim on the same session rewrites them. A binding whose mailbox another holder took keeps its
`.name` and `.line` files, reading for example `(unbound: drum is held by opencode ses_…)` and
`mbx unbound: drum held by opencode ses_…`. A statusline never goes blank (T1083): a stale or absent
daemon heartbeat, or a session with no `.line` file (no binding, bound since the last tick, or a row
the daemon failed to write), renders `mbx (unknown)`, because the daemon did not report its state. Names cannot contain parentheses, so neither
non-name state can be mistaken for a mailbox, and an unknown state is never shown as unbound. Every renderer stays a reader of these files or of the same snapshot over HTTP.

## Matrix

| Harness | Where the name shows | Setup command | Live check on this host (2026-12-26, agentmbx 0.5.112) |
|---|---|---|---|
| Claude | Status line segment `mbx <name>(<role>)`; the mod's band above the prompt and `/mbx-status` | `agentmbx setup --only claude` (status line plus the `agentmbx@agentmbx` plugin) | session `c0aa7980…`: `agentmbx statusline claude` printed `mbx ancharr-lead(lead) 1↑ 16 read 6↺`; v2 `identity.name` = `ancharr-lead`. This worker's own session: `mbx_whoami` returned `agent: null`, the status line printed nothing and v2 said `unbound` |
| Codex | No custom status line upstream (openai/codex#17827, #20140). Inside Orca the pane title shows `mbx <name> <n>↑` ([below](#pane-title-for-codex-and-kimi-t1154)). Elsewhere the SessionStart hook tells the session `[mbx] You are <name>@<host>`, and a terminal pane, tmux status or ADE can read `hud/codex-<thread id>.name` | `agentmbx setup --only codex`; on first install setup prints a `display` row offering this substitute | thread `01a2b0ca…`: `agentmbx statusline codex` printed the upstream note; v2 `identity.name` = `cleocode-owner-ask` (`bound`). The `.name` file ships with this change; the installed 0.5.112 daemon does not write it yet |
| Kimi | `[status_line]` is alert-only: Kimi's command replaces its own footer, so the line (with the name) shows only while there is new mail. Inside Orca the pane title shows `mbx <name> <n>↑` at rest and the footer stays Kimi's ([below](#pane-title-for-codex-and-kimi-t1154)); elsewhere `hud/kimi-<session>.name` has it at all times | `agentmbx setup --only kimi` | session `session_c555376e…`: printed `mbx cleocode-mbx-optimizer(messaging-optimizer) 1↑`; v2 = `cleocode-mbx-optimizer` |
| AGY (Antigravity) | `statusLine` with `stack_with_default: true`, so the segment `mbx <name>(<role>)` stacks under the built-in line. AGY's status JSON is Claude's shape (`session_id`, `current_dir`, `project_dir`, …), and `session_id` is the conversation id the hooks bind | `agentmbx setup --only agy` | conversation `8bcb494d…`: printed `mbx ancharr-auth-worker(auth-worker)`; v2 = `ancharr-auth-worker`. Conversation `bde29750…`: `mbx cleocode-perf-runtime(runtime-investigator) 1 read`; v2 = `cleocode-perf-runtime` |
| OpenCode | TUI sidebar panel `mbx <name>(<role>)`, rendered from the v2 snapshot | `agentmbx setup --only opencode` | session `ses_d697840…`: printed `mbx opencode-goal-builder(builder) 2↑ 1 read`; v2 = `opencode-goal-builder` |
| Grok | `[ui.status_line]` command, Grok's own status row: `mbx <name>(<role>) <counts>` from `hud/grok-<session>.line` | `agentmbx setup --only grok` | Not checked live: no Grok session was bound on this host on 2026-12-28 |

Each live row was taken with:

```sh
printf '{"session_id":"<id>"}' | agentmbx statusline <cli>
agentmbx status --cli <cli> --session <id> --json --schema mbx.status/v2   # identity.name
```

`mbx_whoami` and `status --schema mbx.status/v2` resolve through the same resolver
(`resolveStatusIdentity`), so the v2 name is the name `mbx_whoami` gives that session.
`test/persona-display.test.ts` checks the same agreement: the `.name` file equals the v2
`identity.name`, the AGY script renders the name, and setup installs or offers each display.

## Pane title for Codex and Kimi (T1154)

Neither harness can show the mailbox at rest by itself, so inside Orca (1.4.323 or later) the daemon keeps the **pane
title** at the `.name` text plus the new-mail count: `mbx drum`, `mbx drum 2↑`, `mbx (unbound: …)`, `mbx (unknown)`.

- **Who writes.** Hooks have no tty and the daemon never writes to a terminal. The session's own hook records its pane from
  `ORCA_TERMINAL_HANDLE` and `ORCA_PANE_KEY`, and only when the harness is the foreground program of a terminal Orca hosts
  (a harness started by another agent's tool, inside tmux, or served by a shared Codex daemon is refused) and its own session
  record says the conversation was opened in its TUI (a Codex rollout with `source: "cli"`, a Kimi `state.json` with
  `clientKind: "cli"`). Without that proof, for example a subagent thread, the pane keeps the session it had. The daemon then runs
  `orca terminal show` and `orca terminal set-pane-title`, only when the text changes.
- **Your titles stay.** The pane title is separate from a tab name you set, which is never touched. If the pane already has a
  title AgentMBX did not write, it is left alone. This is best effort: Orca has no conditional write, so a title you set in
  the moment between AgentMBX's read and its write can be overwritten. While ours is set, Orca may show it in place of the harness's automatic title.
- **When it changes.** The pane follows the top-level session whose hook last ran in it. Release, exit or `/new` clears it, and a rebind
  shows the new name, on the next tick. While the daemon is down a title at rest keeps its last text; the session's next
  prompt turns it into `mbx (unknown)`, and the daemon corrects it when it is back.
- **Start.** A session appears after its first hook: a new session, or the first prompt that runs the full hook.
- **Turn it off.** `"pane_title": false` in `$MBX_HOME/config.json` clears AgentMBX's titles within a tick; no restart.
- **Plain terminals** (Terminal, iTerm2, tmux, an SSH pane): no title is written. Nothing there can say whether the current
  title is yours, and only the harness owns the tty. Read `hud/<cli>-<session>.name` from a tmux status or prompt instead.

Live check per harness, in an Orca pane with a bound session (`paneTitle` in the answer is the pane's title):

```sh
orca terminal show --terminal "$ORCA_TERMINAL_HANDLE" --json
```

Not yet checked on a real Codex or Kimi pane: it needs a daemon that runs this change.

## A custom status line that must stay fast

The owner's `~/.claude/statusline.sh` dropped its mbx segment for speed. With the `.name` file it
can show the name with a shell builtin: no `agentmbx`, no node, no `cat`, no daemon round trip.
The script already extracts `mbx_session` from Claude's `session_id`; add (bash 3.2 compatible):

```bash
hud="${MBX_HOME:-$HOME/.local/share/agentmbx}/hud"
mbx_name="(unknown)"   # the daemon cannot say: stopped, crashed, or not yet ticked
if IFS= read -r a < "$hud/.alive" 2>/dev/null && [ $(( $(date +%s) * 1000 - a )) -le 10000 ]; then
  IFS= read -r mbx_name < "$hud/claude-$mbx_session.name" 2>/dev/null || mbx_name="(unknown)"
fi
```

then print `$mbx_name` where the segment goes. For another harness, replace `claude-` with its
cli name (`codex-`, `kimi-`, `agy-`, `opencode-`) and use that harness's session id.

The snippet never shows a name from a stale file: `hud/.alive` (milliseconds, touched every tick)
must be under 10 s old, or it prints `(unknown)`. With a live daemon, a missing `.name` file means
the daemon reported no state for the session yet, so it prints `(unknown)` too (an unbound binding has
its own `.name` file with the reason). That costs one `date`; a bash 5 script can
drop it: `IFS= read -r a < "$hud/.alive" && (( EPOCHSECONDS * 1000 - a <= 10000 ))`.
