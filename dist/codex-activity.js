import { closeSync, fstatSync, globSync, lstatSync, openSync, readSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { activityKey, parseActivity } from "./identity-availability.js";
const CHUNK_BYTES = 1 << 20;
const THREAD = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
/** Exact-thread rollout activity for the existing MCP heartbeat; never starts a process. */
export class CodexActivity {
    home;
    paths = new Map();
    /** Per thread: the rollout as last observed, the byte offset just past its last complete line, and the turns open there. */
    turns = new Map();
    constructor(home = process.env.CODEX_HOME || join(homedir(), ".codex")) { this.home = home; }
    /** Apply one rollout line to the open-turn set; a malformed line makes the whole rollout non-evidence. */
    static apply(line, turns) {
        if (!line.trim())
            return;
        const row = JSON.parse(line);
        if (row?.type !== "event_msg")
            return;
        const payload = row.payload;
        if (payload?.turn_id !== undefined && (typeof payload.turn_id !== "string" || !payload.turn_id))
            throw new Error("invalid turn id");
        const id = payload?.turn_id ?? "";
        if (payload?.type === "task_started")
            turns.add(id);
        else if (["task_complete", "turn_complete", "turn_completed", "turn_end", "turn_aborted"].includes(payload?.type)) {
            if (id)
                turns.delete(id);
            else if (turns.size === 1)
                turns.clear();
        }
    }
    openTurn(thread, path, stat) {
        let fd;
        try {
            fd = openSync(path, "r");
            const observed = fstatSync(fd), prior = this.turns.get(thread);
            if (!observed.isFile() || observed.dev !== stat.dev || observed.ino !== stat.ino
                || observed.size !== stat.size || observed.mtimeMs !== stat.mtimeMs)
                throw new Error("rollout changed");
            if (prior && (prior.dev !== stat.dev || prior.ino !== stat.ino || stat.size < prior.size
                || stat.mtimeMs < prior.mtimeMs || (stat.size === prior.size && stat.mtimeMs !== prior.mtimeMs))) {
                this.turns.delete(thread);
                return false; // A replaced or rewritten rollout is not continuity evidence for the cached turn.
            }
            if (prior && prior.size === stat.size && prior.mtimeMs === stat.mtimeMs)
                return prior.open;
            // T933: an append-only rollout is read from where the last heartbeat stopped, in bounded chunks. Reading the whole
            // file each heartbeat held a string the size of a days-long rollout (hundreds of MB) and grew the server to GBs.
            const started = new Set(prior?.started ?? []), chunk = Buffer.allocUnsafe(CHUNK_BYTES);
            let offset = prior?.offset ?? 0, carry = [];
            for (let at = offset; at < stat.size;) {
                const n = readSync(fd, chunk, 0, Math.min(CHUNK_BYTES, stat.size - at), at);
                if (n <= 0)
                    throw new Error("rollout changed");
                let from = 0;
                for (let nl = chunk.indexOf(10, 0); nl !== -1 && nl < n; nl = chunk.indexOf(10, from)) {
                    CodexActivity.apply(Buffer.concat([...carry, chunk.subarray(from, nl)]).toString("utf8"), started);
                    carry = [];
                    from = nl + 1;
                    offset = at + from;
                }
                if (from < n)
                    carry.push(Buffer.from(chunk.subarray(from, n)));
                at += n;
            }
            // A final line without its newline counts now, as a whole-file read would, but is re-read once it is complete.
            const tail = new Set(started);
            if (carry.length)
                CodexActivity.apply(Buffer.concat(carry).toString("utf8"), tail);
            const open = tail.size > 0;
            const after = fstatSync(fd);
            if (after.size !== stat.size || after.mtimeMs !== stat.mtimeMs)
                throw new Error("rollout changed");
            this.turns.set(thread, { dev: stat.dev, ino: stat.ino, size: stat.size, mtimeMs: stat.mtimeMs, open, offset, started });
            return open;
        }
        catch {
            this.turns.delete(thread);
            return false;
        }
        finally {
            if (fd !== undefined)
                closeSync(fd);
        }
    }
    record(store, leases, holder) {
        if (!THREAD.test(holder.session_id))
            return false;
        const thread = holder.session_id.toLowerCase();
        try {
            let path = this.paths.get(thread);
            if (!path) {
                const found = globSync(`sessions/*/*/*/rollout-*-${thread}.jsonl`, { cwd: this.home });
                if (found.length !== 1)
                    return false;
                path = join(this.home, found[0]);
                this.paths.set(thread, path);
            }
            const stat = lstatSync(path), modified = Math.floor(stat.mtimeMs), now = Date.now();
            if (!stat.isFile() || !Number.isSafeInteger(modified) || modified < 0 || modified > now)
                return false;
            // An unmatched start conservatively protects a silent turn until its end is recorded.
            const at = this.openTurn(thread, path, stat) ? now : modified;
            return leases.withHeld(holder.name, holder.token, () => {
                const lease = store.db.prepare("SELECT * FROM identity_leases WHERE name=?").get(holder.name);
                if (lease.cli !== "codex" || lease.session_id !== holder.session_id
                    || lease.holder_pid !== holder.holder_pid || lease.holder_start !== holder.holder_start)
                    return false;
                const activity = parseActivity(store.get(activityKey(holder.name)));
                if (at <= Math.max(lease.claimed_at, activity?.at ?? 0))
                    return false;
                store.set(activityKey(holder.name), JSON.stringify({ at, shared: activity?.shared ?? holder.shared }));
                return true;
            });
        }
        catch {
            this.paths.delete(thread);
            this.turns.delete(thread);
            return false; // Advisory evidence: missing files, lost leases and unknown process evidence write no activity.
        }
    }
}
