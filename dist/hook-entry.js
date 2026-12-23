// Provider hooks run on the user's critical path: Claude Code waits for UserPromptSubmit and gives up after 10 s, and one
// Mac can have a hundred agentmbx processes sharing one SQLite store. A hook therefore never waits for the store:
//
//   supervisor (the process the provider starts): spawns this same executable as the real hook with a short store wait and
//     a hard deadline. On a deadline, or a busy-store failure, it exits 0 with no output and appends one line to
//     hook-skips.log in the AgentMBX home. Anything else the hook said (stdout, stderr, exit code) is passed through.
//   child (MBX_HOOK_CHILD=1): the real hook. For a bound Claude "prompt" it takes the read-only fast path (prompt-hook.ts).
//
// Only node builtins are imported eagerly, so the supervisor costs one small process start.
import { spawnSync } from "node:child_process";
import { appendFileSync, mkdirSync, renameSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { readStdin, stdinIsTTY } from "./stdin.js";
/** Hard deadline for the whole hook, per event, in ms. MBX_HOOK_DEADLINE_MS overrides it. The provider's own limit is 10 s. */
// The Claude prompt fast path answers in ~0.1 s; the cap also has to cover the rare fall-back to the full hook (a resume notice,
// an unbound session), which needs ~0.5 s on a quiet Mac and several seconds on a slow, loaded CI runner (0.5.60's 1.5 s / 3 s caps
// killed ordinary hooks on the macOS-Intel runner and failed its release). Measured there at the production deadline (PR #412 dry run):
// hook p50 1.0-1.3 s, p99 3.2 s, max 3.7 s, whole process max 4.0 s, so 4 s was one measurement from failing. 6 s is 1.6x that maximum and
// still 4 s under Claude's 10 s limit.
export const HOOK_DEADLINE_MS = { prompt: 6000 };
export const DEFAULT_HOOK_DEADLINE_MS = 6000;
/** How long one statement may wait for another process's write lock inside a hook. */
export const HOOK_BUSY_TIMEOUT_MS = 150;
const BUSY = /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i;
const LOG_MAX_BYTES = 256 * 1024;
export const hookHome = (env = process.env) => env.MBX_HOME || join(homedir(), ".local", "share", "agentmbx");
/** One line per skipped hook, so a skip is never silent. Best effort: logging must not fail a hook. */
export function logHookSkip(home, line) {
    try {
        mkdirSync(home, { recursive: true, mode: 0o700 });
        const file = join(home, "hook-skips.log");
        // Rotate instead of truncating: the newest history (hook-skips.log.1) survives the cap, which is what `doctor` and a post-mortem read.
        try {
            if (statSync(file).size > LOG_MAX_BYTES)
                renameSync(file, `${file}.1`);
        }
        catch { /* no log yet */ }
        appendFileSync(file, `${new Date().toISOString()} ${line.replace(/[\r\n]+/g, " ").slice(0, 300)}\n`, { mode: 0o600 });
    }
    catch { /* advisory */ }
}
/**
 * T1001: is another process holding the store's write lock, for `budgetMs` by the wall clock? Every hook child takes the write lock
 * while it opens the store, so under a held lock it can only fail. SQLite's busy_timeout counts the sleeps it asked for, not the
 * clock: on a loaded macOS-Intel runner the 150 ms wait ran 1-3.5 s before the child gave up. This probe uses no SQLite wait
 * (timeout 0) and short sleeps checked against the clock, so a held lock costs `budgetMs` plus one sleep and no child process.
 * A missing store, or any error but a busy one, is "not locked": the child decides as before.
 */
export function storeWriteLocked(home, budgetMs) {
    const file = join(home, "mbx.db");
    try {
        statSync(file);
    }
    catch {
        return false;
    }
    const started = performance.now();
    let db;
    try {
        const { DatabaseSync } = process.getBuiltinModule("node:sqlite");
        db = new DatabaseSync(file, { timeout: 0 });
        for (;;) {
            try {
                db.exec("BEGIN IMMEDIATE");
                db.exec("ROLLBACK");
                return false;
            }
            catch (error) {
                if (!BUSY.test(String(error?.message)))
                    return false;
                const left = budgetMs - (performance.now() - started);
                if (left <= 0)
                    return true;
                Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.min(10, Math.ceil(left)));
            }
        }
    }
    catch {
        return false;
    }
    finally {
        try {
            db?.close();
        }
        catch { /* advisory */ }
    }
}
const isSea = () => { try {
    return !!process.getBuiltinModule("node:sea")?.isSea?.();
}
catch {
    return false;
} };
export function deadlineFor(event, env = process.env) {
    const forced = Number(env.MBX_HOOK_DEADLINE_MS);
    if (Number.isFinite(forced) && forced > 0)
        return forced;
    return HOOK_DEADLINE_MS[event ?? ""] ?? DEFAULT_HOOK_DEADLINE_MS;
}
/** The outcome of running the hook child. Pure so tests can cover the policy without spawning. */
export function judgeHookResult(r) {
    if (r.error?.code === "ETIMEDOUT" || (r.signal && r.status === null))
        return { action: "skip", reason: r.error?.code === "ETIMEDOUT" ? "deadline" : `killed by ${r.signal}` };
    if (r.error)
        return { action: "skip", reason: `spawn failed: ${r.error.message ?? r.error.code}` };
    if (r.status !== 0 && BUSY.test(r.stderr))
        return { action: "skip", reason: "store busy" };
    return { action: "pass" };
}
const MAX_FORWARD_BYTES = 1024 * 1024;
/**
 * N1: a hook child that already printed its complete answer but was then killed (slow exit, a blocked best-effort write) must not
 * have that answer thrown away: the child marks a notice as told only after printing it, so dropping the output loses the notice for
 * good. Returns the output when it is whole, else undefined (a torn write is never forwarded). At worst the notice is shown twice
 * (the marker had not landed yet); it is never lost.
 *
 * "Whole" means the output ends in a newline, is under 1 MiB, has no NUL, and every non-empty line is one of:
 *   - a JSON object (Claude, Codex, Grok and Hermes print one; a line that starts with "{" must parse as an object, so a torn
 *     object is refused, and a JSON array or scalar is not a hook answer);
 *   - plain text (Kimi and OpenCode print "[mbx] ..." lines): any other line, including one that starts with "[" as long as it is
 *     not itself valid JSON.
 */
export function completeHookOutput(stdout) {
    const text = typeof stdout === "string" ? stdout : stdout?.toString("utf8");
    if (!text || !text.endsWith("\n") || text.length > MAX_FORWARD_BYTES || text.includes("\u0000"))
        return undefined;
    let lines = 0;
    for (const raw of text.split("\n")) {
        const line = raw.trim();
        if (!line)
            continue;
        lines++;
        const json = () => { try {
            return { v: JSON.parse(line) };
        }
        catch {
            return undefined;
        } };
        if (line.startsWith("{")) {
            const p = json();
            if (!p || !p.v || typeof p.v !== "object" || Array.isArray(p.v))
                return undefined;
        }
        else if (json())
            return undefined; // valid JSON that is not an object (array, number, string, null): not an answer
    }
    return lines ? text : undefined;
}
/**
 * T896: the Claude prompt fast path (read-only, bounded store waits) on a worker thread, so an ordinary prompt costs one node start
 * instead of two (about 0.2 s less per prompt), while this thread still enforces the deadline. "done" = answered, skipped or cut off
 * (this process exits); "child" = run the supervised child as before; "undecided" = the worker ran and left it to the full hook.
 */
async function promptFastPath(home, deadline, started, input) {
    if (isSea())
        return "child"; // a single-file executable has no separate worker module
    let payload;
    try {
        payload = JSON.parse(input.toString("utf8") || "{}");
    }
    catch {
        return "child";
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
        return "child";
    const self = fileURLToPath(import.meta.url), worker = join(dirname(self), `prompt-hook-worker${extname(self)}`);
    try {
        statSync(worker);
    }
    catch {
        return "child";
    }
    const { Worker } = await import("node:worker_threads");
    const flag = new Int32Array(new SharedArrayBuffer(8));
    new Worker(worker, { workerData: { home, deadlineMs: deadline, input: payload, ppid: process.ppid, flag: flag.buffer } }).unref();
    const remaining = Math.max(1, Math.floor(deadline - (performance.now() - started)));
    const waited = Atomics.wait(flag, 0, 0, remaining);
    const code = Atomics.load(flag, 0), ms = Math.round(performance.now() - started);
    const file = process.env.MBX_HOOK_TIMING_LOG; // same evidence line as the supervised child writes
    if (file && code !== 2)
        try {
            appendFileSync(file, JSON.stringify({ event: "prompt", cli: "claude", ms, total_ms: Math.round(performance.now()), deadline, outcome: `worker ${waited === "timed-out" ? "deadline" : code === 3 ? "busy" : "pass"}`, status: 0 }) + "\n");
        }
        catch { /* advisory */ }
    if (waited === "timed-out" || code === 0) {
        logHookSkip(home, Atomics.load(flag, 1)
            ? `hook prompt --cli claude: answered, then deadline after ${ms} ms; its output was forwarded (deadline ${deadline} ms, pid ${process.pid})`
            : `skipped hook prompt --cli claude: deadline after ${ms} ms (deadline ${deadline} ms, pid ${process.pid})`);
        process.exit(0);
    }
    if (code === 3) {
        logHookSkip(home, `skipped hook prompt --cli claude: store busy after ${ms} ms (pid ${process.pid})`);
        process.exit(0);
    }
    if (code === 1)
        process.exit(0);
    return "undecided";
}
/** Run as the supervisor. Exits the process itself when it supervised the hook; returns "full" when it could not. */
async function supervise(args) {
    const event = args[1], cliIdx = args.indexOf("--cli"), cli = cliIdx > 0 ? args[cliIdx + 1] : "unknown";
    const home = hookHome(), deadline = deadlineFor(event), started = performance.now();
    const tty = stdinIsTTY();
    // The deadline covers the stdin read too: a provider that is slow to close the pipe uses up its own budget, not extra time.
    const input = tty ? undefined : Buffer.from(readStdin(0, deadline), "utf8");
    // T896: the Claude prompt fast path runs on a worker thread here (one node start, deadline still enforced); undecided falls through.
    const claudeFast = event === "prompt" && cli === "claude" && process.env.MBX_HOOK_FASTPATH !== "0";
    const fast = claudeFast && input ? await promptFastPath(home, deadline, started, input) : undefined;
    // T1001: a store write-locked past the hook's store wait is skipped here, before a child is started (the child would only fail there).
    // Nothing is lost: hooks refresh state, and the next hook redoes the bind, marks and notice this one would have written.
    // A Claude prompt the worker did not decide (a single-file build, no worker module, an unparseable payload) still goes to the
    // child, whose own read-only fast path answers from WAL reads under the lock; only the worker's "undecided" is probed.
    // The wait is the child's own store wait (MBX_BUSY_TIMEOUT_MS, else 150 ms), cut to the time left before the deadline.
    const storeWait = Number(process.env.MBX_BUSY_TIMEOUT_MS ?? HOOK_BUSY_TIMEOUT_MS), left = deadline - (performance.now() - started);
    const budget = Number.isFinite(storeWait) && storeWait >= 0 ? Math.min(storeWait, left) : Math.min(HOOK_BUSY_TIMEOUT_MS, left);
    if ((!claudeFast || fast === "undecided") && storeWriteLocked(home, budget)) {
        const ms = Math.round(performance.now() - started), reason = budget < storeWait ? "deadline" : "store busy";
        logHookSkip(home, `skipped hook ${event ?? "?"} --cli ${cli}: ${reason} after ${ms} ms, store write-locked, no child started; the next hook redoes its writes (deadline ${deadline} ms, pid ${process.pid})`);
        const file = process.env.MBX_HOOK_TIMING_LOG;
        if (file)
            try {
                appendFileSync(file, JSON.stringify({ event: event ?? "?", cli, ms, total_ms: Math.round(performance.now()), deadline, outcome: `skipped: ${reason} (store write-locked)`, status: null }) + "\n");
            }
            catch { /* advisory */ }
        process.exit(0);
    }
    const remaining = Math.max(1, Math.floor(deadline - (performance.now() - started)));
    const childArgs = isSea() ? process.argv.slice(2) : [...process.execArgv, ...process.argv.slice(1)];
    const r = spawnSync(process.execPath, childArgs, {
        ...(tty ? { stdio: ["inherit", "pipe", "pipe"] } : { input }),
        timeout: remaining, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024, encoding: "buffer",
        env: { ...process.env, MBX_HOOK_CHILD: "1", MBX_HOOK_PPID: String(process.ppid), MBX_HOOK_DEADLINE_MS: String(remaining),
            MBX_BUSY_TIMEOUT_MS: process.env.MBX_BUSY_TIMEOUT_MS ?? String(HOOK_BUSY_TIMEOUT_MS) },
    });
    const stderr = r.stderr?.toString("utf8") ?? "";
    const verdict = judgeHookResult({ status: r.status, signal: r.signal, error: r.error, stderr });
    const ms = Math.round(performance.now() - started);
    // Evidence for the deadline: MBX_HOOK_TIMING_LOG=<file> appends one JSON line per supervised hook (CI sets it, scripts/hook-timing-summary.mjs reads it).
    const logTiming = (outcome) => {
        const file = process.env.MBX_HOOK_TIMING_LOG;
        if (!file)
            return;
        try {
            appendFileSync(file, JSON.stringify({ event: event ?? "?", cli, ms, total_ms: Math.round(performance.now()), deadline, outcome, status: r.status }) + "\n");
        }
        catch { /* advisory */ }
    };
    if (verdict.action === "skip") {
        const kept = r.error?.code === "ETIMEDOUT" || (r.signal && r.status === null) ? completeHookOutput(r.stdout) : undefined;
        if (kept) { // killed after answering: forward the answer (N1)
            logHookSkip(home, `hook ${event ?? "?"} --cli ${cli}: answered, then ${verdict.reason} after ${ms} ms; its output was forwarded (deadline ${deadline} ms, pid ${process.pid})`);
            logTiming("forwarded");
            process.stdout.write(kept);
            process.exit(0);
        }
        logHookSkip(home, `skipped hook ${event ?? "?"} --cli ${cli}: ${verdict.reason} after ${ms} ms (deadline ${deadline} ms, pid ${process.pid})`);
        logTiming(`skipped: ${verdict.reason}`);
        process.exit(0);
    }
    logTiming("pass");
    if (r.stdout?.length)
        process.stdout.write(r.stdout);
    if (stderr)
        process.stderr.write(stderr);
    process.exit(r.status ?? 0);
}
/** Entry for `agentmbx hook …`. "done" = handled, the caller exits; "full" = continue into the normal hook code. */
export async function hookEntry(args) {
    if (args.includes("--help") || args.includes("-h"))
        return "full";
    if (!process.env.MBX_HOOK_CHILD)
        return await supervise(args);
    const forced = Number(process.env.MBX_HOOK_PPID);
    // The provider is the parent the identity checks look for, not the supervisor between it and this process.
    if (Number.isInteger(forced) && forced > 0)
        try {
            Object.defineProperty(process, "ppid", { value: forced, configurable: true });
        }
        catch { /* keep the real parent */ }
    if (args[1] === "prompt" && args[args.indexOf("--cli") + 1] === "claude" && process.env.MBX_HOOK_FASTPATH !== "0") {
        try {
            const { runPromptFastPath } = await import("./prompt-hook.js");
            if (runPromptFastPath({ home: hookHome(), deadlineMs: deadlineFor("prompt") }))
                return "done";
        }
        catch (error) {
            if (BUSY.test(String(error?.message))) {
                logHookSkip(hookHome(), `skipped hook prompt --cli claude: store busy (${error.message})`);
                return "done";
            }
            /* anything unexpected: the full path below decides */
        }
    }
    return "full";
}
