// Which mailbox a status display (statusline, HUD, `agentmbx status`) belongs to (T310). Read-only and display-only:
// it never grants anything. Resolution is exact: the provider's current session id, then that provider process's own
// bindings (one live holder under that pid), else unbound. It never guesses from a directory or a shared default name,
// because in a folder used by several agents that name belongs to whoever registered it first (owner report 2026-10-02).
import { canonical, fingerprint, sha256 } from "./crypto.js";
import { sharedConversationCli } from "./cli-identity.js";
import { claudeSessionId } from "./proc.js";
import { inspectLeaseProcess } from "./identity-leases.js";
import { sessionHint, sessionHintKey } from "./registry.js";
/**
 * T1045: the Claude pids whose own hooks reported `sid` (a session hint naming it) when no binding row names it: a
 * provider that continued under a new id (`claude --resume`) while its MCP server holds the old one. Reads no process,
 * so the daemon can read these pids' births off its loop first. Hint freshness and birth are checked by the resolver.
 */
export function statusHintPids(node, cli, sid) {
    // Claude only: its server follows the same hint (mcp.ts), so a new id under that process is the same conversation. A Kimi
    // or Grok process's other session id is another conversation, which must still read unbound.
    if (cli !== "claude" || node.store.db.prepare("SELECT 1 FROM sessions WHERE cli=? AND session_id=?").get(cli, sid))
        return [];
    const prefix = sessionHintKey(cli, 0).slice(0, -1);
    return node.store.db.prepare("SELECT k FROM kv WHERE k GLOB ? AND json_valid(v) AND json_extract(v,'$.session_id')=?").all(`${prefix}*`, sid)
        .map((r) => Number(r.k.slice(prefix.length))).filter((pid) => Number.isSafeInteger(pid) && pid > 0);
}
/** T1065: where a proven session.join records the CLEO session id beside a harness session's binding (kv). */
export const cleoSessionKey = (cli, harnessSessionId) => `cleo-session:${sha256(canonical([cli, harnessSessionId]))}`;
/** T1066: the CLEO session id a proven join recorded for this harness session, else null. Read-only. */
export function cleoSessionOf(node, cli, harnessSessionId) {
    try {
        const v = JSON.parse(node.store.get(cleoSessionKey(cli, harnessSessionId)) ?? "null");
        return typeof v?.cleo_session_id === "string" ? v.cleo_session_id : null;
    }
    catch {
        return null;
    }
}
export function resolveStatusIdentity(node, cli, o = {}) {
    const db = node.store.db;
    const sid = o.sessionId ?? (cli === "claude" && o.pid ? claudeSessionId(o.pid) : null);
    let pid = o.pid ?? null;
    if (sid) {
        const row = db.prepare("SELECT agent,session_key FROM sessions WHERE cli=? AND session_id=?").get(cli, sid);
        if (!row && !pid) {
            // T1045: the one provider process whose hook reported this id, still the same process (its birth equals the hint's)
            // and the hint unexpired, answers through its own live binding below. A dead or reborn pid never does.
            const birth = o.birth ?? inspectLeaseProcess;
            const hinted = statusHintPids(node, cli, sid).filter((p) => sessionHint(node.store, cli, p, birth(p).start) === sid);
            if (hinted.length === 1)
                pid = hinted[0];
        }
        if (row) {
            const lease = db.prepare("SELECT cli,session_id,key_fp FROM identity_leases WHERE name=? AND released_at IS NULL").get(row.agent);
            // T723: on a shared provider transport (OpenCode/Antigravity), a conversation whose mailbox another conversation took keeps its binding row.
            if (sharedConversationCli(cli) && lease && (lease.cli !== cli || lease.session_id !== sid) && row.session_key && fingerprint(row.session_key) !== lease.key_fp)
                return { name: null, state: "unbound", resolved_by: null, lost_to: { name: row.agent, cli: lease.cli, session: lease.session_id } };
            return { name: row.agent, state: "bound", resolved_by: "session_id" };
        }
    }
    if (pid) {
        // The provider process's own bindings, held by a live lease: after /clear the session row may still carry the
        // previous id until the next hook rebinds it, but it is the same process and the same holder.
        // T1045 review: the live lease must be this row's own (its session, or the row's key), never a lease another
        // session took after this process's lease expired: a leftover row of a lost mailbox resolves nothing.
        const rows = db.prepare(`SELECT s.agent,s.session_id,s.session_key,l.cli AS lcli,l.session_id AS lsid,l.key_fp FROM sessions s
      JOIN identity_leases l ON l.name=s.agent WHERE s.cli=? AND s.pid=? AND l.released_at IS NULL`).all(cli, pid)
            .filter((r) => (r.lcli === cli && r.lsid === r.session_id) || (!!r.session_key && fingerprint(r.session_key) === r.key_fp));
        const names = [...new Set(rows.map((r) => r.agent))];
        if (names.length === 1)
            return { name: names[0], state: "bound", resolved_by: "pid", via: { pid, session_id: rows[0].session_id } };
        if (names.length > 1)
            return { name: null, state: "ambiguous", resolved_by: null, candidates: names.sort() };
    }
    return { name: null, state: "unbound", resolved_by: null };
}
