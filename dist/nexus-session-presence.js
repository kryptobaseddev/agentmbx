// Paired exact named-session presence receipt. Explicitly enabled bounded transport below; never a daemon loop.
// Old nexus.json metadata alone is not authority. Neither a receipt nor a host heartbeat is a mailbox read or wake.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { canonical, fingerprint, signData } from "./crypto.js";
import { identityGeneration } from "./identity-control.js";
import { hasHeldScope } from "./identity-leases.js";
import { readProcsFresh, recordedStartEpochMs } from "./proc.js";
import { readNexusLink, signHostRequest } from "./nexus-presence.js";
import { z } from "./vendor/zod.js";
export const SESSION_PRESENCE_PATH = "/v1/host/session-presence";
export const SESSION_LEASE_MAX_MS = 60_000;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const positiveInt = (n) => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
const inspectFresh = (pids) => new Map([...readProcsFresh(pids)].map(([pid, value]) => [pid, value === "gone" ? { alive: false, start: null } :
        value === null ? { alive: null, start: null } : { alive: true, start: value.start }]));
// Unlike the permissive reuse detector, unparseable different birth formats are not positive proof.
const sameBirth = (recorded, live) => {
    if (!live)
        return false;
    if (recorded === live)
        return true;
    // Linux records include the boot ID. Normalizing both against today's /proc/stat would
    // otherwise lend the same tick count from a previous boot. Mixed Linux/ps formats are unknown.
    if (recorded.startsWith("linux:") || live.startsWith("linux:")) {
        const a = /^linux:([^:]+):(\d+)$/.exec(recorded), b = /^linux:([^:]+):(\d+)$/.exec(live);
        return !!a && !!b && a[1] === b[1] && a[2] === b[2];
    }
    const a = recordedStartEpochMs(recorded), b = recordedStartEpochMs(live);
    return a !== null && b !== null && a === b;
};
// moveSession and adoptKey preserve the token. The opaque epoch covers the exact native session,
// control key and both process births without exporting any raw identifier.
function holderEpoch(lease, native) {
    const leaseGeneration = identityGeneration(lease.token);
    if (!leaseGeneration || !/^[0-9a-f]{64}$/.test(leaseGeneration))
        return null;
    return createHmac("sha256", Buffer.from(leaseGeneration, "hex")).update(canonical({
        domain: "agentmbx.holder-session/v1", cli: lease.cli, session: lease.session_id, control: lease.key_fp,
        holder_pid: lease.holder_pid, holder_start: lease.holder_start, native_pid: native.pid, native_start: native.pid_start,
    })).digest("hex");
}
export const sessionPresenceDigest = (body) => createHash("sha256").update(canonical(body)).digest("hex");
export const sessionPresenceMessage = (body, digest) => [body.version === "agentmbx.session-presence/v2" ? "nexus-session-presence/v2" : "nexus-session-presence/v1", "POST", SESSION_PRESENCE_PATH, body.heartbeat_at, body.nonce, digest].join("\n");
/**
 * Build a bounded observed-liveness receipt only for an exact native held session. The fresh PID read
 * refuses an unreadable process or a store write lock/MCP loop; no cached process evidence is used.
 * This is not a promise that a process survives beyond the observation.
 * Does not attach/renew/release a lease, resolve a question, grant authority, or send network traffic.
 * CLEO parked owner decisions require a future locally correlated evidence source; never infer from unread mail.
 */
export function buildSessionPresenceReceipt(node, authority, agent, deps = {}) {
    const now = deps.nowMs ?? Date.now();
    const link = readNexusLink(node.home);
    if (!authority || !link || !authority.active || !authority.unique || authority.enrolment_id !== link.enrolment_id ||
        authority.api_url !== link.api_url || authority.host_name !== node.host.toLowerCase() || !NAME.test(agent) || !NAME.test(authority.host_name) ||
        ![authority.organization_id, authority.owner_id, authority.device_id, authority.enrolment_id].every(id => ID.test(id)) ||
        !positiveInt(authority.host_key_epoch) || authority.ed25519_pub !== Buffer.from(node.key.publicKey, "base64").toString("base64url"))
        return null;
    const authorityExpiry = Date.parse(authority.expires_at);
    if (!Number.isFinite(now) || !Number.isFinite(authorityExpiry) || authorityExpiry <= now)
        return null;
    try {
        const readLease = () => node.store.db.prepare("SELECT * FROM identity_leases WHERE name=?").get(agent);
        const readSession = (lease) => node.store.db.prepare("SELECT pid,pid_start,session_key FROM sessions WHERE agent=? AND cli=? AND session_id=?").get(agent, lease.cli, lease.session_id);
        const lease = readLease();
        if (!lease || lease.released_at !== null || !lease.token || !positiveInt(lease.holder_pid) || !lease.holder_start ||
            !lease.session_id || lease.session_id.startsWith("mcp-") || node.store.get(`identity-conflict:${agent}`) !== undefined ||
            !Number.isFinite(lease.heartbeat_at) || !positiveInt(lease.idle_ttl) || lease.heartbeat_at > now)
            return null;
        const expiry = Math.min(lease.heartbeat_at + SESSION_LEASE_MAX_MS, lease.heartbeat_at + lease.idle_ttl, authorityExpiry);
        if (expiry <= now)
            return null;
        const native = readSession(lease);
        if (!native || !positiveInt(native.pid) || !native.pid_start || !native.session_key || fingerprint(native.session_key) !== lease.key_fp)
            return null;
        const processes = (deps.inspect ?? inspectFresh)([lease.holder_pid, native.pid]);
        const holder = processes.get(lease.holder_pid), session = processes.get(native.pid);
        if (holder?.alive !== true || !sameBirth(lease.holder_start, holder.start) || session?.alive !== true || !sameBirth(native.pid_start, session.start))
            return null;
        // Re-read the lease/session after the process evidence: a takeover, release, renewal or rebound native session
        // must not sign the old snapshot. The next presence tick can observe the new holder.
        const current = readLease(), currentSession = readSession(lease);
        if (!current || canonical(current) !== canonical(lease) || canonical(currentSession ?? null) !== canonical(native) ||
            node.store.get(`identity-conflict:${agent}`) !== undefined)
            return null;
        const generation = holderEpoch(lease, native), nonce = deps.nonce?.() ?? randomBytes(24).toString("base64url");
        if (!generation || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce))
            return null;
        const body = {
            version: "agentmbx.session-presence/v1", organization_id: authority.organization_id, owner_id: authority.owner_id,
            device_id: authority.device_id, enrolment_id: authority.enrolment_id, host_key_epoch: authority.host_key_epoch,
            agent, mailbox: `${agent}@${authority.host_name}`, holder_session_epoch: generation, heartbeat_at: new Date(lease.heartbeat_at).toISOString(),
            expires_at: new Date(expiry).toISOString(), state: "active", nonce,
        };
        const body_sha256 = sessionPresenceDigest(body);
        const signature = Buffer.from(signData(node.key.privateKey, sessionPresenceMessage(body, body_sha256)), "base64").toString("base64url");
        return { body, body_sha256, signature };
    }
    catch {
        return null;
    }
}
const Authority = z.object({
    organization_id: z.uuid(), owner_id: z.uuid(), device_id: z.uuid(), enrolment_id: z.uuid(),
    host_name: z.string().regex(NAME), host_key_epoch: z.int().min(1).max(2147483646),
    ed25519_pub: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    api_url: z.string().url(), expires_at: z.iso.datetime({ precision: 3 }),
    mailbox_check_issued_at: z.iso.datetime({ precision: 3 }).optional(),
    active: z.literal(true), unique: z.literal(true),
}).strict();
const validAuthority = (node, link, raw, expected, now) => {
    const result = Authority.safeParse(raw);
    if (!result.success)
        return null;
    const a = result.data, current = readNexusLink(node.home);
    if (!current || current.api_url !== link.api_url || current.enrolment_id !== link.enrolment_id ||
        a.api_url !== link.api_url || a.enrolment_id !== link.enrolment_id ||
        a.host_name !== node.host.toLowerCase() || a.ed25519_pub !== Buffer.from(node.key.publicKey, "base64").toString("base64url") ||
        a.organization_id !== expected.organization_id || a.owner_id !== expected.owner_id || a.device_id !== expected.device_id ||
        !Number.isSafeInteger(expected.minimum_epoch) || expected.minimum_epoch < 0 || a.host_key_epoch < expected.minimum_epoch ||
        !Number.isFinite(now) || !(Date.parse(a.expires_at) > now && Date.parse(a.expires_at) <= now + 303_000))
        return null;
    if (a.mailbox_check_issued_at && !validMailboxCheckIssuance(a, now))
        return null;
    return a;
};
function validMailboxCheckIssuance(authority, now) {
    const issued = Date.parse(authority.mailbox_check_issued_at ?? ""), expiry = Date.parse(authority.expires_at);
    return Number.isFinite(issued) && Number.isFinite(expiry) && new Date(issued).toISOString() === authority.mailbox_check_issued_at &&
        issued <= now && expiry > now && expiry > issued && expiry - issued <= 300000;
}
async function responseData(res) {
    if (!res.ok || !res.body) {
        await res.body?.cancel();
        return undefined;
    }
    const reader = res.body.getReader(), chunks = [];
    let size = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done)
                break;
            size += value.byteLength;
            if (size > 4096) {
                await reader.cancel();
                return undefined;
            }
            chunks.push(value);
        }
        return JSON.parse(Buffer.concat(chunks).toString("utf8")).data;
    }
    finally {
        reader.releaseLock();
    }
}
async function request(node, link, method, target, input, timeout, opts) {
    if (!(timeout > 0))
        return undefined;
    const res = await (opts.fetch ?? fetch)(link.api_url + target, {
        method, redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(Math.ceil(Math.min(10_000, timeout))),
        headers: { ...(input === undefined ? {} : { "content-type": "application/json" }),
            ...signHostRequest(node.key, { enrolmentId: link.enrolment_id, method, target, nowMs: Date.now() }) },
        ...(input === undefined ? {} : { body: JSON.stringify(input) }),
    });
    return responseData(res);
}
/** Read only on an explicit onboarding/reauth/identity change, never an added polling loop. */
export async function readSessionPresenceMetadata(node, expected, opts = {}) {
    if (opts.enabled !== true)
        return null;
    const link = readNexusLink(node.home);
    if (!link)
        return null;
    try {
        const target = `/v1/host/enrolments/${link.enrolment_id}/session-presence-metadata`;
        const raw = await request(node, link, "GET", target, undefined, 10_000, opts);
        return validAuthority(node, link, raw, expected, (opts.now ?? Date.now)());
    }
    catch {
        return null;
    }
}
/** Single bounded submission of newly observed actual native holder evidence. No retry, poll or lease renewal. */
export async function sendSessionPresenceReceipt(node, authority, expected, agent, opts = {}) {
    if (opts.enabled !== true)
        return "disabled";
    const link = readNexusLink(node.home), now = (opts.now ?? Date.now)();
    if (!link || !authority || !validAuthority(node, link, authority, expected, now))
        return "unproven";
    const proof = buildSessionPresenceReceipt(node, authority, agent, { nowMs: now });
    if (!proof)
        return "unproven";
    try {
        const raw = await request(node, link, "POST", SESSION_PRESENCE_PATH, proof, Date.parse(proof.body.expires_at) - (opts.now ?? Date.now)(), opts);
        return z.object({ accepted: z.literal(true) }).strict().safeParse(raw).success ? "accepted" : "unconfirmed";
    }
    catch {
        return "unconfirmed";
    }
}
// Read-result recording is separate from the existing session proof and stays off until an explicitly enabled caller.
export const MAILBOX_CHECK_RECORDING_FLAG = "MBX_NEXUS_MAILBOX_CHECK_RECEIPTS";
export const MAILBOX_CHECK_COALESCE_MS = 5_000;
const pendingChecks = new WeakSet();
const checkKey = (agent) => `nexus.session-mailbox-check:${agent}`;
const validLocalTime = (lease, at) => Number.isSafeInteger(at) && at >= lease.claimed_at && at >= lease.heartbeat_at &&
    positiveInt(lease.idle_ttl) && at < lease.heartbeat_at + lease.idle_ttl;
function localCheckEpoch(node, agent, now, caller) {
    if (!NAME.test(agent) || node.store.get(`identity-conflict:${agent}`) !== undefined)
        return null;
    const lease = node.store.db.prepare("SELECT * FROM identity_leases WHERE name=?").get(agent);
    if (!lease || lease.released_at !== null || !lease.token || !positiveInt(lease.holder_pid) || !lease.holder_start ||
        !lease.session_id || lease.session_id.startsWith("mcp-") || !validLocalTime(lease, now))
        return null;
    if (caller && (caller.agent !== agent || caller.token !== lease.token || caller.cli !== lease.cli ||
        caller.sessionId !== lease.session_id || caller.keyFp !== lease.key_fp || caller.pid !== lease.holder_pid ||
        caller.start !== lease.holder_start))
        return null;
    const native = node.store.db.prepare("SELECT pid,pid_start,session_key FROM sessions WHERE agent=? AND cli=? AND session_id=?")
        .get(agent, lease.cli, lease.session_id);
    if (!native || !positiveInt(native.pid) || !native.pid_start || !native.session_key ||
        fingerprint(native.session_key) !== lease.key_fp)
        return null;
    return holderEpoch(lease, native);
}
/** Capture only within the actual successful holder-fenced inbox callback. No writes or process scan here. */
export function captureMailboxCheck(node, caller, result, now = Date.now()) {
    try {
        const r = result;
        if (!r || r.isError || r.structuredContent?.unbound || !Array.isArray(r.structuredContent?.messages) ||
            !hasHeldScope(node.store, caller.agent))
            return null;
        const epoch = localCheckEpoch(node, caller.agent, now, caller);
        if (!epoch)
            return null;
        const observation = Object.freeze({ agent: caller.agent, holder_session_epoch: epoch, checked_at_ms: now });
        pendingChecks.add(observation);
        return observation;
    }
    catch {
        return null;
    }
}
function storedMailboxCheck(node, agent) {
    try {
        const o = JSON.parse(node.store.get(checkKey(agent)) ?? "null");
        return o && o.agent === agent && /^[0-9a-f]{64}$/.test(o.holder_session_epoch) &&
            Number.isSafeInteger(o.checked_at_ms) ? o : null;
    }
    catch {
        return null;
    }
}
/** A successful read transaction has ended. Recheck exact epoch in a short local write; a moved/released
 * lease, changed native key/process identity or expired holder cannot publish the old check.
 * Best effort: an unavailable store never changes the tool result. One latest row per mailbox, coalesced.
 */
export function commitMailboxCheck(node, observation, now = Date.now()) {
    if (!observation || !pendingChecks.delete(observation))
        return false;
    const { agent, checked_at_ms, holder_session_epoch } = observation;
    if (!Number.isSafeInteger(now) || checked_at_ms > now || now - checked_at_ms > MAILBOX_CHECK_COALESCE_MS)
        return false;
    try {
        const prior = storedMailboxCheck(node, agent);
        if (prior?.holder_session_epoch === holder_session_epoch && checked_at_ms - prior.checked_at_ms < MAILBOX_CHECK_COALESCE_MS)
            return false;
        return node.store.tx(() => {
            if (localCheckEpoch(node, agent, now) !== holder_session_epoch)
                return false;
            const current = storedMailboxCheck(node, agent);
            if (current && (checked_at_ms <= current.checked_at_ms ||
                (current.holder_session_epoch === holder_session_epoch && checked_at_ms - current.checked_at_ms < MAILBOX_CHECK_COALESCE_MS)))
                return false;
            node.store.set(checkKey(agent), JSON.stringify(observation));
            return true;
        });
    }
    catch {
        return false;
    }
}
/** A stored check is not by itself liveness. Pair only with an independently newly built live session proof;
 * do not renew it from heartbeat, message arrival, owner inbox, history, background read marks or wake.
 */
export function mailboxCheckForProof(node, proof, now = Date.now()) {
    if (!Number.isSafeInteger(now) || Date.parse(proof.body.expires_at) <= now ||
        Date.parse(proof.body.heartbeat_at) > now)
        return null;
    if (localCheckEpoch(node, proof.body.agent, now) !== proof.body.holder_session_epoch)
        return null;
    const check = storedMailboxCheck(node, proof.body.agent);
    return check && check.holder_session_epoch === proof.body.holder_session_epoch &&
        check.checked_at_ms <= now && check.checked_at_ms >= now - SESSION_LEASE_MAX_MS ? check : null;
}
/** Separately versioned v2 signer, explicitly disabled by default. Build a fresh real holder proof first;
 * only a recent exact same-epoch actual check may be included. Neither a v1 heartbeat nor inventory,
 * transport acceptance, message arrival or old/rebound check is converted to actual mailbox evidence.
 * No posting is wired until Nexus supports its own versioned durable commit and gate.
 */
export function buildMailboxCheckReceipt(node, authority, agent, opts = {}) {
    if (opts.enabled !== true || !authority)
        return null;
    const now = opts.nowMs ?? Date.now();
    if (!validMailboxCheckIssuance(authority, now))
        return null;
    const issued = Date.parse(authority.mailbox_check_issued_at ?? "");
    const session = buildSessionPresenceReceipt(node, authority, agent, { nowMs: now });
    if (!session)
        return null;
    try {
        const check = mailboxCheckForProof(node, session, now);
        if (!check || check.checked_at_ms < issued)
            return null;
        const expires = Math.min(Date.parse(session.body.expires_at), check.checked_at_ms + SESSION_LEASE_MAX_MS);
        if (!(expires > now && expires > Date.parse(session.body.heartbeat_at) && expires > check.checked_at_ms))
            return null;
        const body = { ...session.body, version: "agentmbx.session-presence/v2",
            mailbox_checked_at: new Date(check.checked_at_ms).toISOString(), expires_at: new Date(expires).toISOString() };
        const body_sha256 = sessionPresenceDigest(body);
        const signature = Buffer.from(signData(node.key.privateKey, sessionPresenceMessage(body, body_sha256)), "base64").toString("base64url");
        return { body, body_sha256, signature };
    }
    catch {
        return null;
    }
}
/** Exact signed version opt-in. Existing v1 metadata uses the old no-query shape.
 * Fetch only when explicitly preparing/updating authority, not periodic polling; a pre-issuance
 * local check can never be promoted under the newly issued cloud binding metadata.
 */
export async function readMailboxCheckMetadata(node, expected, opts = {}) {
    if (opts.enabled !== true || opts.mailboxCheckEnabled !== true)
        return null;
    const link = readNexusLink(node.home);
    if (!link)
        return null;
    try {
        const target = `/v1/host/enrolments/${link.enrolment_id}/session-presence-metadata?version=2`;
        const raw = await request(node, link, "GET", target, undefined, 10_000, opts);
        const now = (opts.now ?? Date.now)(), authority = validAuthority(node, link, raw, expected, now);
        return authority && validMailboxCheckIssuance(authority, now) ? authority : null;
    }
    catch {
        return null;
    }
}
/** V2 is an independently explicit one-shot operation, not a fallback or replacement for v1.
 * Caller must separately enable receipt transport and mailbox-check semantics with fresh authority.
 * No new daemon/poll/retry, no wake or individual message-content read.
 */
export async function sendMailboxCheckReceipt(node, authority, expected, agent, opts = {}) {
    if (opts.enabled !== true || opts.mailboxCheckEnabled !== true)
        return "disabled";
    const link = readNexusLink(node.home), now = (opts.now ?? Date.now)();
    if (!link || !authority || !validAuthority(node, link, authority, expected, now))
        return "unproven";
    const proof = buildMailboxCheckReceipt(node, authority, agent, { enabled: true, nowMs: now });
    if (!proof)
        return "unproven";
    try {
        const raw = await request(node, link, "POST", SESSION_PRESENCE_PATH, proof, Date.parse(proof.body.expires_at) - (opts.now ?? Date.now)(), opts);
        return z.object({ accepted: z.literal(true) }).strict().safeParse(raw).success ? "accepted" : "unconfirmed";
    }
    catch {
        return "unconfirmed";
    }
}
