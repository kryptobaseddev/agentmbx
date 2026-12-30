// Nexus host grant for relay hops (T796). A relay project that admits hosts by Nexus grant (relay-cf NEXUS_PROJECTS on,
// RELAY_HOSTS_<ID> unset) accepts a hop only when it carries  x-mbx-grant: <grant_v1 JWS>  next to the usual signed hop. The
// grant is a certificate for THIS host key, never a bearer secret: the hop is still signed by the key the grant names.
//
// Where the grant comes from (first match wins; every source is bound to ONE relay project, see below):
//   env  MBX_RELAY_GRANT_FILE  path of a file holding the grant (re-read when it changes, so a refreshed grant needs no restart)
//   env  MBX_RELAY_GRANT       the grant itself (fixed: nothing refreshes it)
//   config.json  "relay_grant": { "file": "<path>", "relay": "<project base url>" }
// The relay binding is MBX_RELAY_GRANT_RELAY (env) or relay_grant.relay (config.json), e.g. https://relay-staging.cleocode.dev/p/cleo.
// It is required: the grant is attached only to a relay whose origin and project equal the binding, so it never follows a relay
// move, an MBX_RELAY_URL override or any other host. Plain http is refused except for a loopback relay.
//
// The relay verifies the signature, issuer and revocation; this module only reads the claims (unverified) to stop a request that is
// certain to fail and to say why, with the fix. The grant text is never logged, audited, stored or put in an error: messages are fixed
// strings built from claims-free facts (a caught parse error can quote its input, so none is ever included).
import { readFileSync, statSync } from "node:fs";
import { nexusHostName } from "./nexus-sender.ts";
import type { MbxNode } from "./node.ts";
import { RELAY_LIMITS } from "./relay-stateless.ts";

export const GRANT_TYP = "grant_v1";
/** The relay's clock tolerance (nexus-grant.ts CLOCK_SKEW_S). */
export const GRANT_SKEW_S = 60;
const FILE_MAX_BYTES = 16 * 1024;
const JWS = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/;

export type GrantSourceKind = "env-file" | "env" | "config-file";
export type GrantProblemCode = "unbound" | "insecure-relay" | "unreadable" | "malformed" | "too-long" | "expired" | "not-yet-valid" | "wrong-project" | "wrong-key" | "wrong-host";
export interface GrantProblem { code: GrantProblemCode; message: string; fix: string }
/** The claims worth showing. No token, no keys beyond what the daemon already holds. */
export interface GrantView { exp: number; iat: number; projects: string[]; trust_class?: string; host_name?: string }
export type GrantResolution =
  | { kind: "none" }
  | { kind: "other-relay"; source: GrantSourceKind; bound: string }
  | { kind: "ok"; token: string; view: GrantView; source: GrantSourceKind; refreshable: boolean }
  | { kind: "bad"; problem: GrantProblem; source: GrantSourceKind; refreshable: boolean };

interface Source { kind: GrantSourceKind; file?: string; literal?: string; relay?: string }

/** The configured source, or null. Env wins over config.json, as MBX_RELAY_URL does. */
export function grantSource(node: MbxNode, env: NodeJS.ProcessEnv = process.env): Source | null {
  const relay = env.MBX_RELAY_GRANT_RELAY?.trim() || undefined;
  const file = env.MBX_RELAY_GRANT_FILE?.trim();
  if (file) return { kind: "env-file", file, relay };
  const literal = env.MBX_RELAY_GRANT?.trim();
  if (literal) return { kind: "env", literal, relay };
  const c = (node.config as { relay_grant?: { file?: unknown; relay?: unknown } }).relay_grant;
  if (c && typeof c === "object" && typeof c.file === "string" && c.file.trim())
    return { kind: "config-file", file: c.file.trim(), relay: typeof c.relay === "string" && c.relay.trim() ? c.relay.trim() : (relay ?? undefined) };
  return null;
}

/** origin + project of a project base URL (https://host/p/<project>), or null when it is not one. */
export function relayTarget(url: string): { origin: string; project: string; loopback: boolean; https: boolean } | null {
  let u: URL;
  try { u = new URL(url); } catch { return null; }
  if (u.protocol !== "https:" && u.protocol !== "http:") return null;
  const m = /^\/p\/([^/]+)\/*$/.exec(u.pathname);
  if (!m) return null;
  let project: string;
  try { project = decodeURIComponent(m[1]!); } catch { return null; } // a malformed %-escape (review of #447): not a project name, never a thrown URIError
  const h = u.hostname.replace(/^\[|\]$/g, "");
  return { origin: u.origin, project, loopback: h === "localhost" || h === "127.0.0.1" || h === "::1", https: u.protocol === "https:" };
}

const cache = new Map<string, { sig: string; token: string | null }>();
/** Forget what was read from a grant file, so the next use reads it again (a relay refusal calls this). */
export function dropGrantCache(file?: string): void { if (file) cache.delete(file); else cache.clear(); }

/** The grant text in a file, re-read whenever its size or mtime moves. Accepts the bare JWS, or JSON holding it as "grant" (or data.grant). */
function readGrantFile(file: string, force: boolean): { token: string } | { error: "unreadable" | "malformed" | "too-long" } {
  let st;
  try { st = statSync(file); } catch { return { error: "unreadable" }; }
  if (!st.isFile() || st.size > FILE_MAX_BYTES) return { error: st.isFile() ? "too-long" : "unreadable" };
  const sig = st.mtimeMs + ":" + st.size, hit = cache.get(file);
  if (!force && hit && hit.sig === sig) return hit.token ? { token: hit.token } : { error: "malformed" };
  let text: string;
  try { text = readFileSync(file, "utf8").trim(); } catch { return { error: "unreadable" }; }
  const token = extractToken(text);
  cache.set(file, { sig, token });
  return token ? { token } : { error: "malformed" };
}
function extractToken(text: string): string | null {
  if (JWS.test(text)) return text;
  if (!text.startsWith("{")) return null;
  try {
    const j = JSON.parse(text) as { grant?: unknown; data?: { grant?: unknown } };
    const g = typeof j.grant === "string" ? j.grant : typeof j.data?.grant === "string" ? j.data.grant : null;
    return g && JWS.test(g.trim()) ? g.trim() : null;
  } catch { return null; }
}

/** Unverified claims of a compact JWS (typ grant_v1), or null. */
export function peekGrant(token: string): Record<string, unknown> | null {
  const [h, p] = token.split(".");
  try {
    const head = JSON.parse(Buffer.from(h!, "base64url").toString("utf8")) as { typ?: unknown; alg?: unknown };
    if (head.typ !== GRANT_TYP || head.alg !== "EdDSA") return null;
    const c = JSON.parse(Buffer.from(p!, "base64url").toString("utf8")) as unknown;
    return c && typeof c === "object" && !Array.isArray(c) ? c as Record<string, unknown> : null;
  } catch { return null; }
}

const fixMint = "get a fresh grant from Nexus for this host (GET /v1/host/enrolments/<id>/grant, which CLEO does for you) and write it to the grant file";

/**
 * What to do with the relay grant for one relay URL right now. none: nothing configured. other-relay: a grant is configured but for another
 * relay, so nothing is attached (never sent to a different host or project). ok: attach token as x-mbx-grant. bad: the grant would be refused,
 * so nothing is sent; the problem says why and how to fix it. force re-reads a file source even when its mtime did not move.
 */
export function resolveRelayGrant(node: MbxNode, relay: string, o: { env?: NodeJS.ProcessEnv; now?: number; force?: boolean } = {}): GrantResolution {
  const src = grantSource(node, o.env);
  if (!src) return { kind: "none" };
  const refreshable = src.file !== undefined;
  const bad = (code: GrantProblemCode, message: string, fix: string): GrantResolution => ({ kind: "bad", problem: { code, message, fix }, source: src.kind, refreshable });
  if (!src.relay) return bad("unbound", "a relay grant is configured but not bound to a relay, so it is not sent anywhere",
    "bind it: agentmbx relay grant set <file> --relay <project base url>, or set MBX_RELAY_GRANT_RELAY / relay_grant.relay in config.json");
  const want = relayTarget(src.relay), here = relayTarget(relay);
  if (!want) return bad("unbound", "the relay the grant is bound to is not a project base URL (https://host/p/<project>)", "fix MBX_RELAY_GRANT_RELAY / relay_grant.relay");
  if (!here || here.origin !== want.origin || here.project !== want.project) return { kind: "other-relay", source: src.kind, bound: want.origin + "/p/" + want.project };
  if (!here.https && !here.loopback) return bad("insecure-relay", "this relay is plain http, so the grant is not sent", "use the relay's https address");
  let token: string;
  if (src.file !== undefined) {
    const r = readGrantFile(src.file, o.force === true);
    if ("error" in r) {
      const why = { unreadable: "cannot be read (missing, not a regular file, or no permission)", malformed: "does not hold a grant_v1 (expected the compact JWS, or JSON with a grant field)", "too-long": "is too large to be a grant" }[r.error];
      return bad(r.error, "the grant file " + src.file + " " + why, r.error === "unreadable" ? fixMint : "rewrite it: " + fixMint);
    }
    token = r.token;
  } else token = src.literal!;
  const view = checkRelayGrant(node, token, here.project, o.now ?? Date.now(), false, src.file);
  return "code" in view ? { kind: "bad", problem: view, source: src.kind, refreshable }
    : { kind: "ok", token, source: src.kind, refreshable, view };
}

/** Check local grant claims before use. Organization mail requires one project, an exact host and at most one day. */
export function checkRelayGrant(node: MbxNode, token: string, project: string, nowMs: number, mail: boolean, file?: string): GrantView | GrantProblem {
  const bad = (code: GrantProblemCode, message: string, fix: string): GrantProblem => ({ code, message, fix });
  const host = mail ? nexusHostName(node) : node.host;
  if (token.length > RELAY_LIMITS.maxGrantChars) return bad("too-long", "the grant is longer than the relay's " + RELAY_LIMITS.maxGrantChars + " character limit", fixMint);
  const c = JWS.test(token) ? peekGrant(token) : null;
  if (!c) return bad("malformed", "the configured value is not a grant_v1 (compact JWS with typ grant_v1)", file ? "rewrite " + file + ": " + fixMint : "set MBX_RELAY_GRANT to a grant_v1, or use MBX_RELAY_GRANT_FILE");
  const now = Math.floor(nowMs / 1000), exp = c.exp, iat = c.iat;
  if (typeof exp !== "number" || typeof iat !== "number" || Math.abs(exp) > 8.64e12 || Math.abs(iat) > 8.64e12) return bad("malformed", "the grant has no usable iat/exp", fixMint);
  if (mail && (!Number.isSafeInteger(iat) || !Number.isSafeInteger(exp) || exp <= iat || exp - iat > 86_400 ||
    (c.nbf !== undefined && (!Number.isSafeInteger(c.nbf) || Number(c.nbf) >= exp)) ||
    c.host_name !== host || !Array.isArray(c.project_ids) || c.project_ids.length !== 1 || c.project_ids[0] !== project))
    return bad("malformed", "invalid Nexus mail grant", fixMint);
  const stamp = (s: number) => new Date(s * 1000).toISOString();
  const refreshNote = file ? "; the daemon re-reads " + file + " on every relay pass, so a refreshed grant takes effect by itself" : "; MBX_RELAY_GRANT is a fixed value, so replace it (or switch to MBX_RELAY_GRANT_FILE so it refreshes)";
  if (exp <= now) return bad("expired", "the Nexus grant expired at " + stamp(exp) + refreshNote, fixMint);
  const nbf = c.nbf;
  if (typeof nbf === "number" && Math.abs(nbf) > 8.64e12) return bad("malformed", "the grant has no usable nbf", fixMint);
  if ((typeof nbf === "number" && nbf > now + GRANT_SKEW_S) || iat > now + GRANT_SKEW_S)
    return bad("not-yet-valid", "the Nexus grant is not valid until " + stamp(typeof nbf === "number" ? Math.max(nbf, iat) : iat) + " by this host's clock", "check this host's clock (it must agree with the relay's within 60 s)");
  const projects = Array.isArray(c.project_ids) ? c.project_ids.filter((x): x is string => typeof x === "string") : [];
  if (!projects.includes(project)) return bad("wrong-project", "the grant admits " + (projects.join(", ") || "no project") + ", not " + project, "ask Nexus for a grant that covers project " + project);
  if (c.ed25519_pub !== node.key.publicKey) return bad("wrong-key", "the grant certifies a different host key than this daemon's (the relay requires the hop to be signed by the key the grant names)",
    "use the grant Nexus issued for this daemon's host enrolment (this host's key is " + node.key.publicKey.slice(0, 8) + "…), or run the CLEO listener, whose key is the one Nexus enrolled");
  if (typeof c.host_name === "string" && c.host_name !== host) return bad("wrong-host", "the grant is for host name " + c.host_name + ", but this daemon's host is " + node.host, "rename this host to " + c.host_name + " (config.json host) or use the grant issued for " + node.host);
  return { exp, iat, projects, ...(typeof c.trust_class === "string" ? { trust_class: c.trust_class } : {}), ...(typeof c.host_name === "string" ? { host_name: c.host_name } : {}) };
}

/** Wire codes relay-cf answers on a grant hop (relay-do.ts), mapped to what the owner should do. */
export const GRANT_RELAY_CODES: Record<string, string> = {
  cloud_delegated_blocked_for_client_isolated: "the relay refuses a cloud-delegated host in a client-isolated org; this is a Nexus org setting",
  revocation_list_stale: "the relay's Nexus revocation list is stale, so it refuses every grant until it syncs; wait and retry, or tell the relay operator",
};

