import { closeSync, constants, fchmodSync, fstatSync, ftruncateSync, mkdirSync, openSync, readSync, writeSync } from "node:fs";
import { join } from "node:path";
export const MCP_ERROR_LOG_BYTES = 256 * 1024;
/** Same test as store.ts isStoreBusy (SQLITE_BUSY / SQLITE_LOCKED). Duplicated on purpose: this file is loaded alone, before anything
 *  else can fail, so it imports nothing (test/startup-logs.test.ts copies it into a bare install). test/prune-lock-time.test.ts pins the two together. */
export function isBusyError(error) {
    const e = error;
    return !!e && (e.code === "SQLITE_BUSY" || e.code === "SQLITE_LOCKED" || (typeof e.errcode === "number" && [5, 6].includes(e.errcode & 255)));
}
/** Prefix every physical line, including partial writes and multiline stacks, without changing stream callbacks. */
export function timestampDaemonOutput() {
    for (const stream of [process.stdout, process.stderr]) {
        const write = stream.write;
        let lineStart = true;
        stream.write = ((chunk, encoding, callback) => {
            const bytes = typeof chunk === "string" ? Buffer.from(chunk, typeof encoding === "string" ? encoding : "utf8") : Buffer.from(chunk);
            const parts = [];
            for (let start = 0; start < bytes.length;) {
                if (lineStart)
                    parts.push(Buffer.from(`${new Date().toISOString()} `));
                const newline = bytes.indexOf(10, start), end = newline < 0 ? bytes.length : newline + 1;
                parts.push(bytes.subarray(start, end));
                lineStart = newline >= 0;
                start = end;
            }
            return write.call(stream, Buffer.concat(parts), undefined, typeof encoding === "function" ? encoding : callback);
        });
    }
    process.on("uncaughtException", (error, origin) => {
        // A busy store is transient (another process holds the write lock): a background task that hit it lost one tick, not
        // the daemon. This also catches an unhandled rejection, which Node raises as an uncaught exception.
        if (isBusyError(error)) {
            // Say where it came from: the origin (uncaughtException or unhandledRejection) and the stack frames. Only the frames,
            // never the error message, which can quote SQL text, parameters or other data.
            try {
                const frames = error instanceof Error && typeof error.stack === "string" ? error.stack.split("\n").filter(l => /^\s+at /.test(l)).slice(0, 12).join("\n") : "";
                process.stderr.write(`[agentmbx] a background task found the store busy (database is locked) and was skipped; the daemon keeps running (origin: ${origin ?? "unknown"})${frames ? "\n" + frames : "\n  (no stack)"}\n`);
            }
            catch { /* closed stderr */ }
            return;
        }
        console.error(error);
        process.exit(1);
    });
}
/** Startup diagnostics must work before a store exists and must never replace the original failure. */
export function recordMcpStartupError(home, cli, error) {
    let fd;
    try {
        const line = `${new Date().toISOString()} ${JSON.stringify({ pid: process.pid, cli: cli.slice(0, 80),
            error: (error instanceof Error ? error.message : String(error)).slice(0, 2048) })}\n`;
        mkdirSync(home, { recursive: true, mode: 0o700 });
        fd = openSync(join(home, "mcp-errors.log"), constants.O_CREAT | constants.O_RDWR | constants.O_APPEND | constants.O_NOFOLLOW, 0o600);
        if (!fstatSync(fd).isFile())
            return;
        fchmodSync(fd, 0o600);
        if (fstatSync(fd).size + Buffer.byteLength(line) > MCP_ERROR_LOG_BYTES)
            ftruncateSync(fd, 0);
        writeSync(fd, line);
        // Concurrent appenders can cross the cap after the initial size check.
        while (fstatSync(fd).size > MCP_ERROR_LOG_BYTES) {
            ftruncateSync(fd, 0);
            writeSync(fd, line);
        }
    }
    catch { /* Unwritable diagnostics cannot mask a startup error. */ }
    finally {
        if (fd !== undefined)
            try {
                closeSync(fd);
            }
            catch { /* Original error wins. */ }
    }
}
/** Read a bounded tail; historical, malformed and future entries are not current startup failures. */
export function recentMcpStartupErrors(home, now = Date.now()) {
    let fd;
    try {
        fd = openSync(join(home, "mcp-errors.log"), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    }
    catch (error) {
        if (error.code === "ENOENT")
            return [];
        throw error;
    }
    try {
        const stat = fstatSync(fd);
        if (!stat.isFile())
            throw new Error("not a regular file");
        const offset = Math.max(0, stat.size - MCP_ERROR_LOG_BYTES), bytes = Buffer.alloc(Math.min(stat.size, MCP_ERROR_LOG_BYTES));
        const read = readSync(fd, bytes, 0, bytes.length, offset);
        let content = bytes.subarray(0, read).toString("utf8");
        if (offset)
            content = content.slice(content.indexOf("\n") + 1);
        return content.split("\n").flatMap(line => {
            const match = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z) (.+)$/.exec(line);
            if (!match)
                return [];
            const at = Date.parse(match[1]);
            if (!Number.isFinite(at) || new Date(at).toISOString() !== match[1] || at < now - 24 * 3600_000 || at > now)
                return [];
            try {
                const entry = JSON.parse(match[2]);
                return Number.isSafeInteger(entry.pid) && entry.pid > 0 && typeof entry.cli === "string" && entry.cli.length <= 80
                    && typeof entry.error === "string" && entry.error.length <= 2048 ? [{ at, line }] : [];
            }
            catch {
                return [];
            }
        }).sort((a, b) => a.at - b.at).slice(-5).map(entry => entry.line);
    }
    finally {
        closeSync(fd);
    }
}
