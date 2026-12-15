// T592 (T588 S2): owner-signed autonomy modes and the epoch-fenced lead seat (ADR-100 invariant 3, D049, D050, D054).
// One seat per project key. Every head change appends one row at epoch+1 under compare-and-swap at the project's home
// authority; a writer holding an older epoch is refused. The seat sits behind LeadSeat so a Nexus-backed seat (cleocode
// T14935) can replace the local one for linked projects without changing this protocol.
// Modes are owner-signed: one global record, inherited, with an optional per-project override. They name WHO approves a
// fixed catalog of project-local lifecycle controls and how the owner hears of it, never which powers exist.
import { z } from "zod";
import { canonical, fingerprint, signData, ulid, verifyData } from "./crypto.js";
import { LEAD_DEFAULT_TTL_MS, LEAD_MAX_TTL_MS, LeadRevocationSchema, legacyHead, signedBy } from "./lead-record.js";
import { allocateProjectMailbox, projectMailboxByKey } from "./project-mailbox.js";
import { resolveProject } from "./project-key.js";
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
const ULID = z.string().min(10).max(40);
const AGENT = z.string().regex(/^[a-z0-9][a-z0-9-]{1,39}$/);
// ---- modes ---------------------------------------------------------------------------------------------------------
export const LEAD_MODES = ["strict", "balanced", "yolo"];
/** The scope of the one global setting. Any other scope is a project key (resolveProject(folder).key). */
export const GLOBAL_SCOPE = "*";
const LeadModeRecordSchema = z.object({
    v: z.literal(1), type: z.literal("lead-mode"), id: ULID,
    // "inherit" ends a project override; it is meaningless (and refused) for the global setting.
    mode: z.enum([...LEAD_MODES, "inherit"]), scope: z.string().min(1).max(1024),
    // Generation per scope: the record names the generation it creates, so a replayed or concurrently signed record loses the CAS.
    gen: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), iat: z.string().datetime(), owner_fp: z.string().min(4).max(64),
}).strict().refine((r) => !(r.mode === "inherit" && r.scope === GLOBAL_SCOPE), "the global mode cannot inherit");
export function makeLeadMode(o) {
    const now = o.now ?? new Date();
    return LeadModeRecordSchema.parse({ v: 1, type: "lead-mode", id: ulid(now.getTime()), mode: o.mode, scope: o.scope, gen: o.gen, iat: now.toISOString(), owner_fp: fingerprint(o.ownerPub) });
}
export const leadModeSummary = (r) => r.scope === GLOBAL_SCOPE
    ? `Set the AgentMBX lead autonomy mode to ${r.mode} for every project without its own setting (generation ${r.gen}).`
    : r.mode === "inherit" ? `Remove the lead autonomy override of project ${r.scope}; it inherits the global mode again (generation ${r.gen}).`
        : `Set the lead autonomy mode of project ${r.scope} to ${r.mode} (generation ${r.gen}).`;
/** The current generation of one mode scope (0 when none was ever signed). */
export function modeGeneration(store, scope) {
    return store.db.prepare("SELECT MAX(gen) AS g FROM lead_modes WHERE scope=?").get(scope).g ?? 0;
}
/** Store an owner-signed mode record. Compare-and-swap on its scope's generation: replays and concurrent losers are refused. */
export function storeLeadMode(node, rec, sig) {
    const p = LeadModeRecordSchema.safeParse(rec);
    if (!p.success)
        fail("LEAD_MODE_INVALID", `invalid lead mode record: ${p.error.issues[0]?.message ?? "shape"}`);
    const r = p.data;
    if (!signedBy(node, r, sig, r.owner_fp))
        fail("LEAD_MODE_SIGNATURE", "lead mode record is not signed by an owner key this host trusts");
    node.store.tx(() => {
        const gen = modeGeneration(node.store, r.scope);
        if (r.gen !== gen + 1)
            fail("LEAD_MODE_STALE", `the ${r.scope === GLOBAL_SCOPE ? "global" : "project"} lead mode is at generation ${gen}; this record was signed for generation ${r.gen} (replayed or lost a concurrent change)`);
        node.store.db.prepare("INSERT INTO lead_modes (scope,gen,id,record,sig,received_at) VALUES (?,?,?,?,?,?)").run(r.scope, r.gen, r.id, JSON.stringify(r), sig, new Date().toISOString());
        node.store.audit("lead.mode_set", { id: r.id, scope: r.scope, gen: r.gen, mode: r.mode });
    });
    return r;
}
/** Verify one stored mode row now. Null when it is malformed or not signed by a trusted owner. */
function verifiedModeRow(node, row) {
    if (!row)
        return null;
    try {
        const p = LeadModeRecordSchema.safeParse(JSON.parse(row.record));
        if (!p.success || p.data.id !== row.id || p.data.scope !== row.scope || p.data.gen !== row.gen)
            return null;
        return signedBy(node, p.data, row.sig, p.data.owner_fp) ? p.data : null;
    }
    catch {
        return null;
    }
}
const modeRow = (store, sql, arg, arg2) => store.db.prepare(`SELECT id,record,sig,scope,gen FROM lead_modes WHERE ${sql}`).get(...(arg2 === undefined ? [arg] : [arg, arg2]));
/** The mode a project runs under now: its newest override, else the newest global record, else unsigned balanced.
 *  Only the newest generation of a scope counts: an invalid newest record is a fault, never a fallback to an older one. */
export function effectiveMode(node, key) {
    for (const scope of [key, GLOBAL_SCOPE]) {
        const gen = modeGeneration(node.store, scope);
        if (!gen)
            continue;
        const r = verifiedModeRow(node, modeRow(node.store, "scope=? AND gen=?", scope, gen));
        const source = scope === GLOBAL_SCOPE ? "global" : "project";
        if (!r)
            return { mode: "balanced", source, authorized: false, id: null, gen, scope, fault: `the newest ${source} lead mode record (generation ${gen}) failed verification; the owner must sign a new one` };
        if (r.mode === "inherit")
            continue;
        return { mode: r.mode, source, authorized: true, id: r.id, gen, scope, fault: null };
    }
    return { mode: "balanced", source: "default", authorized: false, id: null, gen: 0, scope: GLOBAL_SCOPE, fault: "no owner-signed lead mode; balanced is the default, but nothing is automatic until the owner signs it (agentmbx lead mode set balanced)" };
}
// ---- the fixed control catalog -------------------------------------------------------------------------------------
/** D040: ONE project-local catalog for every mode. Modes change approval and notification, never this list. */
export const LEAD_CONTROL_CATALOG = [
    "lead.fill-vacancy", "lead.replace-stale", "inbox.acceptance", "inbox.response-availability", "inbox.auto-response",
    "inbox.forward-target", "inbox.pileup-alerts", "inbox.disposition", "project.membership", "project.routing",
];
/** Outside the catalog in EVERY mode: these stay behind their own owner signature. */
export const LEAD_PROTECTED = ["owner-keys", "credentials", "policy-grants", "other-projects", "deletion"];
const HANDLING = {
    strict: { approval: "owner", notify: "owner-request" },
    balanced: { approval: "mode", notify: "digest" },
    yolo: { approval: "mode", notify: "audit" },
};
/** Who approves `control` under `mode`. Protected or unknown controls, and any unsigned or invalid mode, always need the owner. */
export function modeDecision(mode, control) {
    if (LEAD_PROTECTED.includes(control))
        return { approval: "owner", notify: "owner-request", reason: `${control} is protected in every mode` };
    if (!LEAD_CONTROL_CATALOG.includes(control))
        return { approval: "owner", notify: "owner-request", reason: `${control} is not a lead lifecycle control` };
    if (!mode.authorized)
        return { approval: "owner", notify: "owner-request", reason: mode.fault ?? "no signed mode" };
    return { ...HANDLING[mode.mode], reason: `${mode.mode} (${mode.source} mode ${mode.id}, generation ${mode.gen})` };
}
const SEAT_COLUMNS = "key,epoch,kind,ref,record,sig,at";
export function localLeadSeat(store) {
    const read = (key) => store.db.prepare(`SELECT ${SEAT_COLUMNS} FROM lead_seats WHERE key=? ORDER BY epoch DESC LIMIT 1`).get(key) ?? null;
    return {
        read,
        at: (key, epoch) => store.db.prepare(`SELECT ${SEAT_COLUMNS} FROM lead_seats WHERE key=? AND epoch=?`).get(key, epoch) ?? null,
        compareAndSwap: (key, expected, next, now = new Date()) => store.tx(() => {
            const epoch = read(key)?.epoch ?? 0;
            if (epoch !== expected)
                fail("LEAD_EPOCH_STALE", `the lead seat of ${key} is at epoch ${epoch}, not ${expected}; re-read it (a writer holding an older epoch is refused)`);
            const row = { key, epoch: expected + 1, kind: next.kind, ref: next.ref, record: next.record ?? null, sig: next.sig ?? null, at: now.toISOString() };
            store.db.prepare(`INSERT INTO lead_seats (${SEAT_COLUMNS}) VALUES (?,?,?,?,?,?,?)`).run(row.key, row.epoch, row.kind, row.ref, row.record, row.sig, row.at);
            store.audit("lead.seat", { key, epoch: row.epoch, kind: row.kind, ref: row.ref });
            return row;
        }),
    };
}
/** The seat of `project`: by its key, else (a folder that gained a CLEO id since) by the folder it was written under. */
export function seatOf(store, project, key) {
    const seat = localLeadSeat(store);
    const head = seat.read(key);
    if (head || project === key)
        return { seat, key, head };
    const old = seat.read(project);
    return old ? { seat, key: project, head: old } : { seat, key, head: null };
}
// ---- automatic appointments ----------------------------------------------------------------------------------------
const LeadAppointmentSchema = z.object({
    v: z.literal(2), type: z.literal("lead-appointment"), id: ULID, project: z.string().min(1).max(1024), key: z.string().min(1).max(1024),
    agent: AGENT, host: z.string().min(1).max(40), epoch: z.number().int().min(1), prev: z.number().int().min(0),
    mode: z.object({ id: ULID, gen: z.number().int().min(1), mode: z.enum(["balanced", "yolo"]), scope: z.string().min(1).max(1024) }).strict(),
    control: z.enum(["lead.fill-vacancy", "lead.replace-stale"]),
    iat: z.string().datetime(), exp: z.string().datetime(), attester_fp: z.string().min(4).max(64),
}).strict();
/** Verify an appointment head: shape, the home host's attestation, its seat position, and the owner-signed mode that allowed it. */
function verifiedAppointment(node, e) {
    if (!e.record || !e.sig)
        return null;
    try {
        const p = LeadAppointmentSchema.safeParse(JSON.parse(e.record));
        if (!p.success)
            return null;
        const a = p.data;
        if (a.id !== e.ref || a.key !== e.key || a.epoch !== e.epoch || a.prev !== e.epoch - 1)
            return null;
        const pub = node.hostKeys(a.host).find((k) => fingerprint(k) === a.attester_fp);
        if (!pub || !verifyData(pub, canonical(a), e.sig))
            return null;
        const m = verifiedModeRow(node, modeRow(node.store, "id=?", a.mode.id));
        if (!m || m.mode !== a.mode.mode || m.gen !== a.mode.gen || m.scope !== a.mode.scope || (m.scope !== GLOBAL_SCOPE && m.scope !== a.key))
            return null;
        return a;
    }
    catch {
        return null;
    }
}
function verifiedSeatRevocation(node, e, target) {
    if (!e.record || !e.sig)
        return null;
    try {
        const p = LeadRevocationSchema.safeParse(JSON.parse(e.record));
        return p.success && p.data.id === e.ref && p.data.target === target && signedBy(node, p.data, e.sig, p.data.owner_fp) ? p.data : null;
    }
    catch {
        return null;
    }
}
/** The head of a written seat, verified now. Never looks past the current head event: an unverifiable head is unverified, not vacant. */
export function seatHead(node, project, e, now) {
    const seat = localLeadSeat(node.store);
    let head = e, revoked = false;
    if (e.kind === "revoke") {
        const prev = e.epoch > 1 ? seat.at(e.key, e.epoch - 1) : null;
        if (!prev)
            return { record: null, validity: "unverified", epoch: e.epoch, kind: e.kind };
        head = prev;
        revoked = !!verifiedSeatRevocation(node, e, prev.ref); // a forged revocation takes nothing away
    }
    if (head.kind === "appointment") {
        const a = verifiedAppointment(node, head);
        if (!a)
            return { record: null, validity: "unverified", epoch: e.epoch, kind: head.kind };
        return { record: a, validity: revoked ? "revoked" : Date.parse(a.exp) <= now.getTime() ? "expired" : "active", epoch: e.epoch, kind: head.kind };
    }
    if (head.kind === "owner") {
        const l = legacyHead(node, project, e.key, now, head.ref);
        if (!l)
            return { record: null, validity: "unverified", epoch: e.epoch, kind: head.kind };
        return { record: l.record, validity: revoked ? "revoked" : l.validity, epoch: e.epoch, kind: head.kind };
    }
    return { record: null, validity: "unverified", epoch: e.epoch, kind: head.kind };
}
/** The current head of `project` from its seat, or the legacy v1 head (epoch 0) when the seat was never written. */
export function currentHead(node, project, key, now) {
    const { head } = seatOf(node.store, project, key);
    if (head)
        return seatHead(node, project, head, now);
    const l = legacyHead(node, project, key, now);
    return l ? { record: l.record, validity: l.validity, epoch: 0, kind: "legacy" } : null;
}
/** Live = an unreleased identity lease whose heartbeat is inside its idle TTL (database evidence only; T593 adds native-session proof). */
export function leaseLive(store, agent, now = Date.now()) {
    const lease = store.db.prepare("SELECT heartbeat_at, idle_ttl, released_at FROM identity_leases WHERE name=?").get(agent);
    return !!lease && lease.released_at === null && now - lease.heartbeat_at < lease.idle_ttl;
}
/** The queryable lead state of one project. Metadata only: no keys, lease tokens, signatures or mail. */
export function leadState(node, project, now = new Date()) {
    const key = resolveProject(project).key;
    const h = currentHead(node, project, key, now), mode = effectiveMode(node, key);
    const base = { project, key, epoch: h?.epoch ?? 0, mode };
    if (!h)
        return { ...base, state: "none", reason: "no lead was ever designated", evidence: null, head: null };
    const unverified = { ...base, state: "stale", reason: `the head at epoch ${h.epoch} failed verification; it still holds the seat until the owner replaces it`, evidence: "unverified" };
    if (!h.record)
        return { ...unverified, head: null };
    const r = h.record;
    const head = { kind: h.kind, id: r.id, agent: r.agent, host: r.host, exp: r.exp, authority: r.v === 2 ? "mode" : "owner" };
    if (h.validity === "unverified")
        return { ...unverified, head };
    if (h.validity !== "active")
        return { ...base, state: h.validity, reason: h.validity === "expired" ? `expired ${r.exp}` : "revoked by the owner", evidence: null, head };
    if (r.host !== node.host)
        return { ...base, state: "stale", reason: `the lead is on ${r.host}; its lease is not visible from ${node.host}`, evidence: "unknown", head };
    return leaseLive(node.store, r.agent, now.getTime())
        ? { ...base, state: "live", reason: null, evidence: null, head }
        : { ...base, state: "stale", reason: `${r.agent} holds no live identity lease (released or heartbeat past its idle TTL)`, evidence: "lease-lost", head };
}
/** The short form mbx_whoami shows: state, epoch and the effective mode, no records. */
export function leadStateBrief(node, project) {
    if (!project)
        return null;
    const s = leadState(node, project);
    return { state: s.state, evidence: s.evidence, epoch: s.epoch, mode: s.mode.mode, mode_source: s.mode.source, mode_signed: s.mode.authorized };
}
/**
 * Appoint `agent` as lead of `project` automatically, under the owner-signed mode: the primitive S4 succession calls.
 * One home transaction: the project's home must be this host, the candidate must hold a live lease here, the seat must be at
 * `expectedEpoch` and vacant (none/expired/revoked: lead.fill-vacancy) or stale on lease-lost evidence (lead.replace-stale; a
 * head that is only unseen from here or failed verification is refused and left to the owner), and the effective mode must
 * authorize that control (balanced or yolo, verified now). The appointment is attested with this host's key and names the mode
 * record that allowed it; it never carries or imitates an owner signature. Strict, unsigned or invalid modes refuse.
 */
export function appointLead(node, o) {
    const now = o.now ?? new Date(), ttl = o.ttlMs ?? LEAD_DEFAULT_TTL_MS;
    if (!(ttl > 0) || ttl > LEAD_MAX_TTL_MS)
        fail("LEAD_TTL", "lead TTL must be between 1 s and 180 days");
    if (!AGENT.safeParse(o.agent).success || !node.knownLocalName(o.agent))
        fail("LEAD_CANDIDATE", `"${o.agent}" is not an agent on ${node.host}`);
    const key = resolveProject(o.project).key;
    return node.store.tx(() => {
        const home = projectMailboxByKey(node.store, key)?.home_host;
        if (home && home !== node.host)
            fail("LEAD_NOT_HOME", `project ${o.project} is homed on ${home}; only its home appoints its lead`);
        if (!leaseLive(node.store, o.agent, now.getTime()))
            fail("LEAD_CANDIDATE", `${o.agent} holds no live identity lease on ${node.host}`);
        const state = leadState(node, o.project, now);
        if (state.epoch !== o.expectedEpoch)
            fail("LEAD_EPOCH_STALE", `the lead seat of ${key} is at epoch ${state.epoch}, not ${o.expectedEpoch}`);
        if (state.state === "live")
            fail("LEAD_SEAT_HELD", `${state.head.agent}@${state.head.host} holds the lead seat live at epoch ${state.epoch}`);
        // D049/D050: succession replaces a stale lead, never one that is merely unseen from here or a verification fault.
        if (state.evidence === "unknown")
            fail("LEAD_SEAT_UNKNOWN", `the lead's liveness is unknown here (${state.reason}); only the owner (lead set) can replace it`);
        if (state.evidence === "unverified")
            fail("LEAD_SEAT_FAULT", `${state.reason}; only the owner (lead set) can replace it`);
        const control = state.state === "stale" ? "lead.replace-stale" : "lead.fill-vacancy";
        const decision = modeDecision(state.mode, control);
        if (decision.approval !== "mode")
            fail("LEAD_MODE_DENIED", `${control} needs the owner's approval: ${decision.reason}`);
        const m = state.mode;
        const a = LeadAppointmentSchema.parse({ v: 2, type: "lead-appointment", id: ulid(now.getTime()), project: o.project, key, agent: o.agent, host: node.host,
            epoch: o.expectedEpoch + 1, prev: o.expectedEpoch, mode: { id: m.id, gen: m.gen, mode: m.mode, scope: m.scope }, control,
            iat: now.toISOString(), exp: new Date(now.getTime() + ttl).toISOString(), attester_fp: fingerprint(node.key.publicKey) });
        const { seat, key: seatKey } = seatOf(node.store, o.project, key);
        if (seatKey !== key)
            fail("LEAD_SEAT_MOVED", `the lead seat of ${o.project} is still keyed by its folder; the owner must set a lead for its CLEO project first`);
        const entry = seat.compareAndSwap(key, o.expectedEpoch, { kind: "appointment", ref: a.id, record: JSON.stringify(a), sig: signData(node.key.privateKey, canonical(a)) }, now);
        if (!home)
            allocateProjectMailbox(node, o.project, now);
        node.store.audit("lead.appointed", { id: a.id, project: o.project, key, agent: `${a.agent}@${a.host}`, epoch: a.epoch, control, mode: a.mode, notify: decision.notify, exp: a.exp });
        return { appointment: a, entry, decision };
    });
}
