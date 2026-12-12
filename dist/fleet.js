export const FLEET_SINCE = 4;
export const FLEET_KEY = "fleet.cache";
/** The label a fleet row carries wherever it is shown, so a reader never mistakes it for a row this host verified. */
export const FLEET_SOURCE = "owner cloud fleet view";
const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const HOST_ID_RE = /^hst_[0-9A-HJKMNP-TV-Z]{26}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const str = (v, max) => typeof v === "string" && v.length > 0 && v.length <= max ? v : null;
const iso = (v) => typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null;
function agentOf(v) {
    if (!v || typeof v !== "object")
        return null;
    const a = v;
    const name = str(a.name, 64);
    if (!name || !NAME_RE.test(name))
        return null;
    const keys = Array.isArray(a.project_keys) ? a.project_keys.filter((k) => typeof k === "string" && k.length <= 300).slice(0, 20) : [];
    return { name, role: str(a.role, 64), cli: str(a.cli, 64), state: str(a.state, 32) ?? "unknown", project_keys: keys };
}
function hostOf(v) {
    if (!v || typeof v !== "object")
        return null;
    const h = v;
    const host_id = str(h.host_id, 64), host_name = str(h.host_name, 128);
    if (!host_id || !HOST_ID_RE.test(host_id) || !host_name)
        return null;
    if (typeof h.seq !== "number" || !Number.isSafeInteger(h.seq) || h.seq < 0)
        return null;
    const state = h.state === "online" || h.state === "stale" || h.state === "offline" ? h.state : null;
    const health = h.health === "green" || h.health === "amber" || h.health === "red" ? h.health : null;
    if (!state || !health)
        return null;
    const agents = (Array.isArray(h.agents) ? h.agents : []).slice(0, 200).map(agentOf).filter((a) => a !== null);
    return { host_id, host_name, seq: h.seq, state, health, last_sync_at: iso(h.last_sync_at), relay_last_pull_at: iso(h.relay_last_pull_at), agents };
}
/** A SyncAck's `fleet`, validated; null when absent or malformed (a malformed fleet never touches the cache). */
export function parseFleet(v) {
    if (!v || typeof v !== "object")
        return null;
    const f = v;
    const digest = typeof f.digest === "string" && DIGEST_RE.test(f.digest) ? f.digest : null;
    const as_of = iso(f.as_of);
    if (!digest || !as_of || !Array.isArray(f.hosts) || f.hosts.length > 64)
        return null;
    const hosts = f.hosts.map(hostOf);
    if (hosts.some((h) => h === null))
        return null;
    return { digest, as_of, hosts: hosts };
}
export function readFleet(get) {
    const raw = get(FLEET_KEY);
    if (!raw)
        return null;
    try {
        const c = JSON.parse(raw);
        const parsed = parseFleet(c);
        const received = iso(c.received_at);
        return parsed && received ? { ...parsed, received_at: received } : null;
    }
    catch {
        return null;
    }
}
/**
 * Store a fleet from the cloud. Membership follows the cloud (a host it no longer lists is dropped), but a host row with a
 * lower seq than the one cached never replaces it, so an ack that raced a newer one cannot roll a host back.
 */
export function applyFleet(kv, fleet, nowMs) {
    const have = new Map((readFleet(kv.get.bind(kv))?.hosts ?? []).map((h) => [h.host_id, h]));
    const hosts = fleet.hosts.map((h) => { const old = have.get(h.host_id); return old && old.seq > h.seq ? old : h; });
    const cache = { digest: fleet.digest, as_of: fleet.as_of, received_at: new Date(nowMs).toISOString(), hosts };
    kv.set(FLEET_KEY, JSON.stringify(cache));
    return cache;
}
/** The fleet read CLEO Code and `mbx_agents` use: every host and agent the owner's cloud knows, labelled with its source and age. */
export function fleetRead(get, nowMs = Date.now()) {
    const c = readFleet(get);
    if (!c)
        return null;
    return {
        source: FLEET_SOURCE, as_of: c.as_of, age_seconds: Math.max(0, Math.floor((nowMs - Date.parse(c.as_of)) / 1000)), digest: c.digest,
        hosts: c.hosts.map(({ host_name, agents, ...rest }) => ({ ...rest, host: host_name, agents: agents.map((a) => ({ ...a, address: `${a.name}@${host_name}` })) })),
    };
}
