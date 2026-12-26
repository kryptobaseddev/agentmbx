const key = (host) => `peer-directory:${host}`;
/** A roster older than this is reported with its age and no longer treated as proof that a name is missing. */
export const ROSTER_FRESH_MS = 3_600_000;
export function noteDirectory(node, host, names, signed, now = Date.now(), taskScopeKey) {
    node.store.set(key(host), JSON.stringify({ at: new Date(now).toISOString(), signed, names: [...new Set(names)].sort(), taskScopeKey }));
}
export function peerDirectory(node, host) {
    try {
        const d = JSON.parse(node.store.get(key(host)) ?? "null");
        return d && typeof d.at === "string" && Number.isFinite(Date.parse(d.at)) && Array.isArray(d.names) ? d : null;
    }
    catch {
        return null;
    }
}
const age = (ms) => ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : ms < 172_800_000 ? `${Math.round(ms / 3_600_000)} h` : `${Math.round(ms / 86_400_000)} d`;
/** Where a remote row came from, for agent listings. */
export function rosterSource(node, host, now = Date.now()) {
    const d = peerDirectory(node, host);
    if (!d)
        return `${host}'s roster has never reached this host; this row comes from mail it sent`;
    return `from ${host}'s ${d.signed ? "signed " : ""}roster, ${age(now - Date.parse(d.at))} old`;
}
/** Sender warnings for new mail to paired hosts whose roster cannot confirm the recipient. The send itself goes ahead. */
export function rosterWarnings(node, rs, now = Date.now()) {
    const out = [];
    for (const r of rs) {
        if (r.state !== "remote")
            continue;
        const at = r.address.lastIndexOf("@"), name = r.address.slice(0, at), host = r.address.slice(at + 1);
        if (!name || name === "*" || !host || host === node.host || !node.approvedPeer(host))
            continue;
        const d = peerDirectory(node, host);
        if (!d) {
            out.push(`${r.address}: ${host}'s agent roster has never reached this host (its address ${node.approvedPeer(host).addr} has not answered /v1/agents, and the relay does not carry rosters yet), so AgentMBX cannot confirm this mailbox exists there. The message is queued anyway; a receipt or a reply confirms it.`);
            continue;
        }
        const old = now - Date.parse(d.at);
        if (!d.names.includes(name))
            out.push(`${r.address}: not in ${host}'s roster as of ${age(old)} ago${old > ROSTER_FRESH_MS ? " (stale)" : ""}; it may not exist there, or it registered since. The message is queued anyway; check the name with mbx_agents.`);
    }
    return out;
}
