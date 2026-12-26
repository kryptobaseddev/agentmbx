// T836: the daemon hosts each session's MCP server; the session keeps only a tiny shell shim.
// A per-session `agentmbx mcp` used to load the store, the MCP SDK, zod and every tool: about 50 MB of real memory
// (macOS footprint) per agent session, 25 sessions at once on the owner's Mac. Under the relay the session runs the
// launcher's shim (sh + nc, a few MB), which registers on <home>/mcp.sock with its pid, its parent (the harness), its
// folder and its environment, then pipes the client's stdio over <home>/r/<pid>.sock. The daemon runs the same
// runMcp for it, against the daemon's own store connection, with that session's process context (McpProc).
// The session socket file is the session's life: the daemon removes it when the session ends, so a shim whose
// connection dropped while the file is still there knows the daemon restarted, and registers again.
import { execFile, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { readdir, readlink } from "node:fs/promises";
import { endianness } from "node:os";
import { createConnection, createServer } from "node:net";
import { join } from "node:path";
import { inspectLeaseProcess, IdentityLeases } from "./identity-leases.js";
import { runMcp } from "./mcp.js";
import { relaySessionDir, relayWakePath } from "./mcp-lifecycle.js";
export { relaySessionDir };
import { expireProcTables, LSOF, procTable, readProcsFreshAsync, recordedStartEpochMs } from "./proc.js";
import { boundHookAgent, controlKey, runPromptFastPath } from "./prompt-hook.js";
import { agyHookInput, agyStopEligible } from "./agy-hook.js";
import { agyWatcherNote, hookMailLines, hookText, unackedDeliveries } from "./hook-lines.js";
import { readPostToolMarker, writePostToolLast } from "./posttool.js";
import { activityKey } from "./identity-availability.js";
import { delegationNote } from "./policy.js";
import { logHookSkip } from "./hook-entry.js";
import { stopDecision } from "./stop-hook.js";
import { startRpcHost } from "./daemon-rpc.js";
import { hasCarriedKeys } from "./mcp-handover.js";
export const relayControlPath = (home) => join(home, "mcp.sock");
export const relaySessionPath = (home, pid) => join(relaySessionDir(home), `${pid}.sock`);
const HEADER_MAX = 1 << 20;
const LIVENESS_MS = 5_000, REAPED_MS = 50;
/**
 * T973 review: the launcher's nc gives up 2 s after it starts, then runs the node hook with the same input. An answer the daemon
 * commits after that is written to a socket nobody reads, and the node hook then finds its markers moved (a lost notice or Stop
 * continuation). So every hook answer must finish inside the shim's window, counted from the earlier of the connection's accept
 * and the shim's own clock: the launcher sends `date +%s` as a trailing field, because a daemon loop held by an earlier request
 * accepts a queued connection late. A whole-second stamp only moves the end earlier, never later. Store waits are cut to what is
 * left, a request with under HOOK_MARGIN_MS left answers `full` at once, and nothing commits past the window less the margin.
 */
export const SHIM_WAIT_MS = 2000, HOOK_MARGIN_MS = 300;
/** The epoch ms by which this hook answer must have committed, or null when it has no time left (answer `full`). */
export function hookWindowEnd(acceptedAt, stamp, now = Date.now()) {
    const shim = stamp !== undefined && /^\d{1,12}$/.test(stamp) ? Number(stamp) * 1000 : Infinity;
    const end = Math.min(acceptedAt, shim) + SHIM_WAIT_MS - HOOK_MARGIN_MS;
    return end - now >= HOOK_MARGIN_MS ? end : null;
}
/**
 * T898: the Claude prompt hook answered by the daemon, so the launcher's sh + nc replaces a node start on every prompt.
 * `MBXHOOK1 <provider pid> <base64 hook JSON> [<shim epoch s>]` → `ok` (answered, nothing to say), `ok <base64 output>` or `full` (run the node hook).
 * It runs the same read-only fast path with bounded store waits. Trust: the provider pid is the caller's claim, as the hook's own
 * parent was; any process of this user can already read the store and the hook state files, so this grants nothing new.
 */
export function promptHookAnswer(home, line, acceptedAt = Date.now()) {
    const [magic, ppid, b64, stamp, ...rest] = line.trim().split(" ");
    const pid = /^\d{1,10}$/.test(ppid ?? "") ? Number(ppid) : NaN;
    if (magic !== "MBXHOOK1" || rest.length || !(pid > 1) || !b64)
        return "full\n";
    const end = hookWindowEnd(acceptedAt, stamp);
    if (end === null)
        return "full\n";
    let input;
    try {
        input = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
    }
    catch {
        return "full\n";
    }
    if (!input || typeof input !== "object" || Array.isArray(input))
        return "full\n";
    let out = "";
    try {
        if (!runPromptFastPath({ home, deadlineMs: end - Date.now(), input: input, ppid: pid, out: (t) => { out += t; } }))
            return "full\n";
    }
    catch (e) {
        if (!/database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i.test(String(e?.message)))
            return "full\n";
        logHookSkip(home, `skipped hook prompt --cli claude (daemon): store busy (${e.message})`);
        return "ok\n";
    }
    return out ? `ok ${Buffer.from(out, "utf8").toString("base64")}\n` : "ok\n";
}
/**
 * T899, T923, T973: the bound-session hooks answered by the daemon on its own store connection, with the node hook's own decisions
 * (src/hook-lines.ts, src/stop-hook.ts), so the launcher's sh + nc replaces a node start. `<WORD> <provider pid> <base64 hook JSON>`
 * → `ok` (answered, nothing to say), `ok <base64 output>` or `full` (run the node hook with the same input). The word names the
 * provider and the event, so one provider's semantics and output shape never apply to another's input.
 *
 * Full, so the node hook decides: an unknown word, bad input, a session not bound to this provider process (binding, lease and
 * session row must agree, the binding's provider pid is the shim's parent, and its MCP holder is alive with the recorded birth), a
 * prompt whose resume entry is not taken yet (the resume notice is the node hook's), and any error, a busy store included. The
 * decision and all its writes are one transaction, rolled back before any `full`, and it never commits after the shim's window
 * (hookWindowEnd), so a node fallback always decides from the same store state. The launcher keeps environment-dependent hooks
 * (MBX_STOP_DIGEST, MBX_SELF_WATCH) on node, so the daemon decides with none of its own: digest off, no watch override.
 * Trust as for MBXHOOK1: any process of this user can already read the store and the hook state files.
 */
const PROVIDER_WORDS = {
    MBXPOST1: { cli: "claude", event: "post-tool" },
    MBXSTOP1: { cli: "claude", event: "stop" },
    MBXCODEXHOOK1: { cli: "codex", event: "prompt" },
    MBXCODEXSTOP1: { cli: "codex", event: "stop" },
    MBXAGYHOOK1: { cli: "agy", event: "prompt" },
    MBXAGYPOST1: { cli: "agy", event: "post-tool" },
    MBXAGYSTOP1: { cli: "agy", event: "stop" },
};
export const isProviderHookLine = (buf) => Object.hasOwn(PROVIDER_WORDS, buf.slice(0, buf.indexOf(" ")));
export function providerHookAnswer(node, line, acceptedAt = Date.now()) {
    const [magic, ppid, b64, stamp, ...rest] = line.trim().split(" ");
    const word = Object.hasOwn(PROVIDER_WORDS, magic ?? "") ? PROVIDER_WORDS[magic] : undefined;
    const pid = /^\d{1,10}$/.test(ppid ?? "") ? Number(ppid) : NaN;
    if (!word || rest.length || !(pid > 1) || !b64)
        return "full\n";
    const { cli, event } = word;
    let input;
    try {
        input = JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
    }
    catch {
        return "full\n";
    }
    if (!input || typeof input !== "object" || Array.isArray(input))
        return "full\n";
    if (cli === "agy")
        input = agyHookInput(input);
    const raw = cli === "claude" ? input.session_id : input.session_id ?? input.sessionId ?? input.thread_id;
    if (typeof raw !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(raw))
        return "full\n";
    const sid = raw;
    const end = hookWindowEnd(acceptedAt, stamp);
    if (end === null)
        return "full\n";
    let after = null;
    const prior = node.store.busyTimeout();
    try {
        // The MCP holder of a shared or Codex binding must be the live process the binding names (pid and birth), read before the
        // write lock (T968); the transaction re-checks that the binding and its lease still name that holder.
        let holder = null;
        if (cli !== "claude") {
            const d = JSON.parse(node.store.get(controlKey(cli, sid)) ?? "null");
            if (!d || typeof d.mcp_pid !== "number" || typeof d.mcp_start !== "string")
                return "full\n";
            const ev = inspectLeaseProcess(d.mcp_pid);
            if (ev.alive !== true || ev.start !== d.mcp_start)
                return "full\n";
            holder = { pid: d.mcp_pid, start: d.mcp_start };
        }
        // Store waits end with the shim's window (as daemon-rpc.ts bounds them by the caller's deadline), never the 5 s default.
        const left = end - Date.now();
        if (left < 1)
            return "full\n";
        node.store.setBusyTimeout(left);
        const out = node.store.tx(() => {
            const bound = boundHookAgent(node.store.db, cli, sid, pid);
            if (!bound)
                return null;
            const { agent, session } = bound;
            if (holder) {
                const d = JSON.parse(node.store.get(controlKey(cli, sid)) ?? "null");
                if (d?.mcp_pid !== holder.pid || d?.mcp_start !== holder.start)
                    return null;
            }
            // The first bound prompt of each entry carries the resume notice and records the entry: that is the node hook's job.
            if (event === "prompt" && node.store.get(`resume-entry:${cli}:${session.pid}`) !== `${session.pid_start ?? "?"} ${sid}`)
                return null;
            node.store.set(activityKey(agent), JSON.stringify({ at: Date.now(), shared: cli !== "claude" }));
            let text = "";
            if (event === "stop")
                text = cli === "agy" && !agyStopEligible(input) ? "" : stopDecision(node, cli, agent, sid, false);
            else if (event === "post-tool") {
                // Read the marker BEFORE the mailbox query (T342 review medium 1): a delivery committing after it bumps it again.
                const marker = readPostToolMarker(node.home, cli, sid);
                after = () => { if (marker !== null)
                    writePostToolLast(node.home, cli, sid, marker); };
                const key = `toolseen:${cli}:${sid}:${agent}`;
                const previous = new Set(JSON.parse(node.store.get(key) ?? "[]"));
                const ids = unackedDeliveries(node, agent).filter((r) => r.state !== "read").map(r => `${agent}:${r.msg_id}`);
                const snapshot = JSON.stringify(ids);
                if (snapshot !== node.store.get(key))
                    node.store.set(key, snapshot);
                if (ids.some((id) => !previous.has(id))) {
                    const lines = hookMailLines(node, cli, "post-tool", agent, sid, input);
                    if (lines.length)
                        text = hookText(cli, "PostToolUse", lines.join("\n"));
                }
            }
            else {
                const lines = hookMailLines(node, cli, "prompt", agent, sid, input);
                if (cli === "agy") {
                    const w = agyWatcherNote(node, agent, sid, () => !!delegationNote(node.store.db, agent, node.host), {});
                    if (w)
                        lines.push(w);
                }
                if (lines.length)
                    text = hookText(cli, "UserPromptSubmit", lines.join("\n"));
            }
            if (Date.now() > end)
                throw new Error("too slow: the launcher may have run the node hook");
            return text;
        });
        if (out === null)
            return "full\n";
        after?.();
        return out ? `ok ${Buffer.from(out, "utf8").toString("base64")}\n` : "ok\n";
    }
    catch {
        return "full\n";
    } // rolled back: no marker moved
    finally {
        try {
            node.store.setBusyTimeout(prior);
        }
        catch { /* closed */ }
    }
}
/** T899 (MBXPOST1) and T923 (MBXSTOP1): the Claude words, now answered by providerHookAnswer. */
export const postToolAnswer = providerHookAnswer, stopAnswer = providerHookAnswer;
/** `MBXRELAY1 <pid> <ppid> <reconnects> <base64 cwd> <base64 env -0>` */
export function parseRelayHeader(line) {
    const [magic, pid, ppid, n, cwd, env, ...rest] = line.trim().split(" ");
    const int = (s) => /^\d{1,10}$/.test(s ?? "") ? Number(s) : NaN;
    if (magic !== "MBXRELAY1" || rest.length || !(int(pid) > 1) || !(int(ppid) >= 1) || !(int(n) >= 0) || !cwd || env === undefined)
        throw new Error("bad relay header");
    const vars = {};
    for (const kv of Buffer.from(env, "base64").toString("utf8").split("\0")) {
        const i = kv.indexOf("=");
        if (i > 0)
            vars[kv.slice(0, i)] = kv.slice(i + 1);
    }
    return { pid: int(pid), ppid: int(ppid), resumed: int(n) > 0, // T936: launchers before 0.5.95 sent `pwd -P | base64`, so the decoded cwd ends in pwd's newline; drop that one.
        cwd: Buffer.from(cwd, "base64").toString("utf8").replace(/\n$/, ""), env: vars };
}
/** Is the process at the other end of `sock` the shim `pid` or one of its descendants (the shim's nc)? macOS: the client's
 *  lsof name is `-><address>` where the address is the daemon's accepted socket. Anything unreadable is a no. */
export function peerUnder(sock, pid, t) {
    const fd = sock._handle?.fd;
    if (typeof fd !== "number" || fd < 0 || !t.size)
        return Promise.resolve(false);
    const under = (c) => { for (let x = c, i = 0; x > 1 && i < 4; x = t.get(x)?.ppid ?? 0, i++)
        if (x === pid)
            return true; return false; };
    const candidates = [...t.keys()].filter(under);
    if (!candidates.length)
        return Promise.resolve(false);
    return new Promise((resolve) => execFile(peerSeams.lsof, ["-n", "-U", "-F", "pfdn", "-a", "-p", [process.pid, ...candidates].join(",")], { timeout: 3_000, env: { ...process.env, LC_ALL: "C" } }, (_err, out) => {
        // lsof exits 1 when some pid has no unix socket; its output still lists the rest.
        let p = 0, f = "", own = "";
        const peers = [];
        for (const line of String(out ?? "").split("\n")) {
            const k = line[0], v = line.slice(1);
            if (k === "p")
                p = Number(v);
            else if (k === "f")
                f = v;
            else if (k === "d" && p === process.pid && f === String(fd))
                own = v;
            else if (k === "n" && p !== process.pid)
                peers.push({ p, n: v });
        }
        resolve(!!own && peers.some(x => x.n === `->${own}` && candidates.includes(x.p)));
    }));
}
/** Test seams: the perl that reads it (null: no kernel read; on macOS lsof answers), and the lsof. Production never reassigns them. */
export const peerSeams = {
    perl: (process.platform === "darwin" || process.platform === "linux") && existsSync("/usr/bin/perl") ? "/usr/bin/perl" : null, lsof: LSOF
};
/** Cap on the candidate's fds scanned; a longer table is read only this far, and a miss falls back to lsof. */
export const KERNEL_PEER_FDS = 4096;
// The perl, on stdin (a duplicate of the daemon's accepted socket). syscall 336 is proc_info: call 2 PIDINFO (flavor 1 LISTFDS,
// 3 TBSDINFO), call 3 PIDFDINFO (flavor 3 SOCKETINFO). Offsets are the stable ABI of <sys/proc_info.h> (struct socket_fdinfo:
// soi_pcb 168, soi_kind 256, unsi_conn_pcb 272; struct proc_bsdinfo: pbi_status 4, pbi_pid 12, pbi_start 120). Numbers only are
// passed to syscall (perl passes a string as a pointer, so $$ is numified).
//  1. getsockopt(SOL_LOCAL, LOCAL_PEERPID): the peer socket's last_pid, the candidate.
//  2. Our end's unsi_conn_pcb: the peer socket's pcb. t0 is taken next.
//  3. The candidate's socket fds (at most KERNEL_PEER_FDS): one whose soi_pcb is that pcb holds the peer end (lsof's evidence).
//  4. The candidate's birth, read after: not a zombie, and born before t0. Any step failing exits nonzero: nothing is named.
const KERNEL_PEER_PL = [
    'use Time::HiRes ();',
    'my $v = getsockopt(STDIN, 0, 2); defined $v && length($v) >= 4 or exit 2; my $p = unpack("i", $v); $p > 0 or exit 2;',
    'sub so { my $b = "\\0" x 2048; my $n = syscall(336, 3, $_[0], 3, $_[1], $b, 2048); $n >= 280 && unpack("l", substr($b, 256, 4)) == 3 ? $b : undef }',
    'my $me = so(0 + $$, 0) or exit 4; my $peer = unpack("Q", substr($me, 272, 8)); $peer or exit 4;',
    'my $t0 = int(Time::HiRes::time() * 1e6);',
    `my $l = "\\0" x (8 * ${KERNEL_PEER_FDS}); my $n = syscall(336, 2, $p, 1, 0, $l, length $l); $n > 0 or exit 5; my $held = 0;`,
    'for my $i (0 .. int($n / 8) - 1) { my ($fd, $t) = unpack("l L", substr($l, $i * 8, 8)); next unless $t == 2; my $s = so($p, $fd) or next; if (unpack("Q", substr($s, 168, 8)) == $peer) { $held = 1; last } }',
    '$held or exit 6;',
    'my $b = "\\0" x 136; syscall(336, 2, $p, 3, 0, $b, 136) == 136 or exit 3;',
    'unpack("L", substr($b, 12, 4)) == $p && unpack("L", substr($b, 4, 4)) != 5 or exit 3;',
    'my ($s, $u) = unpack("Q Q", substr($b, 120, 16)); $s * 1e6 + $u < $t0 or exit 7; print "$p $s $u";',
].join(" ");
/** T950: the kernel's answer for `sock`, from /usr/bin/perl given a duplicate of its fd as stdin, in a clean environment (no
 *  PERL5OPT or PERL5LIB). The duplicate shares the socket's open file description, and the child's stdio setup clears its
 *  O_NONBLOCK, so the caller must keep `sock` paused and write nothing until this settles; it restores non-blocking mode on every
 *  exit (close, error, timeout kill). ~5 ms against lsof's ~50 ms system-wide scan. No perl, an fd-less or unconnected socket,
 *  a candidate not proven to hold the peer end, or any failure: null. */
export function kernelPeer(sock, timeoutMs = 500) {
    const handle = sock._handle, fd = handle?.fd;
    const perl = peerSeams.perl;
    if (process.platform === "linux")
        return perl && typeof fd === "number" && fd >= 0 ? linuxKernelPeer(perl, fd, timeoutMs) : Promise.resolve(null);
    if (!perl || typeof fd !== "number" || fd < 0 || typeof handle?.setBlocking !== "function")
        return Promise.resolve(null);
    return new Promise((resolve) => {
        let out = "", settled = false;
        const done = (v) => { if (settled)
            return; settled = true; try {
            handle.setBlocking(false);
        }
        finally {
            resolve(v);
        } };
        try {
            const c = spawn(perl, ["-e", KERNEL_PEER_PL], { stdio: [fd, "pipe", "ignore"], env: { LC_ALL: "C" }, timeout: Math.max(1, timeoutMs), killSignal: "SIGKILL" });
            c.stdout?.on("data", (d) => { out += d; });
            c.on("error", () => done(null));
            c.on("close", (code) => {
                const [pid, sec, usec] = out.trim().split(" ").map(Number);
                done(code === 0 && Number.isInteger(pid) && pid > 0 && Number.isFinite(sec) && Number.isFinite(usec) ? { pid: pid, bornUs: sec * 1e6 + usec } : null);
            });
        }
        catch {
            done(null);
        }
    });
}
// T1038: Linux, the same proof with no lsof. /proc/net/unix names no peer, so the kernel is asked. The perl gets the accepted
// socket as fd 3 (the child's stdio setup clears O_NONBLOCK on fds 0-2 only, so the daemon's socket is never made blocking):
//  1. getsockopt(SOL_SOCKET 1, SO_PEERCRED 17): struct ucred, the pid that connected (set by the kernel, not the client): the candidate.
//  2. fstat: our socket's inode. 3. NETLINK_SOCK_DIAG (16, SOCK_DGRAM 2, protocol 4): SOCK_DIAG_BY_FAMILY (20), NLM_F_REQUEST, for
//     that inode (unix_diag_req: AF_UNIX, states ~0, ino, UDIAG_SHOW_PEER 4, cookie ~0 ~0). It prints the pid, inode and raw reply;
//     unixDiagPeer reads the peer inode from it, and the candidate must hold that inode now (procHoldsSocket), then its birth is read.
const LINUX_PEER_PL = [
    'open(my $s, "+<&=", 3) or exit 2; my $c = getsockopt($s, 1, 17); defined $c && length($c) >= 12 or exit 2;',
    'my ($p) = unpack("i", $c); $p > 0 or exit 2; my $ino = (stat $s)[1] or exit 4;',
    'socket(my $nl, 16, 2, 4) or exit 4; my $q = pack("C C S L L L L L", 1, 0, 0, 0xffffffff, $ino, 4, 0xffffffff, 0xffffffff);',
    'send($nl, pack("L S S L L", 16 + length $q, 20, 1, 1, 0) . $q, 0) or exit 4; defined recv($nl, my $r, 8192, 0) or exit 4;',
    'print "$p $ino ", unpack("H*", $r);',
].join(" ");
const LE = endianness() === "LE";
/** T1038: the peer inode in a NETLINK_SOCK_DIAG reply about unix socket `ino` (nlmsghdr, unix_diag_msg, then rtattrs; UNIX_DIAG_PEER
 *  is type 2). Anything else (an NLMSG_ERROR, another inode, no peer attribute, a short or malformed reply): null. */
export function unixDiagPeer(r, ino) {
    const u16 = (o) => LE ? r.readUInt16LE(o) : r.readUInt16BE(o), u32 = (o) => LE ? r.readUInt32LE(o) : r.readUInt32BE(o);
    if (r.length < 32 || u16(4) !== 20)
        return null;
    const len = Math.min(u32(0), r.length);
    if (len < 32 || r[16] !== 1 || u32(20) !== ino)
        return null;
    for (let o = 32; o + 4 <= len; o += (u16(o) + 3) & ~3) {
        const al = u16(o);
        if (al < 4 || o + al > len)
            return null;
        if (u16(o + 2) === 2 && al >= 8)
            return u32(o + 4) || null;
    }
    return null;
}
/** T1038: does `pid` hold socket inode `peer` now? Its /proc fd links, at most `cap` of them. Unreadable, or not among them: false. */
export async function procHoldsSocket(pid, peer, cap = KERNEL_PEER_FDS, root = "/proc") {
    const dir = join(root, String(pid), "fd"), want = `socket:[${peer}]`;
    let fds;
    try {
        fds = await readdir(dir);
    }
    catch {
        return false;
    }
    if (fds.length > cap)
        return false;
    for (const f of fds)
        if (await readlink(join(dir, f)).catch(() => "") === want)
            return true;
    return false;
}
/** T1038: kernelPeer on Linux: SO_PEERCRED's pid, accepted only when it holds the peer end now (sock_diag's peer inode among its
 *  fds) and was born before that check began, as on macOS. The birth is the /proc read the RPC host uses. Any failure, or past
 *  `timeoutMs`: null. */
async function linuxKernelPeer(perl, fd, timeoutMs) {
    const until = Date.now() + Math.max(1, timeoutMs);
    const out = await new Promise((resolve) => {
        try {
            let o = "";
            const c = spawn(perl, ["-e", LINUX_PEER_PL], { stdio: ["ignore", "pipe", "ignore", fd], env: { LC_ALL: "C" }, timeout: Math.max(1, timeoutMs), killSignal: "SIGKILL" });
            c.stdout?.on("data", (d) => { o += d; });
            c.on("error", () => resolve(null));
            c.on("close", (code) => resolve(code === 0 ? o : null));
        }
        catch {
            resolve(null);
        }
    });
    const [p, i, hex] = (out ?? "").trim().split(" "), pid = Number(p), ino = Number(i);
    if (!Number.isSafeInteger(pid) || pid <= 0 || !Number.isSafeInteger(ino) || !hex || !/^(?:[0-9a-f]{2})+$/.test(hex))
        return null;
    const peer = unixDiagPeer(Buffer.from(hex, "hex"), ino), t0 = Date.now();
    if (!peer || !(await procHoldsSocket(pid, peer)) || Date.now() >= until)
        return null;
    const r = (await readProcsFreshAsync([pid], Math.max(1, until - Date.now()))).get(pid), born = r && r !== "gone" ? recordedStartEpochMs(r.start) : null;
    return born !== null && born < t0 && Date.now() < until ? { pid, bornUs: born * 1000 } : null;
}
/** T974: one perl per daemon reads shim pids on stdin and prints a pid when the kernel reports that process's exit: kqueue (syscall
 *  362) and kevent (363), EVFILT_PROC (-5) with NOTE_EXIT, EV_ADD|EV_ONESHOT|EV_RECEIPT (0x51). It fires at exit, before the harness
 *  reaps the shim. A pid already gone (ESRCH, 3) is printed at once. stdin (EVFILT_READ, -1) EOF stops it. */
const EXIT_WATCH_PL = [
    'my $kq = syscall(362); $kq >= 0 or exit 2; my $z = pack("q q", 0, 0);',
    'sub ch { my $c = pack("Q s S L q Q", $_[0], $_[1], $_[2], $_[3], 0, 0); my $o = "\\0" x 32; syscall(363, $kq, $c, 1, $o, 1, $z) == 1 or return -1; (unpack("Q s S L q Q", $o))[4] }',
    'ch(0, -1, 0x41, 0) == 0 or exit 3; $| = 1; my $buf = "";',
    'while (1) { my $ev = "\\0" x 512; my $n = syscall(363, $kq, 0, 0, $ev, 16, 0); if ($n < 0) { next if $!{EINTR}; exit 4 }',
    '  for my $i (0 .. $n - 1) { my ($id, $f) = unpack("Q s", substr($ev, $i * 32, 32));',
    '    if ($f == -1) { sysread(STDIN, $buf, 4096, length $buf) or exit 0; while ($buf =~ s/^(\\d+)\\n//) { my $p = $1; print "$p\\n" if ch(0 + $p, -5, 0x51, 0x80000000) == 3 } }',
    '    elsif ($f == -5) { print "$id\\n" } } }',
].join(" ");
/** T929: the one process at the other end of `sock`, from lsof's unix-socket peers (the same evidence as peerUnder, over every process,
 *  since the caller names no pid). -b skips the kernel calls that can block (and most of lsof's time); socket addresses still come.
 *  Unreadable, or a socket several processes share: null. On macOS an MBXRPC1 connection asks the kernel first (kernelPeer, T950). */
export function peerPid(sock, timeoutMs = 3_000) {
    const fd = sock._handle?.fd;
    if (typeof fd !== "number" || fd < 0)
        return Promise.resolve(null);
    // T1038: Linux asks the kernel only (SO_PEERCRED and sock_diag through perl, /proc for the holder); lsof is never run.
    if (process.platform === "linux")
        return kernelPeer(sock, Math.min(timeoutMs, 3_000)).then((k) => k?.pid ?? null);
    return new Promise((resolve) => execFile(peerSeams.lsof, ["-n", "-b", "-w", "-U", "-F", "pfdn"], { timeout: Math.max(1, Math.min(timeoutMs, 3_000)), maxBuffer: 64 << 20, env: { ...process.env, LC_ALL: "C" } }, (_err, out) => {
        let p = 0, f = "", own = "";
        const peers = [];
        for (const line of String(out ?? "").split("\n")) {
            const k = line[0], v = line.slice(1);
            if (k === "p")
                p = Number(v);
            else if (k === "f")
                f = v;
            else if (k === "d" && p === process.pid && f === String(fd))
                own = v;
            else if (k === "n" && p !== process.pid)
                peers.push({ p, n: v });
        }
        const pids = new Set(peers.filter(x => own && x.n === `->${own}`).map(x => x.p));
        resolve(pids.size === 1 ? [...pids][0] : null);
    }));
}
/** T957: peerUnder from the kernel. kernelPeer names the process holding the peer end (about 5 ms) and one `ps -p` per hop walks
 *  its parents up to the shim (about 2.5 ms each), in place of a full ps table and an lsof (about 75 ms on every registration
 *  and again on every session connection). The holder's ps birth must be the kernel's birth second, else its pid was reborn in
 *  between: refused. The same four hops as peerUnder. No kernel answer (no perl, off macOS, a holder not proven): peerUnder over
 *  a fresh table, as before. `sock` must be paused, with nothing written, until this settles (kernelPeer). */
export async function shimPeer(sock, pid, table = () => procTable(0)) {
    const k = await kernelPeer(sock);
    if (!k)
        return peerUnder(sock, pid, table());
    for (let x = k.pid, i = 0;; i++) {
        if (x === pid)
            return true;
        if (i === 3 || x <= 1)
            return false;
        const r = (await readProcsFreshAsync([x], 1000)).get(x);
        if (!r || r === "gone" || (i === 0 && Math.floor((recordedStartEpochMs(r.start) ?? NaN) / 1000) !== Math.floor(k.bornUs / 1e6)))
            return false;
        x = r.ppid;
    }
}
/** Listen for shims; returns the live sessions and a stop that ends them without telling the shims the sessions are over. */
export function startMcpRelay(node, opts = {}) {
    const run = opts.run ?? runMcp;
    // The shim must be a live child of the harness it names.
    // A fresh table: a shim that just started is not in a cached one. An unreadable table never ends a session.
    const table = opts.table ?? (() => procTable(0));
    const peer = opts.peer ?? ((sock, pid) => shimPeer(sock, pid, table));
    const rpc = startRpcHost(node, peerPid, { kernelPeer });
    const alive = (pid, ppid, t = table()) => !t.size || t.get(pid)?.ppid === ppid;
    const home = node.home, dir = relaySessionDir(home), sessions = new Map();
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    // A previous daemon's session files: keep the live shims' (they register again), drop the dead ones.
    const files = readdirSync(dir), procs = files.length ? table() : new Map();
    for (const f of files) {
        // T937: <pid>.sock, and the shim's <pid>.w.sock and <pid>.w.fifo. A dead shim's wake listener is told to stop first.
        const pid = Number(/^(\d+)\./.exec(f)?.[1]);
        if (procs.size && !(Number.isSafeInteger(pid) && procs.has(pid))) {
            if (f.endsWith(".w.sock"))
                pokeWake(join(dir, f), true);
            else
                try {
                    unlinkSync(join(dir, f));
                }
                catch { /* gone */ }
        }
    }
    const end = (s, over) => {
        if (s.ended)
            return;
        s.ended = true;
        if (sessions.get(s.pid) === s)
            sessions.delete(s.pid);
        for (const c of s.closers.splice(0))
            try {
                c(over);
            }
            catch (e) {
                process.stderr.write(`[agentmbx] relay session ${s.pid}: ${e.message}\n`);
            }
        // Closing the listener removes the file: that tells the shim the session is over. A daemon stop keeps it.
        // T937: an empty line makes the shim's wake listener check that the shim is alive, so a killed shim leaves no nc behind.
        // T967: the connection goes too, so the shim's nc exits (closing the listener alone left it holding the harness's stdout).
        if (over) {
            s.server.close();
            s.sock?.destroy();
            pokeWake(relayWakePath(home, s.pid), false);
        }
        else {
            s.server.unref();
            s.sock?.destroy();
        }
    };
    const open = (h, done) => {
        const path = relaySessionPath(home, h.pid);
        // A previous daemon died holding this shim's lease: the same pid and birth claim it again below, so free it first.
        // Only a shim whose session file the previous daemon left behind is resuming.
        // T1063: a daemon that stopped cleanly left the session's keys instead, and its next server re-claims the same leases.
        if (h.resumed && existsSync(path) && !hasCarriedKeys(home, h.pid))
            releaseStaleLeases(node, h.pid);
        try {
            unlinkSync(path);
        }
        catch { /* absent */ }
        // T967: half-open, so the client's EOF (the shim's stdin closed) ends the session, and removes its file, before nc sees the
        // connection end: otherwise the shim could find the file still there, take it for a daemon restart and register again.
        const s = { pid: h.pid, ppid: h.ppid, server: createServer({ allowHalfOpen: true }), closers: [], ended: false };
        sessions.set(h.pid, s);
        // T974: the kernel reports the shim's exit (watchExit), and the reaper backs it up, from registration on. A session that ends drops
        // any connection still waiting on its peer proof. A shim SIGKILLed during the proof (slow on a loaded runner) otherwise kept its
        // session until the 5 s sweep.
        watchExit(h.pid);
        reap();
        let taken = false;
        s.server.on("connection", (sock) => {
            if (taken) {
                sock.destroy();
                return;
            }
            // Paused while the kernel reads the peer (shimPeer). An explicit pause sticks, so the transport's data listener resumes the flow.
            sock.pause();
            // T978: a socket error while the proof is pending (a reset by the peer) is this connection's alone: without a listener it
            // threw in the daemon. serve adds its own. A connection that closes unserved drops its closer, so a session keeps none.
            sock.on("error", () => sock.destroy());
            const closer = () => { if (!taken)
                sock.destroy(); };
            s.closers.push(closer);
            sock.once("close", () => { const i = s.closers.indexOf(closer); if (i >= 0)
                s.closers.splice(i, 1); });
            const flow = (ev) => { if (ev === "data") {
                sock.off("newListener", flow);
                process.nextTick(() => sock.resume());
            } };
            void peer(sock, h.pid).then((ok) => {
                if (!ok || taken || s.ended) {
                    sock.destroy();
                    return;
                }
                // T974: a paused socket still emits "end" for an EOF that arrives during the proof (the shim's stdin closed), before serve
                // listens for it. A proven peer that already hung up has ended its session.
                if (sock.readableEnded || sock.destroyed) {
                    end(s, true);
                    sock.destroy();
                    return;
                }
                sock.on("newListener", flow);
                serve(sock);
            }).catch((e) => { process.stderr.write(`[agentmbx] relay session ${h.pid}: peer proof failed: ${e.message}\n`); sock.destroy(); });
        });
        const serve = (sock) => {
            taken = true;
            s.sock = sock;
            const p = { pid: h.pid, ppid: h.ppid, env: h.env, cwd: h.cwd, input: sock, output: sock, resumed: h.resumed,
                relay: { backlog: rpc.backlog, onClose: (cb) => { if (s.ended)
                        cb(true);
                    else
                        s.closers.push(cb); }, close: () => end(s, true) } };
            sock.on("error", () => end(s, true));
            sock.on("end", () => end(s, true));
            sock.on("close", () => end(s, true));
            void run(node, p).catch((e) => { process.stderr.write(`[agentmbx] relay session ${h.pid}: ${e.message}\n`); end(s, true); sock.destroy(); });
        };
        s.server.on("error", (e) => { end(s, true); done(e); });
        s.server.listen(path, () => {
            try {
                chmodSync(path, 0o600);
            }
            catch { /* best effort: the directory is private */ }
            done();
        });
    };
    // allowHalfOpen: the shim's nc half-closes after its header line and waits for the answer, which comes after async checks.
    const control = createServer({ allowHalfOpen: true }, (c) => {
        let buf = "";
        const acceptedAt = Date.now(); // T973 review: a hook's window counts from here (or the shim's own stamp, if earlier)
        c.setTimeout(10_000, () => c.destroy());
        c.on("error", () => c.destroy());
        c.on("data", (d) => {
            buf += d;
            if (buf.length > HEADER_MAX) {
                // T929: an RPC caller gets a structured refusal; nothing runs. Anything else is dropped as before.
                if (buf.startsWith("MBXRPC1 ")) {
                    c.removeAllListeners("data");
                    c.resume();
                    c.end(`${Buffer.from(JSON.stringify({ v: 1, id: null, ok: false, error: { code: "E_RPC_TOO_LARGE", message: `the request line is over ${HEADER_MAX} bytes`, outcome: "none" } })).toString("base64")}\n`);
                }
                else
                    c.destroy();
                return;
            }
            const nl = buf.indexOf("\n");
            if (nl < 0)
                return;
            c.pause();
            if (buf.startsWith("MBXHOOK1 ")) {
                c.end(promptHookAnswer(home, buf.slice(0, nl), acceptedAt));
                return;
            }
            if (isProviderHookLine(buf)) {
                c.end(providerHookAnswer(node, buf.slice(0, nl), acceptedAt));
                return;
            } // MBXPOST1, MBXSTOP1, T973's Codex and agy words
            if (buf.startsWith("MBXRPC1 ")) {
                rpc.serve(c, buf, HEADER_MAX);
                return;
            } // T935: many requests per connection
            let h;
            try {
                h = parseRelayHeader(buf.slice(0, nl));
                // A shim registers again only after its connection dropped, which ends its session here. A live session is
                // never handed to a second registration, so no other process can take a session over through this socket.
                if (sessions.has(h.pid))
                    throw new Error(`session ${h.pid} is already live`);
            }
            catch (e) {
                c.end(`error ${e.message}\n`);
                return;
            }
            // T957: the shim's parent is read fresh (one ps -p, not the full table) while the kernel names the peer. A failed read falls
            // back to a fresh full table, and an unreadable table refuses: the claimed parent is always checked. Only the shim itself (its
            // nc) may register as the shim: another process naming its pid is refused. `c` is already paused, as shimPeer needs.
            void Promise.all([readProcsFreshAsync([h.pid], 1000), peer(c, h.pid)]).then(([r, ok]) => {
                const read = r.get(h.pid), parent = read === "gone" ? null : read ? read.ppid : table().get(h.pid)?.ppid;
                if (parent !== h.ppid) {
                    c.end(`error shim ${h.pid} is not a live child of ${h.ppid}\n`);
                    return;
                }
                if (!ok) {
                    c.end(`error the connecting process is not shim ${h.pid}\n`);
                    return;
                }
                // The hosted server records the shim's and the harness's births next; a cached table from before they started lacks them.
                expireProcTables();
                if (sessions.has(h.pid)) {
                    c.end(`error session ${h.pid} is already live\n`);
                    return;
                }
                open(h, (err) => c.end(err ? `error ${err.message}\n` : "ok\n"));
            }).catch((e) => { process.stderr.write(`[agentmbx] relay registration ${h.pid}: ${e.message}\n`); c.destroy(); });
        });
    });
    // One sweep for every session: a shim whose harness died (or that died itself) ends its session.
    const sweep = setInterval(() => {
        if (!sessions.size)
            return;
        const t = table();
        for (const s of [...sessions.values()])
            if (!alive(s.pid, s.ppid, t))
                end(s, true);
    }, LIVENESS_MS);
    sweep.unref();
    // T967: a SIGKILLed shim cannot stop its nc, which then holds the harness's stdout until the sweep above (Antigravity gives up on
    // the instance after 100 ms and keeps the conversation's old tool list). One kill(pid, 0) per session ends it once the shim is
    // reaped. It runs only while a session is live.
    let reaped;
    const reap = () => {
        if (reaped)
            return;
        reaped = setInterval(() => {
            for (const s of [...sessions.values()])
                try {
                    process.kill(s.pid, 0);
                }
                catch (e) {
                    if (e.code === "ESRCH")
                        end(s, true);
                }
            if (!sessions.size) {
                clearInterval(reaped);
                reaped = undefined;
            }
        }, REAPED_MS);
        reaped.unref();
    };
    // T974: the reaper polls every REAPED_MS, and kill(pid, 0) succeeds on a shim its harness has not reaped yet. On macOS the kernel
    // names the exit as it happens (EXIT_WATCH_PL). No perl, or the watcher gone: the reaper alone, as before.
    let exits;
    const watcher = () => {
        if (process.platform !== "darwin" || !peerSeams.perl)
            return undefined;
        if (!exits) {
            const w = spawn(peerSeams.perl, ["-e", EXIT_WATCH_PL], { stdio: ["pipe", "pipe", "ignore"], env: { LC_ALL: "C" } });
            let out = "";
            w.stdout.on("data", (d) => {
                out += d;
                for (let nl = out.indexOf("\n"); nl >= 0; nl = out.indexOf("\n")) {
                    const s = sessions.get(Number(out.slice(0, nl)));
                    out = out.slice(nl + 1);
                    if (s)
                        end(s, true);
                }
            });
            const gone = () => { if (exits === w)
                exits = undefined; };
            w.on("error", gone).on("exit", gone);
            w.stdin.on("error", () => { });
            w.unref();
            w.stdin.unref?.();
            w.stdout.unref?.();
            exits = w;
        }
        return exits;
    };
    // Started with the relay, so a shim killed right after it registers is not waiting on perl's start.
    watcher();
    const watchExit = (pid) => { watcher()?.stdin.write(`${pid}\n`); };
    const ctl = relayControlPath(home);
    try {
        unlinkSync(ctl);
    }
    catch { /* absent */ }
    control.listen(ctl, () => { try {
        chmodSync(ctl, 0o600);
    }
    catch { /* the home is private */ } });
    control.on("error", (e) => process.stderr.write(`[agentmbx] MCP relay unavailable: ${e.message}\n`));
    control.unref();
    return {
        sessions,
        /** Daemon exit: retire every hosted session but keep the files, so each shim registers with the next daemon. */
        stop() { clearInterval(sweep); clearInterval(reaped); reaped = undefined; exits?.kill(); exits = undefined; control.close(); rpc.stop(); for (const s of [...sessions.values()])
            end(s, false); },
    };
}
/** T937: send the shim's wake listener an empty line (it carries no count, so it posts nothing; the listener stops when its
 *  shim is gone). `unlink` drops the file afterwards, for a shim known to be dead. */
function pokeWake(path, unlink) {
    const c = createConnection(path), fin = () => { c.destroy(); if (unlink)
        try {
            unlinkSync(path);
        }
        catch { /* gone */ } };
    c.setTimeout(2_000, fin);
    c.on("error", fin);
    c.on("connect", () => c.end("\n", fin));
    c.unref();
}
/** Leases a dead daemon's session left held by this shim (same pid): released so the shim's next server resumes the name. */
function releaseStaleLeases(node, pid) {
    const start = inspectLeaseProcess(pid).start ?? "";
    const rows = node.store.db.prepare("SELECT name, token FROM identity_leases WHERE holder_pid=? AND holder_start=? AND released_at IS NULL")
        .all(pid, start);
    if (!rows.length)
        return;
    const leases = new IdentityLeases(node.store);
    for (const r of rows)
        try {
            leases.release(r.name, r.token);
        }
        catch { /* already moved on */ }
}
