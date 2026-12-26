// T775 (axiom-dev-duet lessons 1 and 8): what this host knows of each paired host's agent roster, and when it learned it.
// refreshDirectory pulls a peer's /v1/agents over the LAN only. A peer reached only through the relay (grok-box, whose
// pinned .local address does not answer from macbook) never sends a roster, so its rows in `agents` come from received
// mail alone. A send to such a peer cannot be checked against anything, and the sender should know that.
import type { MbxNode } from "./node.ts";
import type { RecipientReceipt } from "./receipts.ts";

export interface PeerDirectory { at: string; signed: boolean; names: string[]; taskScopeKey?: string }

const key = (host: string) => `peer-directory:${host}`;
/** A roster older than this is reported with its age and no longer treated as proof that a name is missing. */
export const ROSTER_FRESH_MS = 3_600_000;

export function noteDirectory(node: MbxNode, host: string, names: string[], signed: boolean, now = Date.now(), taskScopeKey?: string): void {
  node.store.set(key(host), JSON.stringify({ at: new Date(now).toISOString(), signed, names: [...new Set(names)].sort(), taskScopeKey } satisfies PeerDirectory));
}

export function peerDirectory(node: MbxNode, host: string): PeerDirectory | null {
  try {
    const d = JSON.parse(node.store.get(key(host)) ?? "null") as PeerDirectory | null;
    return d && typeof d.at === "string" && Number.isFinite(Date.parse(d.at)) && Array.isArray(d.names) ? d : null;
  } catch { return null; }
}

const age = (ms: number) => ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))} s` : ms < 3_600_000 ? `${Math.round(ms / 60_000)} min` : ms < 172_800_000 ? `${Math.round(ms / 3_600_000)} h` : `${Math.round(ms / 86_400_000)} d`;

/** Where a remote row came from, for agent listings. */
export function rosterSource(node: MbxNode, host: string, now = Date.now()): string {
  const d = peerDirectory(node, host);
  if (!d) return `${host}'s roster has never reached this host; this row comes from mail it sent`;
  return `from ${host}'s ${d.signed ? "signed " : ""}roster, ${age(now - Date.parse(d.at))} old`;
}

/** Sender warnings for new mail to paired hosts whose roster cannot confirm the recipient. The send itself goes ahead. */
export function rosterWarnings(node: MbxNode, rs: RecipientReceipt[], now = Date.now()): string[] {
  const out: string[] = [];
  for (const r of rs) {
    if (r.state !== "remote") continue;
    const at = r.address.lastIndexOf("@"), name = r.address.slice(0, at), host = r.address.slice(at + 1);
    if (!name || name === "*" || !host || host === node.host || !node.approvedPeer(host)) continue;
    const d = peerDirectory(node, host);
    if (!d) {
      out.push(`${r.address}: ${host}'s agent roster has never reached this host (its address ${node.approvedPeer(host)!.addr} has not answered /v1/agents, and the relay does not carry rosters yet), so AgentMBX cannot confirm this mailbox exists there. The message is queued anyway; a receipt or a reply confirms it.`);
      continue;
    }
    const old = now - Date.parse(d.at);
    if (!d.names.includes(name)) out.push(`${r.address}: not in ${host}'s roster as of ${age(old)} ago${old > ROSTER_FRESH_MS ? " (stale)" : ""}; it may not exist there, or it registered since. The message is queued anyway; check the name with mbx_agents.`);
  }
  return out;
}
