import { relayDrainOutbox, relayPull } from "./relay-client.js";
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
/**
 * The pace is also kept in kv (relay-pace:<relay>: last pass, idle count, 429 hold), so a restarted or crash-looping daemon
 * still honours the poll floor and a Retry-After instead of running a pass at once. The in-memory copy wins while the process lives.
 */
const paceKey = (relay) => 'relay-pace:' + relay;
function loadPace(node, relay) {
    const fresh = { last: -Infinity, idle: 0, retryAfter: 0 };
    const raw = node.store.get(paceKey(relay));
    if (!raw)
        return fresh;
    try {
        const v = JSON.parse(raw);
        return { last: typeof v.last === 'number' ? v.last : -Infinity, idle: typeof v.idle === 'number' ? v.idle : 0, retryAfter: typeof v.retryAfter === 'number' ? v.retryAfter : 0 };
    }
    catch {
        return fresh;
    }
}
function savePace(node, relay, p) {
    const v = JSON.stringify({ last: Number.isFinite(p.last) ? p.last : null, idle: p.idle, retryAfter: p.retryAfter });
    try {
        if (node.store.get(paceKey(relay)) !== v)
            node.store.set(paceKey(relay), v);
    }
    catch { /* pacing must never fail a tick */ }
}
const paceOf = (node, relay) => { const k = `${node.home}\n${relay}`; let p = paces.get(k); if (!p)
    paces.set(k, p = loadPace(node, relay)); return p; };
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
/** Absolute ceiling on the idle interval (MBX_RELAY_IDLE_MAX_MS, default 60 s). The poll floor itself is never exceeded by this cap. */
export const DEFAULT_RELAY_IDLE_MAX_MS = 60_000;
const idleMax = (env = process.env) => bounded(env.MBX_RELAY_IDLE_MAX_MS, 500, 24 * MAX_POLL_MS) ?? DEFAULT_RELAY_IDLE_MAX_MS;
/** Outbound rows the relay should take now (the same selection relayPushOutbox / relayPushReceipts make). */
export function relayWorkDue(node, now = Date.now(), relay, mail) {
    const at = iso(now);
    return ["outbox", "receipt_outbox"].some(table => mail
        ? !!node.store.db.prepare(`SELECT 1 FROM ${table} o JOIN nexus_mail n USING(msg_id,host)
      WHERE n.relay=? AND n.pubkey=? AND o.attempts=0 AND o.next_at<=? LIMIT 1`).get(relay, mail.pubkey, at)
        : !!node.store.db.prepare(`SELECT 1 FROM ${table} o LEFT JOIN nexus_mail n USING(msg_id,host)
      WHERE n.msg_id IS NULL AND o.attempts>=? AND o.next_at<=? LIMIT 1`).get(RELAY_AFTER_ATTEMPTS, at));
}
export function relayDue(node, relay, now = Date.now(), env = process.env, mail) {
    const p = paceOf(node, relay);
    const base = relayPollMs(node, relay, env);
    const interval = mail ? base : Math.min(base * 2 ** p.idle, base * idleFactor(env), Math.max(base, idleMax(env)));
    if (now < p.retryAfter)
        return { due: false, why: "retry-after", interval_ms: interval, next_at: p.retryAfter };
    if (p.last === -Infinity)
        return { due: true, why: "first", interval_ms: interval, next_at: now };
    if (now - p.last >= interval)
        return { due: true, why: "interval", interval_ms: interval, next_at: now };
    if (relayWorkDue(node, now, relay, mail))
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
 * Both protocols try due rows before the LAN pass advances their backoff. Watch every fetch for Retry-After.
 */
export async function relayTick(node, relay, o = {}) {
    const now = o.now ?? Date.now(), env = o.env ?? process.env, f0 = o.f ?? fetch;
    const due = relayDue(node, relay, now, env, o.mail?.sender);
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
    const route = await relayRoute(node, relay, f, o.mail).catch((e) => ({ mode: "skip", why: o.mail ? "Nexus mail route unavailable" : e.message }));
    let moved = 0;
    if (route.mode === "v2") {
        const pushed = await relayPushOutbox(node, route.session, now);
        moved += pushed.accepted + pushed.rejected + await relayPushReceipts(node, route.session, now);
        moved += await relayReceive(node, route.session);
    }
    else if (route.mode === "v1") {
        moved += (await relayDrainOutbox(node, relay, f, now)).pushed;
        if (limited === null)
            moved += await relayPull(node, relay, f, now);
    }
    if (limited !== null)
        p.retryAfter = now + limited;
    // Idle backoff only for a pass that reached a v2 relay and found nothing; work, errors and v1 keep the base interval.
    p.idle = route.mode === "v2" && moved === 0 ? (first ? 0 : Math.min(p.idle + 1, 16)) : 0;
    savePace(node, relay, p);
    return { ran: true, due, mode: route.mode, ...(route.mode === "skip" ? { why: route.why } : {}), moved };
}
