// Nexus host grants for relay hops (G14). relay-cf admits a host on a Nexus-grant project (NEXUS_PROJECTS) only when every
// hop carries x-mbx-grant: a Nexus-signed grant_v1 JWS certifying the host key that signs the hop. The grant is a
// certificate, not a bearer secret, but it is still never logged, printed or persisted: callers keep it in memory only.
//
// Fetch: GET <nexus api origin>/v1/host/enrolments/<enrolment id>/grant, authenticated by the enrolled host key with the
// nexus-host-request/v1 request signature (no Authorization header, no user token):
//   message   = "nexus-host-request/v1\nGET\n<path>\n<unix seconds>\n<nonce>"
//   headers   = x-nexus-host-enrolment, x-nexus-host-timestamp, x-nexus-host-nonce, x-nexus-host-signature (base64url Ed25519)
//   answer    = { grant, exp, refresh_after? } (optionally wrapped in { data })
// Same wire as CLEO's createNexusHostGrantSource (packages/runtime/src/gateway/mcp/cleo-rpc-relay-direct.ts, cleo#3109),
// exported from agentmbx/relay so both sides share one implementation.
//
// Cache: a grant is reused until refresh_after (default exp - 6 h) and never used within 60 s of exp. A failed refresh
// keeps serving a grant that is still in date; with no in-date grant the caller gets an error (fail closed). One fetch
// at a time per source.

/** A grant is not used this close to its expiry (seconds), matching relay-cf's clock skew allowance. */
export const GRANT_EXPIRY_MARGIN_S = 60;
/** Default refresh point when Nexus sends no refresh_after: this long before exp (seconds). */
export const GRANT_DEFAULT_REFRESH_BEFORE_S = 6 * 3600;
/** relay-cf refuses a longer x-mbx-grant header. */
export const GRANT_MAX_CHARS = 4096;
const ENROLMENT_RE = /^[0-9a-f-]{8,64}$/i;

/** A grant_v1 for this host. exp and refreshAfter are unix seconds. */
export interface NexusHostGrant { grant: string; exp: number; refreshAfter: number }

export type NexusGrantFetch = (url: string, init: { method: string; headers: Record<string, string>; redirect?: "error"; signal?: AbortSignal }) => Promise<{ status: number; json(): Promise<unknown> }>;

export interface NexusHostGrantSourceOptions {
  /** Nexus API origin, e.g. https://api.staging.cleocode.dev (only the origin is used). */
  apiUrl: string;
  /** The host enrolment id (POST /v1/host/enrolments returned it). */
  enrolmentId: string;
  /** Signs a UTF-8 message with the enrolled Ed25519 host key; returns base64 or base64url. */
  sign: (message: string) => string | Promise<string>;
  fetch?: NexusGrantFetch;
  /** Clock, ms. */
  now?: () => number;
  /** Random nonce (16-128 base64url chars). */
  nonce?: () => string;
  timeoutMs?: number;
}

/** A grant fetch failure. Carries the HTTP status (0 = transport) and Nexus's reason code, never the grant. */
export class NexusHostGrantError extends Error {
  readonly status: number;
  readonly reason: string | null;
  constructor(status: number, reason: string | null) {
    super("Nexus host grant unavailable (" + (status || "transport") + (reason ? ": " + reason : "") + ")");
    this.status = status; this.reason = reason;
  }
}

const toB64url = (s: string) => s.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const defaultNonce = () => { const b = new Uint8Array(24); globalThis.crypto.getRandomValues(b); return toB64url(Buffer.from(b).toString("base64")); };

export function isEnrolmentId(id: unknown): id is string { return typeof id === "string" && ENROLMENT_RE.test(id); }

/** Nexus API origin check: https, or http only to a loopback host (local development). Null when unusable. */
export function nexusApiOrigin(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  let u: URL;
  try { u = new URL(raw); } catch { return null; }
  if (u.username || u.password) return null;
  const loopback = u.hostname === "localhost" || u.hostname === "127.0.0.1" || u.hostname === "[::1]";
  if (u.protocol !== "https:" && !(u.protocol === "http:" && loopback)) return null;
  return u.origin;
}

/** The claims of a grant_v1 JWS, decoded WITHOUT verifying its signature (the relay verifies). For local sanity checks only. */
export function grantClaims(token: string): Record<string, unknown> | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const header = JSON.parse(Buffer.from(parts[0]!, "base64url").toString("utf8")) as Record<string, unknown>;
    if (header.typ !== "grant_v1") return null;
    const c = JSON.parse(Buffer.from(parts[1]!, "base64url").toString("utf8"));
    return c && typeof c === "object" && !Array.isArray(c) ? c as Record<string, unknown> : null;
  } catch { return null; }
}

export interface NexusHostGrantSource {
  /** The current grant: cached until refresh_after, refetched after it (or when forced); an in-date grant survives a failed refresh. */
  get(force?: boolean): Promise<NexusHostGrant>;
  /** exp / refreshAfter of the cached grant (no grant value), or null. */
  peek(): { exp: number; refreshAfter: number } | null;
  /** The relay refused the grant: refetch on the next get() (the cached one is still served if that refetch fails while in date). */
  invalidate(): void;
  /** The last fetch failure, cleared by the next successful fetch (a cached grant may still be in use). */
  lastError(): NexusHostGrantError | null;
}

export function createNexusHostGrantSource(o: NexusHostGrantSourceOptions): NexusHostGrantSource {
  const now = o.now ?? Date.now;
  const f: NexusGrantFetch = o.fetch ?? ((url, init) => fetch(url, init));
  const base = nexusApiOrigin(o.apiUrl);
  if (!base) throw new Error("Nexus API URL must be an https origin");
  if (!isEnrolmentId(o.enrolmentId)) throw new Error("enrolment id must be the id POST /v1/host/enrolments returned");
  const target = "/v1/host/enrolments/" + o.enrolmentId + "/grant";
  let cached: NexusHostGrant | null = null, stale = false;
  let inflight: Promise<NexusHostGrant> | null = null, failure: NexusHostGrantError | null = null;
  async function fetchGrant(): Promise<NexusHostGrant> {
    const timestamp = String(Math.floor(now() / 1000)), nonce = (o.nonce ?? defaultNonce)();
    const signature = toB64url(await o.sign(["nexus-host-request/v1", "GET", target, timestamp, nonce].join("\n")));
    let res: { status: number; json(): Promise<unknown> };
    try {
      res = await f(base + target, { method: "GET", redirect: "error", signal: AbortSignal.timeout(o.timeoutMs ?? 15_000),
        headers: { accept: "application/json", "x-nexus-host-enrolment": o.enrolmentId, "x-nexus-host-timestamp": timestamp, "x-nexus-host-nonce": nonce, "x-nexus-host-signature": signature } });
    } catch { throw new NexusHostGrantError(0, null); }
    const body = await res.json().catch(() => null) as Record<string, unknown> | null;
    const data = (body && typeof body.data === "object" && body.data !== null ? body.data : body) as Record<string, unknown> | null;
    if (res.status !== 200 || !data || typeof data.grant !== "string" || !data.grant || data.grant.length > GRANT_MAX_CHARS || typeof data.exp !== "number" || !Number.isFinite(data.exp)) {
      const err = body && typeof body.error === "object" && body.error !== null ? body.error as Record<string, unknown> : null;
      const details = err && typeof err.details === "object" && err.details !== null ? err.details as Record<string, unknown> : null;
      const reason = typeof details?.reason === "string" ? details.reason : typeof err?.code === "string" ? err.code
        : res.status === 200 ? "malformed grant answer" : null;
      throw new NexusHostGrantError(res.status, reason ? reason.slice(0, 120) : null);
    }
    const refreshAfter = typeof data.refresh_after === "number" && Number.isFinite(data.refresh_after) ? Math.min(data.refresh_after, data.exp) : data.exp - GRANT_DEFAULT_REFRESH_BEFORE_S;
    return { grant: data.grant, exp: data.exp, refreshAfter };
  }
  const inDate = (g: NexusHostGrant | null, s: number) => !!g && s < g.exp - GRANT_EXPIRY_MARGIN_S;
  return {
    async get(force = false) {
      const s = Math.floor(now() / 1000);
      if (!force && !stale && cached && inDate(cached, s) && s < cached.refreshAfter) return cached;
      inflight ??= fetchGrant().finally(() => { inflight = null; });
      try { cached = await inflight; stale = false; failure = null; }
      catch (e) {
        failure = e instanceof NexusHostGrantError ? e : new NexusHostGrantError(0, null);
        if (cached && inDate(cached, Math.floor(now() / 1000))) return cached; // a failed refresh keeps serving an in-date grant
        throw e;
      }
      if (!inDate(cached, Math.floor(now() / 1000))) throw new NexusHostGrantError(200, "Nexus issued an expired grant");
      return cached;
    },
    peek: () => cached ? { exp: cached.exp, refreshAfter: cached.refreshAfter } : null,
    invalidate: () => { stale = true; },
    lastError: () => failure,
  };
}
