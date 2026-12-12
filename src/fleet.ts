// T791 (T388 Phase 3, owner decision D047 "C-hub, A-cache"): the owner's fleet as the cloud sends it down in a contract-4
// SyncAck. The cloud is the source of truth; this host keeps a cache for display and routing hints. Nothing here is
// authority: wakes, policies and sends never read it.
import type { Kv } from "./sync-client.ts";

export const FLEET_SINCE = 4;
export const FLEET_KEY = "fleet.cache";
/** The label a fleet row carries wherever it is shown, so a reader never mistakes it for a row this host verified. */
export const FLEET_SOURCE = "owner cloud fleet view";

export type FleetHealth = "green" | "amber" | "red";
export interface FleetAgent { name: string; role: string | null; cli: string | null; state: string; project_keys: string[] }
export interface FleetHost {
  host_id: string; host_name: string; seq: number; state: "online" | "stale" | "offline"; health: FleetHealth;
  last_sync_at: string | null; relay_last_pull_at: string | null; agents: FleetAgent[];
}
export interface FleetCache { digest: string; as_of: string; received_at: string; hosts: FleetHost[] }

const NAME_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const HOST_ID_RE = /^hst_[0-9A-HJKMNP-TV-Z]{26}$/;
const DIGEST_RE = /^[0-9a-f]{64}$/;
const str = (v: unknown, max: number): string | null => typeof v === "string" && v.length > 0 && v.length <= max ? v : null;
const iso = (v: unknown): string | null => typeof v === "string" && !Number.isNaN(Date.parse(v)) ? new Date(v).toISOString() : null;

function agentOf(v: unknown): FleetAgent | null {
  if (!v || typeof v !== "object") return null;
  const a = v as Record<string, unknown>;
  const name = str(a.name, 64);
  if (!name || !NAME_RE.test(name)) return null;
  const keys = Array.isArray(a.project_keys) ? a.project_keys.filter((k): k is string => typeof k === "string" && k.length <= 300).slice(0, 20) : [];
  return { name, role: str(a.role, 64), cli: str(a.cli, 64), state: str(a.state, 32) ?? "unknown", project_keys: keys };
}

function hostOf(v: unknown): FleetHost | null {
  if (!v || typeof v !== "object") return null;
  const h = v as Record<string, unknown>;
  const host_id = str(h.host_id, 64), host_name = str(h.host_name, 128);
  if (!host_id || !HOST_ID_RE.test(host_id) || !host_name) return null;
  if (typeof h.seq !== "number" || !Number.isSafeInteger(h.seq) || h.seq < 0) return null;
  const state = h.state === "online" || h.state === "stale" || h.state === "offline" ? h.state : null;
  const health = h.health === "green" || h.health === "amber" || h.health === "red" ? h.health : null;
  if (!state || !health) return null;
  const agents = (Array.isArray(h.agents) ? h.agents : []).slice(0, 200).map(agentOf).filter((a): a is FleetAgent => a !== null);
  return { host_id, host_name, seq: h.seq, state, health, last_sync_at: iso(h.last_sync_at), relay_last_pull_at: iso(h.relay_last_pull_at), agents };
}

/** A SyncAck's `fleet`, validated; null when absent or malformed (a malformed fleet never touches the cache). */
export function parseFleet(v: unknown): { digest: string; as_of: string; hosts: FleetHost[] } | null {
  if (!v || typeof v !== "object") return null;
  const f = v as Record<string, unknown>;
  const digest = typeof f.digest === "string" && DIGEST_RE.test(f.digest) ? f.digest : null;
  const as_of = iso(f.as_of);
  if (!digest || !as_of || !Array.isArray(f.hosts) || f.hosts.length > 64) return null;
  const hosts = f.hosts.map(hostOf);
  if (hosts.some((h) => h === null)) return null;
  return { digest, as_of, hosts: hosts as FleetHost[] };
}

export function readFleet(get: Kv["get"]): FleetCache | null {
  const raw = get(FLEET_KEY);
  if (!raw) return null;
  try {
    const c = JSON.parse(raw) as FleetCache;
    const parsed = parseFleet(c);
    const received = iso(c.received_at);
    return parsed && received ? { ...parsed, received_at: received } : null;
  } catch { return null; }
}

/**
 * Store a fleet from the cloud. Membership follows the cloud (a host it no longer lists is dropped), but a host row with a
 * lower seq than the one cached never replaces it, so an ack that raced a newer one cannot roll a host back.
 */
export function applyFleet(kv: Kv, fleet: { digest: string; as_of: string; hosts: FleetHost[] }, nowMs: number): FleetCache {
  const have = new Map((readFleet(kv.get.bind(kv))?.hosts ?? []).map((h) => [h.host_id, h]));
  const hosts = fleet.hosts.map((h) => { const old = have.get(h.host_id); return old && old.seq > h.seq ? old : h; });
  const cache: FleetCache = { digest: fleet.digest, as_of: fleet.as_of, received_at: new Date(nowMs).toISOString(), hosts };
  kv.set(FLEET_KEY, JSON.stringify(cache));
  return cache;
}

export interface FleetReadAgent extends FleetAgent { address: string }
export interface FleetReadHost extends Omit<FleetHost, "agents" | "host_name"> { host: string; agents: FleetReadAgent[] }
export interface FleetRead {
  source: typeof FLEET_SOURCE;
  /** When the cloud built this view, and how old the cached copy is. A cache older than a few minutes means this host stopped syncing. */
  as_of: string; age_seconds: number; digest: string;
  hosts: FleetReadHost[];
}

/** The fleet read CLEO Code and `mbx_agents` use: every host and agent the owner's cloud knows, labelled with its source and age. */
export function fleetRead(get: Kv["get"], nowMs = Date.now()): FleetRead | null {
  const c = readFleet(get);
  if (!c) return null;
  return {
    source: FLEET_SOURCE, as_of: c.as_of, age_seconds: Math.max(0, Math.floor((nowMs - Date.parse(c.as_of)) / 1000)), digest: c.digest,
    hosts: c.hosts.map(({ host_name, agents, ...rest }) => ({ ...rest, host: host_name, agents: agents.map((a) => ({ ...a, address: `${a.name}@${host_name}` })) })),
  };
}
