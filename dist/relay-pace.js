import { RELAY_AFTER_ATTEMPTS, relayPushOutbox, relayPushReceipts, relayReceive, relayRoute } from "./relay-v2.js";
export const DEFAULT_RELAY_POLL_MS = 2000;
export const DEFAULT_RELAY_IDLE_FACTOR = 4;
const MAX_POLL_MS = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const bounded = (v, lo, hi) => {
    const n = Number(v);
    return Number.isSafeInteger(n) && n >= lo && n <= hi ? n : null;
};
/** Per daemon process, per store and relay URL (module-level, like the tick itself). */
const paces = new Map();
const paceOf = (node, relay) => { const k = `${node.home}\n${relay}`; let p = paces.get(k); if (!p)
    paces.set(k, p = { last: -Infinity, idle: 0, retryAfter: 0 }); return p; };
export const _resetRelayPaceForTests = () => paces.clear();
/** The relay's advertised floor as relayOpen stored it (0 when it advertises none). */
export function advertisedMinPoll(node, relay) {
    return bounded(node.store.get(`relay-min-poll:${relay}`), 0, MAX_POLL_MS) ?? 0;
}
/** Called from relayOpen with the info it fetched: keep the advertised floor (only written when it changes). */
export function rememberMinPoll(node, relay, advertised) {
    const v = bounded(advertised, 0, MAX_POLL_MS);
    const k = `relay-min-poll:${relay}`;
    if (v === null || v === 0) {
        if (node.store.get(k) !== undefined)
            node.store.db.prepare("DELETE FROM kv WHERE k=?").run(k);
        return;
    }
    if (node.store.get(k) !== String(v))
        node.store.set(k, String(v));
}
export function relayPollMs(node, relay, env = process.env) {
    const own = bounded(env.MBX_RELAY_POLL_MS, 500, MAX_POLL_MS) ?? DEFAULT_RELAY_POLL_MS;
    return Math.max(own, advertisedMinPoll(node, relay));
}
const idleFactor = (env = process.env) => bounded(env.MBX_RELAY_IDLE_FACTOR, 1, 64) ?? DEFAULT_RELAY_IDLE_FACTOR;
/** Outbound rows the relay should take now (the same selection relayPushOutbox / relayPushReceipts make). */
export function relayWorkDue(node, now = Date.now()) {
    const at = iso(now);
    return !!node.store.db.prepare("SELECT 1 FROM outbox WHERE attempts >= ? AND next_at <= ? LIMIT 1").get(RELAY_AFTER_ATTEMPTS, at)
        || !!node.store.db.prepare("SELECT 1 FROM receipt_outbox WHERE attempts >= ? AND next_at <= ? LIMIT 1").get(RELAY_AFTER_ATTEMPTS, at);
}
export function relayDue(node, relay, now = Date.now(), env = process.env) {
    const p = paceOf(node, relay);
    const base = relayPollMs(node, relay, env);
    const interval = Math.min(base * 2 ** p.idle, base * idleFactor(env));
    if (now < p.retryAfter)
        return { due: false, why: "retry-after", interval_ms: interval, next_at: p.retryAfter };
    if (p.last === -Infinity)
        return { due: true, why: "first", interval_ms: interval, next_at: now };
    if (now - p.last >= interval)
        return { due: true, why: "interval", interval_ms: interval, next_at: now };
    if (relayWorkDue(node, now))
        return { due: true, why: "outbound", interval_ms: interval, next_at: now };
    return { due: false, why: "wait", interval_ms: interval, next_at: p.last + interval };
}
/** Seconds or an HTTP date; capped at 1 h. */
export function retryAfterMs(v, now = Date.now()) {
    if (!v)
        return null;
    const s = Number(v);
    const ms = Number.isFinite(s) ? s * 1000 : Date.parse(v) - now;
    return Number.isFinite(ms) && ms > 0 ? Math.min(ms, MAX_POLL_MS) : null;
}
/**
 * One daemon tick's relay work (v2 push and receive), when due. A v1-only relay reports mode "v1" and the caller runs its
 * v1 drain after the LAN pass, as before. Every fetch of the pass is watched for 429 so Retry-After holds the next pass.
 */
export async function relayTick(node, relay, o = {}) {
    const now = o.now ?? Date.now(), env = o.env ?? process.env, f0 = o.f ?? fetch;
    const due = relayDue(node, relay, now, env);
    if (!due.due)
        return { ran: false, due };
    const p = paceOf(node, relay);
    const first = p.last === -Infinity; // the first pass enrols; it does not count as idle
    p.last = now;
    let limited = null;
    const f = async (input, init) => {
        const res = await f0(input, init);
        if (res.status === 429)
            limited = Math.max(limited ?? 0, retryAfterMs(res.headers.get("retry-after"), now) ?? relayPollMs(node, relay, env) * idleFactor(env));
        return res;
    };
    const route = await relayRoute(node, relay, f).catch((e) => ({ mode: "skip", why: e.message }));
    let moved = 0;
    if (route.mode === "v2") {
        const pushed = await relayPushOutbox(node, route.session, now);
        moved += pushed.accepted + pushed.rejected + await relayPushReceipts(node, route.session, now);
        moved += await relayReceive(node, route.session);
    }
    if (limited !== null)
        p.retryAfter = now + limited;
    // Idle backoff only for a pass that reached a v2 relay and found nothing; work, errors and v1 keep the base interval.
    p.idle = route.mode === "v2" && moved === 0 ? (first ? 0 : Math.min(p.idle + 1, 16)) : 0;
    return { ran: true, due, mode: route.mode, ...(route.mode === "skip" ? { why: route.why } : {}), moved };
}
