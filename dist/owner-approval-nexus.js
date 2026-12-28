// T16034 (cleocode): carry an owner approval over CLEO Nexus. This host posts its signed request, waits, and checks the
// phone's answer itself (owner-approval.ts). It uses the link this host already has; there is no other setup.
// Nexus can delay or lose an approval, never make one: anything unexpected from it ends in "nothing changed".
import { z } from "./vendor/zod.js";
import { applyApproval, createApproval } from "./owner-approval.js";
import { readNexusLink, signHostRequest } from "./nexus-presence.js";
const APPROVALS = "/v1/host/owner-approvals", APPROVERS = "/v1/host/owner-authenticators";
const MAX_BODY = 256 * 1024, POLL_MS = 3_000;
/** The app and passkey site for each Nexus this host may be linked to. Never taken from a response. */
const SITES = {
    "https://api.cleocode.dev": { origin: "https://cleocode.dev", rpId: "cleocode.dev" },
    "https://api.staging.cleocode.dev": { origin: "https://staging.cleocode.dev", rpId: "staging.cleocode.dev" },
};
const TEXT = z.string().min(1).max(4096);
const Policy = z.object({ account_id: TEXT, origin: TEXT.optional(), rp_id: TEXT.optional(),
    approvers: z.array(z.object({ id: TEXT, raw_id: TEXT, public_key_spki: TEXT })).max(100) });
const Status = z.object({ account_id: TEXT, id: TEXT, request_hash: TEXT, status: z.enum(["pending", "approved", "denied", "expired", "cancelled"]), proof: z.unknown() });
/** One host-signed call. Throws on anything but a 2xx answer with data. */
async function call(node, link, method, target, body, deps) {
    const res = await (deps.fetch ?? fetch)(link.api_url + target, {
        method, redirect: "manual", cache: "no-store", signal: AbortSignal.timeout(10_000),
        headers: { ...(body === undefined ? {} : { "content-type": "application/json" }), ...signHostRequest(node.key, { enrolmentId: link.enrolment_id, method, target, nowMs: Date.now() }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    if (res.status < 200 || res.status >= 300)
        throw Object.assign(new Error(`Nexus answered HTTP ${res.status}`), { status: res.status });
    if (text.length > MAX_BODY)
        throw new Error("Nexus sent too much");
    return JSON.parse(text).data;
}
/** The account this enrolment belongs to, kept from its first answer. Another account later is refused until the host is enrolled again. */
function sameAccount(node, link, account) {
    const k = `nexus.approval.account:${link.enrolment_id}`, kept = node.store.get(k);
    if (kept === undefined)
        node.store.set(k, account);
    else if (kept !== account)
        throw new Error("Nexus answered for another account");
}
/** The owner's current approvers, read now. Throws when that fails; there is no cached copy. */
export async function nexusApprovers(node, link, site, deps = {}) {
    const p = Policy.parse(await call(node, link, "GET", APPROVERS, undefined, deps));
    sameAccount(node, link, p.account_id);
    if ((p.origin ?? site.origin) !== site.origin || (p.rp_id ?? site.rpId) !== site.rpId)
        throw new Error("Nexus named another site");
    return p.approvers.map((a) => ({ id: a.id, credential_id: a.raw_id, public_key: a.public_key_spki, revoked: false }));
}
/** Ask the owner's phone and, on a valid approval, run the action once. Returns when it is answered or expired. */
export async function approveOnPhone(node, o, act, deps = {}) {
    const link = readNexusLink(node.home), site = link && (deps.sites ?? SITES)[link.api_url], ownerKey = node.ownerPub;
    if (!link || !site)
        return { ok: false, reason: "this computer is not signed in to CLEO" };
    if (!ownerKey)
        return { ok: false, reason: "this computer has no owner" };
    const now = deps.now ?? Date.now, sleep = deps.sleep ?? ((ms) => new Promise((r) => { setTimeout(r, ms); }));
    const signed = createApproval(node.store, { action: o.action, project: o.project, ttlMs: o.ttlMs, requester: { agent: o.agent, host: node.host }, state: o.state?.() ?? null, ownerKey, executor: node.key, now: now() });
    const { id, exp } = signed.request, until = Date.parse(exp);
    let posted = false;
    for (; now() < until; await sleep(POLL_MS)) {
        let s;
        try {
            // The same signed bytes each time: Nexus keeps one record and sends one push per request ID.
            if (!posted) {
                await call(node, link, "POST", APPROVALS, signed, deps);
                posted = true;
            }
            s = Status.parse(await call(node, link, "GET", `${APPROVALS}/${id}`, undefined, deps));
            sameAccount(node, link, s.account_id);
            if (s.id !== id)
                throw new Error("Nexus answered for another request");
        }
        catch (e) {
            const status = e.status;
            if (status !== undefined && status >= 400 && status < 500 && status !== 408 && status !== 429)
                return { ok: false, reason: e.message };
            continue; // offline, busy or unreadable: ask again until the request expires
        }
        if (s.status === "pending")
            continue;
        if (s.status === "cancelled" || s.status === "expired" || !s.proof)
            return { ok: false, reason: s.status === "approved" ? "Nexus sent no proof of the approval" : s.status };
        return applyApproval(node.store, s.proof, { ownerKey, executorKey: node.key.publicKey, site, state: o.state, now, approvers: () => nexusApprovers(node, link, site, deps) }, act);
    }
    return { ok: false, reason: "expired" };
}
