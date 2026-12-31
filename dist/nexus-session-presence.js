// Paired exact named-session presence foundation. No networking here; a future Nexus link handshake must supply
// the verified owner/device/enrolment/key generation context. Old nexus.json metadata is not authority.
import { createHash, randomBytes } from "node:crypto";
import { canonical, signData } from "./crypto.js";
import { identityGeneration } from "./identity-control.js";
import { inspectLeaseProcesses } from "./identity-leases.js";
import { readNexusLink } from "./nexus-presence.js";
export const SESSION_PRESENCE_PATH = "/v1/host/session-presence";
export const SESSION_LEASE_MAX_MS = 60_000;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const positiveInt = (n) => typeof n === "number" && Number.isSafeInteger(n) && n > 0;
export const sessionPresenceDigest = (body) => createHash("sha256").update(canonical(body)).digest("hex");
export const sessionPresenceMessage = (body, digest) => ["nexus-session-presence/v1", "POST", SESSION_PRESENCE_PATH, body.heartbeat_at, body.nonce, digest].join("\n");
/**
 * Build a signed receipt only for an exact current, native, held session observed on this host.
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
        const readSession = (lease) => node.store.db.prepare("SELECT pid,pid_start FROM sessions WHERE agent=? AND cli=? AND session_id=?").get(agent, lease.cli, lease.session_id);
        const lease = readLease();
        if (!lease || lease.released_at !== null || !lease.token || !positiveInt(lease.holder_pid) || !lease.holder_start ||
            !lease.session_id || lease.session_id.startsWith("mcp-") || node.store.get(`identity-conflict:${agent}`) !== undefined ||
            !Number.isFinite(lease.heartbeat_at) || !positiveInt(lease.idle_ttl) || lease.heartbeat_at > now)
            return null;
        const expiry = Math.min(lease.heartbeat_at + SESSION_LEASE_MAX_MS, lease.heartbeat_at + lease.idle_ttl, authorityExpiry);
        if (expiry <= now)
            return null;
        const native = readSession(lease);
        if (!native || !positiveInt(native.pid) || !native.pid_start)
            return null;
        const processes = (deps.inspect ?? inspectLeaseProcesses)([lease.holder_pid, native.pid]);
        const holder = processes.get(lease.holder_pid), session = processes.get(native.pid);
        if (holder?.alive !== true || holder.start !== lease.holder_start || session?.alive !== true || session.start !== native.pid_start)
            return null;
        // Re-read the lease/session after the process evidence: a takeover, release, renewal or rebound native session
        // must not sign the old snapshot. The next presence tick can observe the new holder.
        const current = readLease(), currentSession = readSession(lease);
        if (!current || canonical(current) !== canonical(lease) || canonical(currentSession ?? null) !== canonical(native) ||
            node.store.get(`identity-conflict:${agent}`) !== undefined)
            return null;
        const generation = identityGeneration(lease.token), nonce = deps.nonce?.() ?? randomBytes(24).toString("base64url");
        if (!generation || !/^[0-9a-f]{64}$/.test(generation) || !/^[A-Za-z0-9_-]{16,128}$/.test(nonce))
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
