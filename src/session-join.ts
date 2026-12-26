// T1065: MBXRPC1 session.join. CLEO's session start confirms which mailbox a harness session holds and records its own
// session id with that binding. It never claims, creates or moves a mailbox or a lease: it reads the binding the T1045
// resolver reads, and answers null when the session holds nothing.
// The caller must be proven to be that harness session with identity.claim's proof: the session's control endpoint (published
// by its MCP server) names the provider process, and the caller's process ancestry must reach that provider at its recorded
// birth (inspectIdentityControlCaller). After `claude --resume` changed the id, before the server followed, the endpoint
// still sits under the old id: the one live, birth-verified session hint naming the new id picks that provider's endpoint.
import { fingerprint } from "./crypto.ts";
import { currentCaller, inspectLeaseProcess, retryUnknown } from "./identity-leases.ts";
import { findIdentityControl, inspectIdentityControlCaller, listIdentityControls, type IdentityControlDescriptor } from "./identity-control.ts";
import { seatOf } from "./lead-seat.ts";
import type { MbxNode } from "./node.ts";
import { recordedStartMatches } from "./proc.ts";
import { resolveProject } from "./project-key.ts";
import { projectOf, sessionHint } from "./registry.ts";
import { cleoSessionKey, resolveStatusIdentity, statusHintPids } from "./status-identity.ts";

export interface SessionJoin { mailbox: string | null; seat_epoch: number | null; harness_session_id: string; cleo_session_id: string }

/** Recorded joins older than this are swept by the next join; a live CLEO session joins at every start. */
const CLEO_SESSION_TTL_MS = 30 * 24 * 3_600_000;

const usage = (msg: string): never => { throw Object.assign(new Error(msg), { code: "USAGE_ERROR" }); };
const unproven = (msg: string): never => {
  throw Object.assign(new Error(msg), { code: "E_SESSION_MISMATCH", outcome: "none", fix: "run session.join from a process inside that harness session (its tool shell), after the session's mbx server started" });
};

/** The control endpoint that answers for this harness session: its own, else (Claude, resumed under a new id) the one
 *  hinted provider's. Null when none does. */
function controlFor(node: MbxNode, cli: string, sid: string): IdentityControlDescriptor | null {
  try { return findIdentityControl(node.store, cli, sid); } catch { /* none under this id */ }
  const hinted = statusHintPids(node, cli, sid).flatMap((pid) => {
    const start = inspectLeaseProcess(pid).start;
    return start && sessionHint(node.store, cli, pid, start) === sid ? [{ pid, start }] : [];
  });
  if (hinted.length !== 1) return null;
  const { pid, start } = hinted[0]!;
  return listIdentityControls(node.store).find((d) => d.cli === cli && d.parent_pid === pid && recordedStartMatches(d.parent_start, start)) ?? null;
}

export function sessionJoin(node: MbxNode, cli: string, harnessSessionId: string, cleoSessionId: string): SessionJoin {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(cli)) usage("session.join needs cli, a provider name such as claude");
  if (!harnessSessionId || harnessSessionId.length > 256) usage("session.join needs harness_session_id, the provider's session id");
  if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(cleoSessionId)) usage("session.join needs cleo_session_id: 1 to 128 letters, digits or _ . : -");
  // Proof first, outside any transaction: the caller descends from the provider process of that session (identity.claim's rule).
  const target = controlFor(node, cli, harnessSessionId) ?? unproven(`no running mbx server answers for ${cli} session ${harnessSessionId}; nothing was recorded`);
  const caller = currentCaller().pid;
  const { requester, proof } = retryUnknown(node.store, () => {
    const requester = inspectLeaseProcess(caller);
    return { requester, proof: requester.alive === true && requester.start ? inspectIdentityControlCaller(target, caller, requester.start) : null };
  }, ({ requester, proof }) => proof ? proof.state === "unknown" : requester.alive !== false);
  if (!requester.start || !proof?.valid) unproven(`the caller is not proven to be ${cli} session ${harnessSessionId}; nothing was recorded`);

  // The T1045 resolver, then its ownership rule for the direct binding too: a name counts only while the live lease is this
  // binding's own (its session, or its key). A leftover row of a mailbox another session now holds is null.
  const r = resolveStatusIdentity(node, cli, { sessionId: harnessSessionId });
  const bindingSid = r.via?.session_id ?? harnessSessionId;
  const row = r.state === "bound" && r.name ? node.store.db.prepare("SELECT cwd,session_key FROM sessions WHERE cli=? AND session_id=? AND agent=?")
    .get(cli, bindingSid, r.name) as { cwd: string | null; session_key: string | null } | undefined : undefined;
  const lease = row ? node.store.db.prepare("SELECT cli,session_id,key_fp FROM identity_leases WHERE name=? AND released_at IS NULL").get(r.name) as
    { cli: string; session_id: string; key_fp: string } | undefined : undefined;
  const own = !!lease && ((lease.cli === cli && lease.session_id === bindingSid) || (!!row?.session_key && fingerprint(row.session_key) === lease.key_fp));
  const mailbox = own ? r.name : null;
  const project = mailbox && row?.cwd ? projectOf(row.cwd) : undefined;
  const seat_epoch = project ? seatOf(node.store, project, resolveProject(project).key).head?.epoch ?? 0 : null;

  // Record the CLEO session id beside the binding (kv, keyed by the harness id CLEO joined with). Idempotent.
  const key = cleoSessionKey(cli, harnessSessionId), now = Date.now();
  node.store.tx(() => {
    node.store.db.prepare("DELETE FROM kv WHERE k GLOB 'cleo-session:*' AND CASE WHEN json_valid(v) THEN coalesce(json_extract(v,'$.at') < ?, 1) ELSE 1 END").run(now - CLEO_SESSION_TTL_MS);
    node.store.set(key, JSON.stringify({ cli, harness_session_id: harnessSessionId, cleo_session_id: cleoSessionId, at: now }));
  });
  return { mailbox, seat_epoch, harness_session_id: harnessSessionId, cleo_session_id: cleoSessionId };
}
