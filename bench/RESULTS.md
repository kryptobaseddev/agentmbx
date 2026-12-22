# AgentMBX whole-integration benchmark (T942, re-measured for 0.5.100 in T957)

Reproduce with `node bench/integration.ts --n 30 --baseline <dir>`, where `<dir>` is an installed package
(`npm i --prefix <tmp> agentmbx@0.5.93`, then `<tmp>/node_modules/agentmbx`). Each build runs in its own temp
MBX_HOME, HOME and XDG dirs with its own `agentmbx daemon` (loopback port, no mDNS, no update check). Children get an
environment built from PATH alone, so nothing reads `~/.local/share/agentmbx` or reaches the live daemon. The current
build is this checkout's `dist/` (`bin/agentmbx.js` without AGENTMBX_DEV), the same code npm installs.

## Results

Machine: Mac17,16 (Apple M5 Pro, 18 cores, 64 GB), macOS 27.2.1, node v26.12.1.
Measured at 2026-12-22 00:46Z on Apple M5 Pro (18 cores, 64 GB), darwin arm64, node v26.12.1, load average 6.51 8.08 8.72; N=30 timed runs per flow after 3 warm-up runs. Times in ms.
The current build ran first, then the baseline, on the same machine a few minutes apart. The machine was shared and busy (load average 6-12 from other agents' test runs), so rows within about 30% are noise; see "Reading the noise" below.

| Flow | Baseline 0.5.93 p50 / p95 | Current 0.5.100 p50 / p95 | Current max | Speedup (p50) |
|---|---|---|---|---|
| RSS daemon idle at start (MB) | 90.5 MB | 90.2 MB |  | no change |
| node -e 0 (process floor) | 123.4 / 138.2 | 81.3 / 89.6 | 91.0 | 1.52x faster |
| CLI module load only (import dist/cli.js) | 259.4 / 278.0 | 177.9 / 199.2 | 199.8 | 1.46x faster |
| CLI --version | 268.1 / 306.5 | 163.1 / 186.2 | 192.5 | 1.64x faster |
| CLI whoami --json | 339.2 / 401.9 | 228.5 / 264.9 | 267.6 | 1.48x faster |
| CLI send | 392.0 / 452.4 | 192.6 / 228.3 | 229.3 | 2.03x faster |
| CLI inbox --json | 320.2 / 362.1 | 212.1 / 241.0 | 241.1 | 1.51x faster |
| CLI read | 294.0 / 329.8 | 208.4 / 264.8 | 270.2 | 1.41x faster |
| CLI ack | 312.0 / 326.7 | 215.7 / 245.7 | 251.4 | 1.45x faster |
| MBXRPC1 version | n/a | 0.1 / 0.1 | 0.1 | n/a |
| MBXRPC1 status | n/a | 2.6 / 2.9 | 3.0 | n/a |
| MBXRPC1 inbox | n/a | 5.3 / 6.0 | 6.0 | n/a |
| MBXRPC1 send | n/a | 8.4 / 9.7 | 9.9 | n/a |
| MBXRPC1 status, new connection per call | n/a | 9.9 / 12.9 | 22.7 | n/a |
| Claude prompt hook, fast path (MBXHOOK1 via the launcher) | 15.3 / 18.3 | 13.9 / 15.7 | 15.8 | 1.10x faster |
| Claude prompt hook, node path (MBX_HOOK_FASTPATH=0) | 430.5 / 457.2 | 316.6 / 369.2 | 402.3 | 1.36x faster |
| Claude post-tool hook, claude-posttool.sh (nothing new) | 18.1 / 22.8 | 18.0 / 21.5 | 21.6 | no change |
| Claude Stop hook, fast path (MBXSTOP1 via the launcher) | 13.6 / 15.7 | 12.7 / 14.6 | 15.5 | 1.07x faster |
| MCP mbx_inbox (in-process) | 0.7 / 1.0 | 0.8 / 1.1 | 1.2 | 1.17x slower |
| MCP mbx_send (in-process) | 2.8 / 4.1 | 2.5 / 10.4 | 17.4 | 1.12x faster |
| MCP mbx_inbox (relay shim) | 0.8 / 1.1 | 0.5 / 0.8 | 1.4 | 1.60x faster |
| MCP mbx_send (relay shim) | 3.6 / 6.2 | 3.2 / 4.3 | 5.9 | 1.13x faster |
| E2E send to wake (in-process MCP) | 929.5 / 1396.7 | 5.0 / 43.1 | 46.3 | 184.98x faster |
| E2E send to wake (relay shim) | 961.4 / 1400.8 | 10.2 / 44.0 | 52.8 | 94.30x faster |
| MCP cold start to initialize (in-process) | 233.8 / 267.2 | 163.3 / 196.2 | 197.8 | 1.43x faster |
| MCP cold start to initialize (relay shim) | 189.8 / 221.4 | 50.9 / 90.7 | 94.6 | 3.73x faster |
| RSS idle in-process MCP server (MB) | 107.1 MB | 93.4 MB |  | 1.15x smaller |
| RSS daemon after the run (MB) | 146.5 MB | 170.7 MB |  | 1.17x larger |

How to read it:

- **CLI**: one `node bin/agentmbx.js <verb>` process per call, under the caller's lease (`--as --cli --session`).
- **MBXRPC1**: one persistent connection to `mcp.sock`; the "new connection per call" row is CLEO's one-shot shape. 0.5.93 has no
  MBXRPC1, so its column says n/a.
- **Claude hooks** (T957): a fake Claude process of its own (its pid is the provider pid; Claude's `~/.claude/sessions/<pid>.json` for
  it sits in the temp HOME) starts the session's MCP server through the launcher's relay shim, then runs each hook as Claude does:
  `sh <launcher> hook <event> --cli claude` with the hook JSON on stdin, and `sh claude-posttool.sh /bin/sh <launcher>` for post-tool.
  Each fast-path row is first proven with a launcher that cannot start node, and a row whose proof fails fails the run (every row
  passed on both builds). The node-path row turns the fast path off (`MBX_HOOK_FASTPATH=0`) to show what it saves.
- **MCP**: an SDK client calls the tool over stdio. The server is either an in-process `agentmbx mcp` (MBX_MCP_RELAY=0) or the
  `sh` + `nc` launcher shim that relays to the server hosted in the daemon.
- **E2E**: the clock starts when A calls `mbx_send` (kind request) and stops when B's fake Claude inbox socket gets the wake post.
  Before each trial the bench clears the 30 s per-agent batching window and staggers the start over 2 s.
- **Cold start**: from spawning a fresh mailbox's server to its `initialize` answer.
- **RSS**: the median of 5 `ps` samples. Daemon RSS "after the run" comes after 62 relayed sessions were opened and closed.

### Reading the noise

The two builds run one after the other, so a load change between them moves every row. In this run the baseline's process floor
(`node -e 0`) was 123 ms against the current build's 81 ms: the CLI rows' "1.4-2x faster" above is mostly that, not code. A second
run 5 minutes later (`--only cli,hook,cold`, load 9) had the floor the other way round (94 against 104 ms) and gave CLI verbs from
1.16x slower (`--version`) to 1.17x faster (ack), hooks 1.06-1.32x slower, and cold start 1.25x (in-process) and 4.33x (relay) faster.
Only gains that survive both runs are claimed below. For the CLI, an interleaved A/B (25 rounds, the two builds alternating, load 9)
isolates the start-up change:

| CLI start-up, interleaved A/B | 0.5.93 p50 | 0.5.100 p50 |
|---|---|---|
| `node -e 0` (floor, same for both) | 106.1 | 106.1 |
| `agentmbx --version` | 192.2 | 152.4 |
| `agentmbx --version`, compile cache off (`NODE_DISABLE_COMPILE_CACHE=1`) | | 169.6 |
| `import dist/cli.js`, in-process, no compile cache | 85.0 | 68.4 |

That is 86 ms above the floor down to 46 ms: about 17 ms from node's compile cache (`bin/agentmbx.js`) and about 17-23 ms from
loading the daemon, doctor, relay-operator, login, retention, pairing and mDNS modules only in the verbs that use them (`src/cli.ts`:
142 modules and 3.6 MiB down to 120 modules and 3.0 MiB). Every verb pays it, so `whoami`, `inbox`, `send`, `read` and `ack` save
the same 35-40 ms, which is 15-20% of a call and inside the run-to-run noise of the table above.

### What changed and what did not, honestly

- **100x: send-to-wake.** 930 ms p50 to 5.0 ms in-process (185x) and 961 to 10.2 ms through the relay shim (94x), p95 1.4 s to
  43-44 ms (T949 wakes on commit instead of a 1.5 s poll; T954 cut the relay's process lookup). This is the one flow that moved by
  orders of magnitude, and it is the flow that decides how fast an idle agent notices mail.
- **10x and more: a new path, not the old one.** An agent that moves from the CLI to MBXRPC1 goes from about 210 ms to 5.3 ms for
  inbox (40x) and from about 190 ms to 8.4 ms for send (23x). A one-shot MBXRPC1 connection is now 9.9 ms (51 ms in 0.5.98, T950),
  so CLEO's connection-per-request shape is about 20x faster than the CLI too.
- **4x: relay-shim cold start** (T957): 190 ms to 44-51 ms in both runs. Profiled with timestamps on the daemon's side (median of 10,
  ms after the client spawned the shim): the shim's header arrived at 16 ms, the registration's full `ps` table (a synchronous 23 ms
  that blocks the daemon's event loop) ended at 39, its `lsof -p` peer proof at 90, the shim connected its session socket at 96, and
  the session socket's second table and lsof ended at 171; `initialize` was answered 1 ms later. Both proofs now ask the kernel
  (T950's `LOCAL_PEERPID` check, about 5 ms) and walk the holder's parents with one `ps -p` per hop. The same timestamps afterwards:
  header 16, registration proven 25-27, session socket 32, proven 40. The remaining 16 ms before the header is the shim itself (`sh`,
  two `base64` pipelines for the folder and environment). The checks are the old ones: the registration and the session connection must
  still come from the shim or its descendants (a holder whose pid was reborn between the kernel read and `ps` is refused), and the
  shim's claimed parent must be its real one: read with one `ps -p`, and if that read fails, from a fresh full table, refusing when
  neither answers (in review of the first version a failed read skipped this check; tests now cover a forged parent, a failed read
  and a reborn holder). A full-table and lsof fallback stays for no perl, Linux, or a holder the kernel cannot prove.
- **1.25-1.4x: in-process MCP cold start**, 224-234 ms to 163-179 ms in both runs: the same compile cache and lazy imports.
- **Unchanged: hooks and tool calls.** The Claude prompt and Stop fast paths answer in 13-20 ms and the post-tool sh path in 17-23 ms
  on both builds (0.5.93 already had them); the node hook they replace costs 320-430 ms. MCP tool calls stay at 0.5-3.6 ms on both.
- **Memory: unchanged idle, larger after many sessions.** The idle daemon is 90 MB on both. After hosting 62 relayed sessions the
  current daemon holds 24 MB more than 0.5.93 (171 against 147 MB), as in the T942 run (21 MB).

### Per agent turn

A Claude turn with T tool calls runs one prompt hook, T post-tool hooks and one Stop hook. With nothing new to say (the common case):
about 14 + 18 T + 13 ms, so **about 210 ms for a 10-tool turn on both builds**, all of it shell start-ups (sh, nc, awk, cat), none of
it node. Each MCP mailbox call adds 1-3 ms. Without the fast paths the same turn would start node 12 times (about 4.5 s). When mail
arrives mid-turn, the post-tool hook asks the daemon (MBXPOST1) instead, and the idle-session wake now lands in 5-10 ms instead of
about 1 s. A session start through the relay costs about 50 ms (190 ms in 0.5.93).

## The 3 biggest remaining latency costs

1. **The post-tool hook, 17-23 ms on every tool call.** `claude-posttool.sh` decides "nothing new" with no node, but it still forks
   `sh`, an `awk` that scans the hook JSON for `session_id`, and two `cat`s for the marker files. It is the only per-tool-call cost and
   it scales with the turn: 180 ms of a 10-tool turn. Builtins (`read` for the marker files) and a cheaper `session_id` match would
   cut the forks; Claude passing the session id in the environment would remove the scan.
2. **A CLI call still costs 190-280 ms, about 100 ms above the node floor.** About 45-70 ms is module load even after T957: `node.ts`,
   `core.ts` and `mcp.ts` import each other (core imports mcp for three warning helpers; mcp imports setup and its TOML parser), so
   any verb loads about 120 modules including the 740 KiB zod chunk. The verb body adds 60-80 ms (store open, lease and process
   checks). Splitting the core/mcp knot is the next step for the CLI; callers that can hold a connection skip all of it with MBXRPC1.
3. **The in-process MCP server's cold start, 165-180 ms**, against 45-50 ms through the relay: a node start and the full module graph,
   on Linux (where the relay is off by default) and wherever MBX_MCP_RELAY=0. The relay's own 45 ms is now the shim's 16 ms of `sh`
   and `base64` start-up, one `nc` per socket and about 8 ms of kernel and `ps` proof per connection.

Not measured: Linux (the relay and MBXRPC1 peer check are macOS-only), LAN or relay (cross-host) delivery, and stores with a large
backlog. Each world starts empty.
