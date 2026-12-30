// T1165: one organization mailbox alongside the configured relay, independent of local project membership.
import { nonce } from "./crypto.js";
import { HEARTBEAT_MS, parseApiUrl, readNexusLink } from "./nexus-presence.js";
import { nexusSenderAdmitted, removeNexusSender } from "./nexus-sender.js";
import { call } from "./owner-approval-nexus.js";
import { checkRelayGrant } from "./relay-grant.js";
const ROUTE = "nexus.mail-route", GRANT = "nexus.mail-grant", RETRY = "nexus.mail-retry", REFUSED = "nexus.mail-refused";
/** Only a secure origin and a single opaque organization route may receive this computer's grant. */
export function mailRelayUrl(origin, project) {
    if (typeof origin !== "string" || typeof project !== "string" || !/^mail-[a-f0-9]{24}$/.test(project))
        return null;
    try {
        const base = parseApiUrl(origin);
        return origin === base || origin === base + "/" ? base + "/p/" + project : null;
    }
    catch {
        return null;
    }
}
/** Forget the grant together with the route, including any pending renewal backoff. */
export function forgetNexusMail(node) {
    node.store.db.prepare("DELETE FROM kv WHERE k IN (?,?,?,?)").run(ROUTE, GRANT, RETRY, REFUSED);
}
/** A transient mail refusal for status and doctor. Never display remote response text. */
export function nexusMailRefusal(node) {
    const source = node.store.get(REFUSED);
    return source ? `${source === "relay" ? "The relay" : "Cleo Nexus"} is refusing mail for this computer at the moment.` : null;
}
/** Called inside the admission transaction. Only an explicit Nexus revocation ends phone approval. */
export function refuseNexusMail(node, source, now, reason) {
    if (source === "nexus" && (reason === "mail-approval-required" || reason === "host-revoked")) {
        removeNexusSender(node, reason);
        return;
    }
    node.store.db.prepare("DELETE FROM kv WHERE k=?").run(GRANT);
    node.store.set(RETRY, String(now + HEARTBEAT_MS));
    node.store.set(REFUSED, source);
    // Invalidate a renewal or a relay pass still in flight without losing the route.
    const route = nexusMailRoute(node);
    if (route)
        node.store.set(ROUTE, JSON.stringify({ ...route, generation: nonce() }));
}
/** The generation changes even when a later phone approval admits the same name and key. */
export function rememberNexusMail(node, link, sender, relay) {
    if (!relay || !nexusSenderAdmitted(node, sender.host, sender.pubkey))
        return forgetNexusMail(node);
    const old = nexusMailRoute(node);
    if (old?.relay === relay)
        return;
    forgetNexusMail(node);
    node.store.set(ROUTE, JSON.stringify({ ...sender, relay, link, generation: nonce() }));
}
/** The current route, only for the enrolment and sender that supplied it. */
export function nexusMailRoute(node) {
    const raw = node.store.get(ROUTE);
    if (!raw)
        return null;
    let r;
    try {
        r = JSON.parse(raw);
    }
    catch {
        return null;
    }
    if (!r || typeof r.relay !== "string" || typeof r.generation !== "string" || !r.link || !nexusSenderAdmitted(node, r.host, r.pubkey)
        || JSON.stringify(r.link) !== JSON.stringify(readNexusLink(node.home)))
        return null;
    const parts = r.relay.split("/p/");
    return r.relay === mailRelayUrl(parts[0], parts[1]) ? r : null;
}
/** Bind a message to its Nexus key and relay for every retry, receipt and replay. */
export function bindNexusMail(node, id, sender, relay, ourName = null) {
    node.store.db.prepare("INSERT INTO nexus_mail (msg_id,host,pubkey,relay,our_name) VALUES (?,?,?,?,?)").run(id, sender.host, sender.pubkey, relay, ourName);
}
const running = new WeakSet();
/** Independent daemon pass. Recheck admission around each network wait so off, unlink and reapproval win races. */
export async function nexusMailTick(node, deps = {}) {
    if (running.has(node))
        return;
    running.add(node);
    try {
        const route = nexusMailRoute(node);
        if (!route) {
            if (node.store.get(ROUTE))
                node.store.tx(() => { if (!nexusMailRoute(node))
                    forgetNexusMail(node); });
            return;
        }
        const now = deps.now ?? Date.now, project = route.relay.split("/p/")[1];
        const current = () => nexusMailRoute(node)?.generation === route.generation;
        const refused = (source, reason) => node.store.tx(() => {
            if (current())
                refuseNexusMail(node, source, now(), reason);
        });
        const valid = (token) => {
            if (typeof token !== "string")
                return null;
            const v = checkRelayGrant(node, token, project, now(), true);
            return "code" in v ? null : { token, exp: v.exp * 1000, renew: (v.exp - (v.exp - v.iat) / 4) * 1000 };
        };
        let grant = valid(node.store.get(GRANT));
        if ((!grant || now() >= grant.renew) && now() >= Number(node.store.get(RETRY) ?? 0)) {
            node.store.set(RETRY, String(now() + HEARTBEAT_MS));
            try {
                const data = await call(node, route.link, "GET", `/v1/host/enrolments/${route.link.enrolment_id}/mail-grant`, undefined, now() + 10_000, deps);
                const fresh = valid(data?.grant);
                if (fresh)
                    node.store.tx(() => {
                        if (!current())
                            return;
                        node.store.set(GRANT, fresh.token);
                        node.store.db.prepare("DELETE FROM kv WHERE k=? AND v='nexus'").run(REFUSED);
                        if (fresh.renew > now())
                            node.store.db.prepare("DELETE FROM kv WHERE k=?").run(RETRY);
                        grant = fresh;
                    });
            }
            catch (e) {
                const status = e?.status;
                if (status === 401 || status === 403)
                    return refused("nexus", e.reason);
                if (status === 404) {
                    node.store.tx(() => { if (current())
                        node.store.db.prepare("DELETE FROM kv WHERE k=?").run(GRANT); });
                    return;
                }
                // Retry on the next heartbeat. Never surface response text.
            }
        }
        if (!grant || !current())
            return;
        const { token, exp } = grant;
        const f = async (input, init) => {
            if (!current() || now() >= exp || !String(input).startsWith(route.relay + "/"))
                throw new Error("inactive Nexus mail route");
            const res = await (deps.fetch ?? fetch)(input, { ...init, redirect: "error" });
            if (res.status === 401 || res.status === 403)
                refused("relay");
            if (!current()) {
                await res.body?.cancel().catch(() => { });
                throw new Error("inactive Nexus mail route");
            }
            if (res.ok && node.store.get(REFUSED) === "relay")
                node.store.db.prepare("DELETE FROM kv WHERE k=? AND v='relay'").run(REFUSED);
            return res;
        };
        const { relayTick } = await import("./relay-pace.js");
        await relayTick(node, route.relay, { f, now: now(), mail: { sender: route, token } });
    }
    finally {
        running.delete(node);
    }
}
