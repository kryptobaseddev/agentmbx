// Paired exact named-session presence receipt. Explicitly enabled bounded transport below; never a daemon loop.
// Old nexus.json metadata alone is not authority. Neither a receipt nor a host heartbeat is a mailbox read or wake.
import { createHash, createHmac, randomBytes } from "node:crypto";
import { canonical, fingerprint, signData } from "./crypto.js";
import { identityGeneration } from "./identity-control.js";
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
export const sessionPresenceDigest = (body) => createHash("sha256").update(canonical(body)).digest("hex");
export const sessionPresenceMessage = (body, digest) => ["nexus-session-presence/v1", "POST", SESSION_PRESENCE_PATH, body.heartbeat_at, body.nonce, digest].join("\n");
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
        const leaseGeneration = identityGeneration(lease.token), nonce = deps.nonce?.() ?? randomBytes(24).toString("base64url");
        if (!leaseGeneration || !/^[0-9a-f]{64}$/.test(leaseGeneration) || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce))
            return null;
        // moveSession and adoptKey preserve the lease token. Bind its opaque generation to the exact
        // native session, verified control-key fingerprint and both process births, without publishing any of them.
        const generation = createHmac("sha256", Buffer.from(leaseGeneration, "hex")).update(canonical({
            domain: "agentmbx.holder-session/v1", cli: lease.cli, session: lease.session_id, control: lease.key_fp,
            holder_pid: lease.holder_pid, holder_start: lease.holder_start, native_pid: native.pid, native_start: native.pid_start,
        })).digest("hex");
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
    return a;
};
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
