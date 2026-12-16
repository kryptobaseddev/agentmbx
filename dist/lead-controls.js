// T597 (T588 S7): the fixed lead controls, run in every mode through the T592 catalog and the T595 authorization path.
// One catalog (lead-seat.ts LEAD_CONTROL_CATALOG) in strict, balanced and yolo alike: the mode decides only who approves a change
// (strict: an owner signature over the exact plan; balanced and yolo: the project's current lead, under its own held lease) and
// how the owner hears of it (request, digest, audit). It never adds a control: protected and unknown names are refused in every mode.
// The settable controls of a project office:
//   inbox.acceptance             a member inbox open or closed to new mail: the T595 close/reopen cutover, nothing new
//   inbox.response-availability  available | unavailable: sender guidance only, never a change to read or ACK truth
//   inbox.auto-response          on | off: one deterministic metadata-only template reply (below), no LLM, no body or subject echo
//   inbox.forward-target         the mailbox the T596 reassign rung forwards a stale lead's project work to (default: the office)
//   inbox.pileup-alerts          on | off: the T596 backlog notice to a live lead; owner recovery notices stay on in every mode
// Every change is a plan (before/after, seat epoch and head, mode generation, controls generation) that is re-checked inside the
// transaction that applies it, and is audited as lead.control with the actual actor (persona@host and its lease generation).
import { createHash } from "node:crypto";
import { ulid } from "./crypto.js";
import { readEpisode, sendOnce } from "./lead-escalation.js";
import { effectiveMode, leadAvailabilityNote, LEAD_CONTROL_CATALOG, LEAD_PROTECTED, modeDecision, QUEUED_NOT_READ } from "./lead-seat.js";
import { authorize, CUTOVER_APPROVAL_MS, destOf, guardsNow, officeOf, closedKey } from "./project-inbox.js";
import { projectKeysOf, projectLabel } from "./project-mailbox.js";
import { isSlotName } from "./project-slot.js";
import { isRetired } from "./identity-cleanup.js";
const fail = (code, message) => { throw Object.assign(new Error(message), { code }); };
/** The controls a lead (or the owner) sets through `lead control`. A subset of the one catalog, identical in every mode. */
export const SETTABLE_CONTROLS = ["inbox.acceptance", "inbox.response-availability", "inbox.auto-response", "inbox.forward-target", "inbox.pileup-alerts"];
const VALUES = {
    "inbox.acceptance": ["open", "closed"], "inbox.response-availability": ["available", "unavailable"],
    "inbox.auto-response": ["on", "off"], "inbox.pileup-alerts": ["on", "off"],
};
/** At most this many auto-responses per project per availability episode (each sender at most once). */
export const AUTO_RESPONSE_CAP = 20;
const DEFAULTS = { response_availability: "available", auto_response: "off", forward_target: null, pileup_alerts: "on", gen: 0, availability_since: null, auto_response_since: null, plan: null };
const controlsKey = (key) => `lead-controls:${key}`;
/** The project's control settings (defaults when never set). Read-only. */
export function readControls(node, key) {
    const raw = node.store.get(controlsKey(key));
    if (!raw)
        return { ...DEFAULTS };
    try {
        return { ...DEFAULTS, ...JSON.parse(raw) };
    }
    catch {
        return { ...DEFAULTS };
    }
}
/** The one catalog as `project` runs it now: every control, its current value, and who approves it under the effective mode. */
export function controlCatalog(node, project, mode = effectiveMode(node, officeOf(node, project).key)) {
    const c = readControls(node, officeOf(node, project).key);
    const value = (k) => k === "inbox.response-availability" ? c.response_availability : k === "inbox.auto-response" ? c.auto_response
        : k === "inbox.forward-target" ? c.forward_target ?? "office" : k === "inbox.pileup-alerts" ? c.pileup_alerts : null;
    return { mode: mode.mode, signed: mode.authorized, protected: [...LEAD_PROTECTED],
        controls: LEAD_CONTROL_CATALOG.map((k) => { const d = modeDecision(mode, k); return { control: k, settable: SETTABLE_CONTROLS.includes(k), value: value(k), approval: d.approval, notify: d.notify }; }) };
}
/** Why `control` cannot be set through this path. Protected and unknown names are refused in every mode (yolo included). */
function refuseControl(control) {
    if (LEAD_PROTECTED.includes(control))
        fail("LEAD_CONTROL_PROTECTED", `${control} is protected in every mode: it stays behind its own owner signature, never a lead control`);
    if (!SETTABLE_CONTROLS.includes(control))
        fail("LEAD_CONTROL_UNKNOWN", `${control} is not a lead control; the catalog is ${SETTABLE_CONTROLS.join(", ")}`);
}
const field = (control) => control === "inbox.response-availability" ? "response_availability" : control === "inbox.auto-response" ? "auto_response" : control === "inbox.forward-target" ? "forward_target" : "pileup_alerts";
/** Normalize and check a forward target: this project's office or a mailbox that belongs to this project only. */
function forwardTarget(node, box, key, raw) {
    if (raw === "none" || raw === "office")
        return null;
    const dest = destOf(node, box, raw);
    if (isSlotName(dest))
        return dest === box.slot ? null : fail("LEAD_CONTROL_VALUE", `${raw} is another project's mailbox; mail never crosses projects`);
    if (!node.knownLocalName(dest))
        fail("LEAD_CONTROL_VALUE", `${raw} is not a mailbox on ${node.host}`);
    const keys = projectKeysOf(node.store, dest);
    if (!(keys.length === 1 && keys[0] === key))
        fail("LEAD_CONTROL_VALUE", `${raw} is not a member of this project only; mail never crosses projects`);
    if (isRetired(node, dest))
        fail("LEAD_CONTROL_VALUE", `${raw} is retired`);
    if (node.store.get(closedKey(dest)) !== undefined)
        fail("LEAD_CONTROL_VALUE", `${raw} is closed to new mail`);
    return dest;
}
/**
 * Preview one control change (read-only): the plan an owner signs under strict, or the current lead applies under balanced/yolo,
 * with the mode decision. inbox.acceptance is not planned here: it is the T595 close/reopen cutover (planCutover).
 */
export function planControl(node, o) {
    refuseControl(o.control);
    if (o.control === "inbox.acceptance")
        fail("LEAD_CONTROL_ACCEPTANCE", "inbox.acceptance is a cutover: lead inbox close|reopen <mailbox> (lead control inbox.acceptance closed|open --mailbox <name>)");
    const control = o.control;
    const now = o.now ?? new Date();
    const { key, box } = officeOf(node, o.project);
    const allowed = control === "inbox.forward-target" ? null : VALUES[control];
    if (allowed && !allowed.includes(o.value))
        fail("LEAD_CONTROL_VALUE", `${control} takes ${allowed.join(" or ")}`);
    const after = control === "inbox.forward-target" ? forwardTarget(node, box, key, o.value) : o.value;
    const c = readControls(node, key);
    const g = guardsNow(node, o.project, key, "", now, { inspect: o.inspect });
    const plan = { v: 1, type: "lead-control", id: ulid(now.getTime()), project: o.project, key, control, before: c[field(control)], after,
        guards: { epoch: g.epoch, head: g.head, mode_id: g.mode_id, mode_gen: g.mode_gen, controls_gen: c.gen },
        iat: now.toISOString(), exp: new Date(now.getTime() + CUTOVER_APPROVAL_MS).toISOString() };
    return { plan, decision: modeDecision(effectiveMode(node, key), control) };
}
/** One line a person can approve. */
export const controlSummary = (p) => `Project ${p.project}: set ${p.control} from ${p.before ?? (p.control === "inbox.forward-target" ? "office" : "default")} to ${p.after ?? "office"}. Lead seat epoch ${p.guards.epoch}, mode generation ${p.guards.mode_gen}. Plan ${p.id}, expires ${p.exp}.`;
/**
 * Apply a control plan. Authority is the T595 path: the project's current lead inside its own held lease under a balanced/yolo
 * mode, or an owner signature over this exact plan (strict, unsigned mode, or by choice). Seat, mode and controls generation are
 * re-checked in the write transaction; anything that moved refuses it. Re-applying the plan that wrote the current generation
 * returns its outcome. Audited as lead.control with the actual actor; balanced changes reach the owner in the T596 digest.
 */
export function applyControl(node, plan, auth, o = {}) {
    refuseControl(plan.control);
    const now = o.now ?? new Date();
    return node.store.tx(() => {
        const authority = authorize(node, plan, auth, now);
        const by = authority.caller ? `${authority.caller}@${node.host}` : authority.kind === "owner" ? "owner" : null;
        const c = readControls(node, plan.key);
        if (c.plan === plan.id)
            return { id: plan.id, control: plan.control, before: plan.before, after: plan.after, outcome: "already applied", notify: authority.notify, by };
        const g = guardsNow(node, plan.project, plan.key, "", now, { inspect: o.inspect });
        if (g.epoch !== plan.guards.epoch || g.head !== plan.guards.head)
            fail("LEAD_CONTROL_STALE", `the lead seat moved (epoch ${plan.guards.epoch} -> ${g.epoch}); preview again`);
        if (g.mode_gen !== plan.guards.mode_gen || g.mode_id !== plan.guards.mode_id)
            fail("LEAD_CONTROL_STALE", `the lead mode changed (generation ${plan.guards.mode_gen} -> ${g.mode_gen}); preview again`);
        if (c.gen !== plan.guards.controls_gen)
            fail("LEAD_CONTROL_STALE", `the project's controls changed since the preview (generation ${plan.guards.controls_gen} -> ${c.gen}); preview again`);
        const at = now.toISOString(), f = field(plan.control);
        const next = { ...c, [f]: plan.after, gen: c.gen + 1, plan: plan.id,
            ...(f === "response_availability" && plan.after !== plan.before ? { availability_since: at } : {}),
            ...(f === "auto_response" && plan.after === "on" && plan.before !== "on" ? { auto_response_since: at } : {}) };
        node.store.set(controlsKey(plan.key), JSON.stringify(next));
        const m = effectiveMode(node, plan.key);
        node.store.audit("lead.control", { id: plan.id, project: plan.project, key: plan.key, control: plan.control, before: plan.before, after: plan.after,
            authority: authority.kind, by, lease: authority.caller_lease, epoch: g.epoch, head: g.head, mode: { id: m.id, gen: m.gen, mode: m.mode }, gen: next.gen,
            outcome: "applied", notify: authority.notify });
        return { id: plan.id, control: plan.control, before: plan.before, after: plan.after, outcome: "applied", notify: authority.notify, by };
    });
}
/** What a sender is told about a project office whose responses are paused (sender guidance; read and ACK stay truthful). */
export function responsesNote(node, key) {
    const c = readControls(node, key);
    return c.response_availability === "unavailable"
        ? `the project's responses are paused${c.availability_since ? ` since ${c.availability_since}` : ""}: expect a delayed answer (your message is still delivered, and its read and ACK receipts stay truthful)` : null;
}
/** Mail that never gets an auto-response: system notices (mbx), the owner, a project office, and status/alert kinds
 *  (every notice, bounce and auto-response is one of these), so two offices can never answer each other. */
function noAutoResponse(m) {
    const name = m.from_addr.split("@")[0] ?? "";
    return name === "mbx" || name === "owner" || isSlotName(name) || m.kind === "status" || m.kind === "alert";
}
/**
 * T597: the deterministic auto-response of one project office (the T596 pass runs it for every office homed here). When
 * inbox.auto-response is on and the project is not answering (responses paused, or no live lead), each sender of new office
 * mail gets ONE template status per availability episode: the system actor (mbx@host), the project, why, the message id, and
 * that it is queued, not read. No LLM, no body or subject echo, no wake (status), never to a notice, bounce or another
 * auto-response, at most AUTO_RESPONSE_CAP per episode. Exactly once per (episode, sender) by marker and idempotency key.
 */
export function runAutoResponse(node, box, s, now) {
    const c = readControls(node, box.key);
    if (c.auto_response !== "on")
        return [];
    const paused = c.response_availability === "unavailable";
    if (!paused && s.state === "live")
        return [];
    // The availability episode: a paused setting is its own episode (one per change); otherwise the T596 lead episode, or the head.
    const episode = paused ? `paused-${c.gen}` : readEpisode(node, box.key)?.id ?? `seat-${s.epoch}-${s.state}`;
    const since = [c.auto_response_since, paused ? c.availability_since : null].filter(Boolean).sort().at(-1) ?? now.toISOString();
    const rows = node.store.db.prepare(`SELECT m.id id, m.from_addr from_addr, m.kind kind, m.thread thread FROM deliveries d JOIN messages m ON m.id=d.msg_id
    WHERE d.agent=? AND d.state IN ('queued','delivered','notified') AND m.received_at>=? ORDER BY m.id LIMIT 200`).all(box.slot, since);
    const tag = createHash("sha256").update(`${box.key}\n${episode}`).digest("hex").slice(0, 24);
    const countKey = `lead-autoresp-count:${tag}`;
    let count = Number(node.store.get(countKey) ?? 0) || 0;
    const label = projectLabel(box), out = [];
    const why = paused ? (responsesNote(node, box.key) ?? "the project's responses are paused") : (leadAvailabilityNote(node, box.folder ?? box.key, now) ?? "the project's lead is not answering");
    for (const m of rows) {
        if (noAutoResponse(m) || count >= AUTO_RESPONSE_CAP)
            continue;
        const marker = `lead-autoresp:${tag}:${m.from_addr}`;
        if (node.store.get(marker) !== undefined)
            continue; // this sender was already answered in this episode
        node.store.tx(() => { node.store.set(marker, m.id); node.store.set(countKey, String(++count)); });
        const body = `Automatic notice from AgentMBX on ${node.host} (a fixed system template, not a reply from any agent; nobody read your message to write it). `
            + `Project ${label}: ${why}. Your message ${m.id} is queued in the project office; ${QUEUED_NOT_READ}. `
            + "You get this notice once while this lasts; a reply to it gets no further automatic notice. Metadata only; no message content.";
        let r;
        try {
            r = sendOnce(node, `autoresp:${tag}:${createHash("sha256").update(m.from_addr).digest("hex").slice(0, 32)}`, { to: [m.from_addr], kind: "status", subject: `Auto-response: project ${label} office`, body, reply_to: m.id, thread: m.thread });
        }
        catch (e) {
            r = `not sent: ${e.message}`;
        }
        node.store.audit("lead.auto_response", { key: box.key, project: box.folder ?? box.key, msg: m.id, to: m.from_addr, episode, actor: `mbx@${node.host}`, template: paused ? "paused" : "no-live-lead", outcome: r, notify: "audit" });
        out.push(m.from_addr);
    }
    return out;
}
