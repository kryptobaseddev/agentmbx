// G14: the daemon's relay-v2 hops carry this host's Nexus grant (x-mbx-grant) when the host is enrolled with Nexus for
// that relay. Opt-in per relay in config.json:
//   "relay_grant": { "relay": "<relay base url, e.g. https://relay-staging.cleocode.dev/p/cleo>",
//                    "nexus_api": "<Nexus API origin, e.g. https://api.staging.cleocode.dev>", "enrolment_id": "<uuid>" }
// The grant is fetched with this host's existing key (nexus-host-request/v1 signature, no new secret) and kept in memory
// only; kv `relay-grant:<relay>` records its exp/refresh_after and the last failure for doctor, never the grant value.
// Fail closed: with relay_grant set for a relay, no hop goes to that relay without an in-date grant that certifies this
// host's key; the relay pass is skipped, mail stays queued, and doctor says why. Relays without relay_grant are untouched.
import { fingerprint, signData } from "./crypto.ts";
import type { MbxNode } from "./node.ts";
import { createNexusHostGrantSource, grantClaims, isEnrolmentId, nexusApiOrigin, NexusHostGrantError, type NexusGrantFetch, type NexusHostGrantSource } from "./nexus-host-grant.ts";

export interface RelayGrantConfig { relay: string; nexus_api: string; enrolment_id: string }
/** What kv `relay-grant:<relay>` holds: never the grant itself. */
export interface RelayGrantState {
  state: "ok" | "unavailable"; at: string;
  /** ok: the grant in use. */
  exp?: string; refresh_after?: string;
  /** ok: the last refresh failed but the cached grant is still in date. unavailable: why there is no usable grant. */
  detail?: string; status?: number;
}
export type RelayGrantResult = { need: false } | { need: true; grant: string } | { need: true; grant: null; why: string; status?: number };

const trim = (u: string) => u.replace(/\/+$/, "");
export const sameRelay = (a: string, b: string) => trim(a) === trim(b);
const kvKey = (relay: string) => `relay-grant:${trim(relay)}`;
const iso = (s: number) => new Date(s * 1000).toISOString();

/** relay_grant from config.json: null when absent, { error } when present but unusable (so the caller fails closed). */
export function relayGrantConfig(node: MbxNode): RelayGrantConfig | { error: string; relay?: string } | null {
  const raw = (node.config as { relay_grant?: unknown }).relay_grant;
  if (raw === undefined || raw === null) return null;
  if (typeof raw !== "object" || Array.isArray(raw)) return { error: "relay_grant must be an object { relay, nexus_api, enrolment_id }" };
  const r = raw as Record<string, unknown>, relay = typeof r.relay === "string" && r.relay ? r.relay : undefined;
  if (!relay) return { error: "relay_grant.relay is missing" };
  if (!nexusApiOrigin(r.nexus_api)) return { error: "relay_grant.nexus_api must be an https origin", relay };
  if (!isEnrolmentId(r.enrolment_id)) return { error: "relay_grant.enrolment_id must be the enrolment id Nexus returned", relay };
  return { relay, nexus_api: nexusApiOrigin(r.nexus_api)!, enrolment_id: r.enrolment_id };
}

/** One in-memory grant source per store, Nexus, enrolment and host key (a rotated key needs a new grant). */
const sources = new Map<string, NexusHostGrantSource>();
export const _resetRelayGrantsForTests = () => sources.clear();
const sourceKey = (node: MbxNode, c: RelayGrantConfig) => [node.home, c.nexus_api, c.enrolment_id, node.key.publicKey].join("\n");
function sourceFor(node: MbxNode, c: RelayGrantConfig, f: NexusGrantFetch): NexusHostGrantSource {
  const k = sourceKey(node, c);
  let s = sources.get(k);
  if (!s) {
    const priv = () => node.key.privateKey; // read at sign time; never copied out
    sources.set(k, s = createNexusHostGrantSource({ apiUrl: c.nexus_api, enrolmentId: c.enrolment_id, sign: (m) => signData(priv(), m), fetch: f }));
  }
  return s;
}

function record(node: MbxNode, relay: string, st: Omit<RelayGrantState, "at">) {
  let prev: RelayGrantState | null = null;
  try { prev = JSON.parse(node.store.get(kvKey(relay)) ?? "null"); } catch { /* replace */ }
  const at = prev?.state === st.state && prev.at ? prev.at : new Date().toISOString();
  const next = JSON.stringify({ ...st, at });
  if (node.store.get(kvKey(relay)) !== next) node.store.set(kvKey(relay), next);
  if (prev?.state !== st.state) node.store.audit(st.state === "ok" ? "relay.grant_ok" : "relay.grant_unavailable", { relay, ...(st.status !== undefined ? { status: st.status } : {}), ...(st.detail ? { detail: st.detail } : {}) });
}
export function relayGrantState(node: MbxNode, relay: string): RelayGrantState | null {
  try { return JSON.parse(node.store.get(kvKey(relay)) ?? "null") as RelayGrantState | null; } catch { return null; }
}

/** The relay's project slug when its URL ends in /p/<project> (relay-cf's layout). */
const projectOf = (relay: string) => /\/p\/([a-z][a-z0-9-]{1,31})$/.exec(trim(relay))?.[1] ?? null;

/** Local checks a grant must pass before it is sent (the relay would refuse it anyway; this says why). */
function checkGrant(node: MbxNode, relay: string, grant: string): string | null {
  const c = grantClaims(grant);
  if (!c) return "Nexus returned something that is not a grant_v1";
  if (c.ed25519_pub !== node.key.publicKey) return `the grant certifies another host key (${typeof c.ed25519_pub === "string" ? fingerprint(c.ed25519_pub) : "none"}), not this host's (${fingerprint(node.key.publicKey)}): enrol this host key with Nexus`;
  if (c.host_name !== undefined && c.host_name !== node.host) return `the grant names host ${String(c.host_name)}, not ${node.host}`;
  const p = projectOf(relay);
  if (p && Array.isArray(c.project_ids) && !c.project_ids.includes(p)) return `the grant does not cover relay project ${p}`;
  return null;
}

/**
 * The grant to send on every hop to this relay. need:false: relay_grant is not set for this relay (hops unchanged).
 * need:true with grant null: relay_grant is set but no in-date grant is available; the caller must not contact the relay.
 */
export async function relayGrantFor(node: MbxNode, relay: string, f: typeof fetch = fetch, o: { force?: boolean } = {}): Promise<RelayGrantResult> {
  const cfg = relayGrantConfig(node);
  if (!cfg) return { need: false };
  if ("error" in cfg) {
    if (cfg.relay && !sameRelay(cfg.relay, relay)) return { need: false };
    record(node, relay, { state: "unavailable", detail: cfg.error });
    return { need: true, grant: null, why: cfg.error };
  }
  if (!sameRelay(cfg.relay, relay)) return { need: false };
  const src = sourceFor(node, cfg, f as unknown as NexusGrantFetch);
  try {
    const g = await src.get(o.force);
    const bad = checkGrant(node, relay, g.grant);
    if (bad) { src.invalidate(); record(node, relay, { state: "unavailable", detail: bad }); return { need: true, grant: null, why: bad }; }
    const err = src.lastError();
    record(node, relay, { state: "ok", exp: iso(g.exp), refresh_after: iso(g.refreshAfter), ...(err ? { detail: `refresh failing: ${err.message}`, status: err.status } : {}) });
    return { need: true, grant: g.grant };
  } catch (e) {
    const err = e instanceof NexusHostGrantError ? e : new NexusHostGrantError(0, null);
    const cur = src.peek();
    const detail = cur ? `${err.message}; the last grant expired ${iso(cur.exp)}` : err.message;
    record(node, relay, { state: "unavailable", detail, status: err.status });
    return { need: true, grant: null, why: detail, status: err.status };
  }
}

/** The relay answered 401 to a hop that carried a grant: fetch a fresh one on the next pass. */
export function relayGrantRefused(node: MbxNode, relay: string) {
  const cfg = relayGrantConfig(node);
  if (!cfg || "error" in cfg || !sameRelay(cfg.relay, relay)) return;
  sources.get(sourceKey(node, cfg))?.invalidate();
}

/** Doctor lines for relay_grant (G14). Never shows the grant. */
export function relayGrantChecks(node: MbxNode, relay: string | null, now = Date.now()): { level: "ok" | "fail" | "warn" | "info"; label: string; fix?: string }[] {
  const cfg = relayGrantConfig(node);
  if (!cfg) return [];
  if ("error" in cfg) return [{ level: "fail", label: `relay_grant in config.json is unusable (${cfg.error}): relay mail${cfg.relay ? ` to ${cfg.relay}` : ""} is paused (no hop is sent without a grant)`, fix: "agentmbx relay grant set <enrolment-id> --nexus <api origin> [--relay <url>], or agentmbx relay grant unset" }];
  if (!relay || !sameRelay(cfg.relay, relay)) return [{ level: "warn", label: `relay_grant is set for ${cfg.relay}, but this host's relay is ${relay ?? "not set"}: no Nexus grant is sent, so a Nexus-grant project refuses this host`, fix: relay ? `agentmbx relay grant set ${cfg.enrolment_id} --nexus ${cfg.nexus_api} --relay ${relay}` : `agentmbx relay set ${cfg.relay}` }];
  const st = relayGrantState(node, relay), who = `enrolment ${cfg.enrolment_id} at ${cfg.nexus_api}`;
  if (!st) return [{ level: "info", label: `Nexus grant configured for ${relay} (${who}); the daemon fetches it on its next relay pass` }];
  if (st.state === "unavailable") return [{ level: "fail", label: `no usable Nexus grant for ${relay} since ${st.at} (${st.detail ?? "unknown"}): relay mail is paused, nothing is sent to that relay without a grant`,
    fix: st.status === 401 || st.status === 403 || st.status === 404 ? `check that ${cfg.enrolment_id} is this host's Nexus enrolment and is for host key ${fingerprint(node.key.publicKey)} (not revoked)`
      : st.status === 0 ? `check this host can reach ${cfg.nexus_api}; the daemon retries every relay pass` : "the daemon retries every relay pass" }];
  const exp = st.exp ? Date.parse(st.exp) : NaN;
  if (!(exp > now)) return [{ level: "fail", label: `the Nexus grant for ${relay} expired ${st.exp ?? "(unknown)"}: relay mail is paused until a new grant is fetched`, fix: `check this host can reach ${cfg.nexus_api}` }];
  if (st.detail) return [{ level: "warn", label: `Nexus grant for ${relay}: ${st.detail}; the current grant stays in use until ${st.exp}, then relay mail pauses`, fix: `check ${cfg.nexus_api} and the enrolment ${cfg.enrolment_id}; the daemon retries every relay pass` }];
  return [{ level: "ok", label: `Nexus grant for ${relay} valid until ${st.exp} (refresh after ${st.refresh_after})` }];
}
