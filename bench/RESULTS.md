# AgentMBX whole-integration benchmark (T942)

Reproduce with `node bench/integration.ts --n 30 --baseline <dir>`, where `<dir>` is an installed package
(`npm i --prefix <tmp> agentmbx@0.5.93`, then `<tmp>/node_modules/agentmbx`). Each build runs in its own temp
MBX_HOME, HOME and XDG dirs with its own `agentmbx daemon` (loopback port, no mDNS, no update check). Children get an
environment built from PATH alone, so nothing reads `~/.local/share/agentmbx` or reaches the live daemon. The current
build is this checkout's `dist/` (`bin/agentmbx.js` without AGENTMBX_DEV), the same code npm installs.

## Results

Machine: Mac17,16 (Apple M5 Pro, 18 cores, 64 GB), macOS 27.2.1, node v26.12.1.
Measured at 2026-12-21 19:34Z on Apple M5 Pro (18 cores, 64 GB), darwin arm64, node v26.12.1, load average 2.78 3.47 3.61; N=30 timed runs per flow after 3 warm-up runs. Times in ms.
The current build ran first, then the baseline, on the same machine a few minutes apart.

| Flow | Baseline 0.5.93 p50 / p95 | Current 0.5.98 p50 / p95 | Current max | Speedup (p50) |
|---|---|---|---|---|
| RSS daemon idle at start (MB) | 90.4 MB | 90.7 MB |  | no change |
| node -e 0 (process floor) | 73.6 / 79.3 | 75.6 / 79.0 | 79.6 | no change |
| CLI module load only (import dist/cli.js) | 139.4 / 156.2 | 140.8 / 146.8 | 147.3 | no change |
| CLI --version | 137.3 / 140.5 | 147.2 / 158.4 | 159.8 | 1.07x slower |
| CLI whoami --json | 217.8 / 235.7 | 227.3 / 239.4 | 239.8 | no change |
| CLI send | 264.5 / 289.2 | 234.3 / 247.1 | 256.0 | 1.13x faster |
| CLI inbox --json | 248.4 / 272.9 | 216.3 / 249.3 | 252.6 | 1.15x faster |
| CLI read | 239.3 / 311.4 | 218.8 / 230.6 | 230.7 | 1.09x faster |
| CLI ack | 261.7 / 299.7 | 224.5 / 251.0 | 251.2 | 1.17x faster |
| MBXRPC1 version | n/a | 0.0 / 0.1 | 0.3 | n/a |
| MBXRPC1 status | n/a | 2.1 / 2.7 | 2.7 | n/a |
| MBXRPC1 inbox | n/a | 4.0 / 4.7 | 5.2 | n/a |
| MBXRPC1 send | n/a | 5.9 / 7.8 | 8.1 | n/a |
| MBXRPC1 status, new connection per call | n/a | 51.0 / 58.3 | 72.1 | n/a |
| MCP mbx_inbox (in-process) | 0.5 / 0.7 | 0.7 / 1.0 | 1.0 | 1.27x slower |
| MCP mbx_send (in-process) | 1.6 / 1.9 | 1.6 / 2.1 | 3.3 | 1.05x slower |
| MCP mbx_inbox (relay shim) | 0.6 / 0.7 | 0.6 / 0.8 | 1.5 | no change |
| MCP mbx_send (relay shim) | 1.4 / 2.4 | 1.4 / 1.8 | 2.2 | no change |
| E2E send to wake (in-process MCP) | 924.4 / 1395.3 | 936.8 / 1403.0 | 1438.9 | no change |
| E2E send to wake (relay shim) | 985.1 / 1474.4 | 888.2 / 1419.2 | 1438.8 | 1.11x faster |
| MCP cold start to initialize (in-process) | 174.8 / 180.3 | 178.5 / 194.5 | 205.4 | no change |
| MCP cold start to initialize (relay shim) | 169.6 / 196.7 | 167.3 / 200.2 | 206.0 | no change |
| RSS idle in-process MCP server (MB) | 103.6 MB | 105.6 MB |  | no change |
| RSS daemon after the run (MB) | 158.8 MB | 179.6 MB |  | 1.13x larger |

How to read it:

- **CLI**: one `node bin/agentmbx.js <verb>` process per call, under the caller's lease (`--as --cli --session`).
- **MBXRPC1**: one persistent connection to `mcp.sock`. The CLI has no `status` row, so compare `inbox` and `send` with their
  CLI rows. 0.5.93 has no MBXRPC1, so its column says n/a.
- **MCP**: an SDK client calls the tool over stdio. The server is either an in-process `agentmbx mcp` (MBX_MCP_RELAY=0) or the
  `sh` + `nc` launcher shim that relays to the server hosted in the daemon.
- **E2E**: the clock starts when A calls `mbx_send` (kind request) and stops when B's fake Claude inbox socket gets the wake
  post. The socket is named `<parent pid>.sock`, as Claude names its own (the session-wake-shim test uses the same mechanism).
  Before each trial the bench clears the 30 s per-agent batching window and staggers the start over 2 s, so the trials sample
  the push poll's phase evenly.
- **Cold start**: from spawning a fresh mailbox's server to its `initialize` answer.
- **RSS**: the median of 5 `ps` samples. Daemon RSS "after the run" comes after 62 relayed sessions were opened and closed.

### What changed and what did not, honestly

- **The only large gain is the new path, not the old ones.** An agent that moves from the CLI to MBXRPC1 on a persistent
  connection goes from 216 ms to 4.0 ms for inbox (about 54x) and from 234 ms to 5.9 ms for send (about 40x). Every flow
  that also exists in 0.5.93 is roughly where it was.
- **CLI verbs: within noise.** send, inbox, read and ack came out 1.09-1.17x faster at p50 in this run, and whoami showed no
  change. An earlier run of the same harness 10 minutes before (load average 4.5) gave 1.05-1.26x faster. Neither run gives
  more than about 10-15% of signal, so treat the CLI as unchanged. `--version` was 7% slower in this run and 7% faster in the
  earlier one, which is noise.
- **MCP tool calls: unchanged.** Both builds stay at 0.5-1.6 ms p50 in-process and through the relay. The in-process
  mbx_inbox row (0.5 to 0.7 ms) reads 1.27x slower, but the gap is 0.2 ms and flipped to 1.55x faster in the earlier run.
- **E2E wake: unchanged in-process. The relay is 1.11x faster** (985 to 888 ms p50) because T937's shim posts the wake itself.
  Both builds stay bound by the 1.5 s push poll (see the first cost below).
- **Cold start: unchanged** at about 170-180 ms on both paths.
- **Memory: the idle MCP server is unchanged** at about 104 MB. The idle daemon is unchanged at about 90 MB. **After
  hosting 62 relayed sessions, the current daemon holds 21 MB more than 0.5.93** (180 MB against 159 MB; the earlier run gave
  185 MB against 160 MB). The daemon does not give that memory back after the sessions close.

## The 3 biggest remaining latency costs

1. **The wake push is a 1.5 s poll: about 930 ms p50 and 1.4 s p95 from send to wake.** In `src/mcp.ts`, the server's push
   timer (`setInterval(..., 1500)`, both in-process and daemon-hosted) is the only thing that notices new mail for a Claude
   session. The E2E samples are spread evenly over 0-1.5 s, plus about 2 ms of send (p50 ≈ 1500/2 + send, max 1439 ms). The
   store write itself takes 1.4-1.6 ms (the mbx_send rows). That puts about 99% of delivery latency in waiting for the next
   tick. A wake signalled from the send's commit, with the poll kept as a fallback, would bring this to a few ms.
2. **A CLI call costs 215-235 ms, and about 140 ms of that is spent before the verb starts.** The bare node process takes
   74 ms (`node -e 0`). Importing `dist/cli.js` with no command brings that to 140 ms: every verb eagerly loads 140 modules and
   3.5 MiB of source. A CPU profile of the import puts most of its self time in the ESM loader's compile and link
   (`node:internal/modules/esm/utils`, about 30 ms). The verb body adds about 80 ms more (whoami 227 against --version 147),
   for opening the store and checking the lease and process. Lazy-loading each verb's modules would cut the 66 ms import share.
   Callers that can hold a connection (CLEO, hooks) skip all of it with MBXRPC1.
3. **A one-shot MBXRPC1 connection costs 51 ms against 2 ms on a held connection.** Each new connection proves its peer with
   `lsof -n -b -w -U -F pfdn` (`peerPid` in `src/mcp-relay.ts`). That command lists every unix socket on the host: about
   7,300 lines over about 1,400 processes, taking 40 ms on its own (`/usr/bin/time`, 5 runs). The cost grows with the
   host's process count. A caller that opens one connection per request (CLEO's current shape) pays it every time.
   Relay-shim registration uses a narrower `lsof -p` plus a `ps` table (`peerUnder`) instead, which is not separated here. LOCAL_PEERPID (`getsockopt` on the accepted socket) would give the same answer in
   microseconds without a scan, if it can be reached from node, for example through a tiny native helper.

Not measured: Linux (the relay and MBXRPC1 peer check are macOS-only), LAN or relay (cross-host) delivery, and stores with a
large backlog. Each world starts empty.
