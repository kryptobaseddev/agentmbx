/**
 * Claude Code 2.1.291 mod. The hooks sandbox imports nothing but relative
 * files and "claude-code", and it has no Node built-ins.
 *
 * Session id: `session.start` is only `{ cwd }`. The binary sets
 * `CLAUDE_CODE_SESSION_ID` on the process and on child env, and substitutes
 * `${CLAUDE_SESSION_ID}`. T542: `$.session.id()` is read first; those two names are the
 * fallback, read with `$.env.get` (a string
 * literal, which `claude plugin validate` can see). If both are missing or
 * blank, the band says "mbx unknown: no session id" and does not call status.
 *
 * Status: `$.http.fetch` against the local daemon, keyed by cli and session, asking for
 * `mbx.status/v2` — the same snapshot the OpenCode sidebar reads. A daemon older than v0.5.17
 * answers v1; `renderStatus` still tolerates a v1 body, so the band degrades rather than breaks.
 * Documented init has no timeout; a throw, a non-OK response, or a body that is not an
 * mbx.status/v1 or v2 snapshot renders "mbx: unavailable".
 *
 * Surfaces (T415): the AbovePrompt band shows one compact line with a `●` unread marker;
 * `/mbx-status` opens a pane (on wide terminals) and always prints the full v2 sections, which
 * is also the fallback where mods cannot draw (headless `claude -p`, a narrow terminal, or a
 * render the engine refuses). A 5 s `$.clock.every` timer keeps `$.ui.status` under the prompt
 * current — the persistent unread indicator — and asks for a redraw.
 * https://code.claude.com/docs/en/plugins/mods/api
 */

const DAEMON_ORIGIN = "http://127.0.0.1:7373";
const CACHE_MS = 2000;
const PANE_ID = "mbx-status";
const INDICATOR_MS = 5_000;

/**
 * @param {Record<string, string | undefined>} env
 * @returns {string | null}
 */
export function resolveSessionId(env) {
  const code = env.CLAUDE_CODE_SESSION_ID;
  if (typeof code === "string" && code.trim()) return code.trim();
  const alias = env.CLAUDE_SESSION_ID;
  if (typeof alias === "string" && alias.trim()) return alias.trim();
  return null;
}

/**
 * Fixed daemon origin. The session id is only a query value. v2 is requested: the band reads the
 * same mbx.status/v2 snapshot as the OpenCode sidebar (T414 AC1); renderStatus still tolerates a
 * v1 body from a daemon older than v0.5.17.
 * @param {string} sessionId
 * @returns {string}
 */
export function statusRequestUrl(sessionId) {
  const url = new URL("/v1/status", DAEMON_ORIGIN);
  url.searchParams.set("cli", "claude");
  url.searchParams.set("session", sessionId);
  url.searchParams.set("schema", "mbx.status/v2");
  if (url.origin !== DAEMON_ORIGIN || url.pathname !== "/v1/status") {
    throw new Error("status url left the local daemon");
  }
  return url.toString();
}

// The shared status renderer (T1051): generated from src/status-render.ts by `node scripts/sync-status-render.ts`.
// Do not edit between the markers; test/status-render.test.ts fails when this copy drifts.
// <status-render>
/** The object itself, or null. */
function statusRecord(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value : null;
}

/** An mbx.status/v2 (or v1) snapshot, or null for anything else. */
function statusRow(value) {
  const row = statusRecord(value);
  return row && (row.schema === "mbx.status/v2" || row.schema === "mbx.status/v1") ? row : null;
}

/** Display-safe text: control characters cannot reach a terminal or a sidebar. */
function statusClean(value, max) {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0, max);
}

/** A count from `inbox` (v2) or the top level (v1); anything that is not a finite number is 0. */
function statusCount(row, key) {
  const value = (statusRecord(row.inbox) ?? row)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** The mailbox this session holds: `mailbox` when the daemon sends it (T1066), else the bound identity's name. */
function statusName(row) {
  const identity = statusRecord(row.identity);
  if (identity?.state !== "bound") return "";
  const name = typeof row.mailbox === "string" && row.mailbox.trim() ? row.mailbox : identity.name;
  return typeof name === "string" ? statusClean(name, 80) : "";
}

/** v1 carries policy at the top, v2 on harness. */
function statusPolicy(row) {
  for (const value of [row.policy, statusRecord(row.harness)?.policy]) {
    if (typeof value === "string" && value.trim()) return value.trim();
    if (Array.isArray(value)) {
      const text = value.filter((item) => typeof item === "string" && item.trim()).join(", ");
      if (text) return text;
    }
  }
  return "";
}

/** New mail: `new` when the daemon sends it (T650), else every unacked copy. */
function statusFresh(row) {
  const inbox = statusRecord(row.inbox) ?? row;
  return typeof inbox.new === "number" ? statusCount(row, "new") : statusCount(row, "unread");
}

/**
 * The persona text every surface shows, in one of three states: bound is the mailbox name with its role;
 * unbound is "unbound: <reason>" only when the daemon says unbound; anything else, ambiguous included, is
 * "unknown". Never "unbound" for a state the daemon did not report.
 */
export function identityText(snapshot) {
  const row = statusRow(snapshot);
  const identity = statusRecord(row?.identity);
  const name = row ? statusName(row) : "";
  if (name) {
    const role = typeof identity?.role === "string" ? statusClean(identity.role, 40) : "";
    return role ? name + "(" + role + ")" : name;
  }
  if (identity?.state === "unbound") {
    const lost = statusRecord(identity.lost_to);
    return "unbound: " + (lost
      ? statusClean(lost.name, 80) + " held by " + statusClean(lost.cli, 40) + " " + statusClean(lost.session, 16)
      : "no persona");
  }
  return identity?.state === "ambiguous" ? "unknown: ambiguous" : "unknown";
}

/**
 * The Claude mod's compact status: the identity line, then the inbox counts and policy while bound.
 * No session id means the daemon was never asked. Anything that is not a snapshot is "mbx: unavailable".
 */
export function renderStatus(sessionId, snapshot) {
  if (!sessionId) return "mbx unknown: no session id";
  const row = statusRow(snapshot);
  if (!row) return "mbx: unavailable";
  if (!statusName(row)) return "mbx " + identityText(row);
  const lines = ["mbx " + identityText(row)];
  for (const key of ["unread", "needs_reply", "from_owner", "outbox_unsent"]) lines.push(key + " " + statusCount(row, key));
  const policy = statusPolicy(row);
  if (policy) lines.push("policy " + policy);
  return lines.join("\n");
}

/** The mod band: renderStatus with a `●` marker while a bound session has mail waiting (T415 AC2). */
export function bandText(sessionId, snapshot) {
  const text = renderStatus(sessionId, snapshot);
  const row = sessionId ? statusRow(snapshot) : null;
  if (!row || !statusName(row)) return text;
  const read = typeof (statusRecord(row.inbox) ?? row).new === "number" ? statusCount(row, "read") : 0;
  const waiting = statusFresh(row) + read + statusCount(row, "needs_reply") + statusCount(row, "from_owner");
  return waiting ? "● " + text : text;
}

/**
 * The statusline segment: the identity, then new mail (T650), read-but-unacked, needs-reply, owner mail,
 * forwarded backlog (T913), unsent copies and an available update, each only when non-zero.
 */
export function hudLine(snapshot) {
  const row = statusRow(snapshot);
  if (!row || !statusName(row)) return "mbx " + identityText(snapshot);
  const seg = [identityText(row)];
  const fresh = statusFresh(row), read = statusCount(row, "read"), needsReply = statusCount(row, "needs_reply");
  const fromOwner = statusCount(row, "from_owner"), forwarded = statusCount(row, "forwarded"), unsent = statusCount(row, "outbox_unsent");
  if (fresh) seg.push(fresh + "↑");
  if (read) seg.push(read + " read");
  if (needsReply) seg.push(needsReply + "↺");
  if (fromOwner) seg.push("owner:" + fromOwner);
  if (forwarded) seg.push(forwarded + " fwd");
  if (unsent) seg.push(unsent + " unsent");
  if (typeof row.update_available === "string" && row.update_available) seg.push("*v" + statusClean(row.update_available, 40));
  return "mbx " + seg.join(" ");
}
// </status-render>

/**
 * The one-line under-prompt indicator (`$.ui.status`). Null when there is
 * nothing worth pinning: unbound, unavailable, or zero unread everywhere; the
 * timer then clears the line (T658). Like the status line and the OpenCode
 * sidebar (T650), the headline is new mail only and read-but-unacked mail is
 * its own `M read` segment; a daemon from before T650 sends only `unread`.
 * Pure: renders one fetched snapshot, derives nothing.
 * @param {unknown} snapshot
 * @returns {string | null}
 */
export function statusLineText(snapshot) {
  const sections = renderSections(snapshot);
  if (!sections) return null;
  const row = /** @type {Record<string, unknown>} */ (snapshot);
  const inbox = row.inbox && typeof row.inbox === "object"
    ? /** @type {Record<string, unknown>} */ (row.inbox)
    : row;
  const unread = typeof inbox.unread === "number" ? inbox.unread : 0;
  const fresh = typeof inbox.new === "number" ? inbox.new : unread;
  const read = typeof inbox.new === "number" && typeof inbox.read === "number" ? inbox.read : 0;
  const needsReply = typeof inbox.needs_reply === "number" ? inbox.needs_reply : 0;
  const fromOwner = typeof inbox.from_owner === "number" ? inbox.from_owner : 0;
  if (!fresh && !read && !needsReply && !fromOwner) return null;
  const seg = [];
  if (fresh || !read) seg.push(`${fresh}↑`);
  if (read) seg.push(`${read} read`);
  if (needsReply) seg.push(`${needsReply}↺`);
  if (fromOwner) seg.push(`owner:${fromOwner}`);
  return `mbx: ${seg.join(" ")}`;
}

/**
 * One line per v2 section: identity, registration + lease, inbox, harness,
 * cloud, devices, project (T415 AC1). The renderer is pure and derives
 * nothing — every value is read from the one fetched snapshot. Returns null
 * for a v1 body (the pane is a v2 surface; v1 falls back to the compact
 * render) and for anything that is not a status snapshot.
 * @param {unknown} snapshot
 * @returns {string[] | null}
 */
export function renderSections(snapshot) {
  if (!snapshot || typeof snapshot !== "object") return null;
  const row = /** @type {Record<string, unknown>} */ (snapshot);
  if (row.schema !== "mbx.status/v2") return null;
  // T1051: the identity line is the shared renderer's, so the pane, band, sidebar and statusline agree.
  if (!statusName(row)) return [`mbx ${identityText(row)}`];
  const lines = [`identity ${identityText(row)}`];

  const registration = row.registration && typeof row.registration === "object"
    ? /** @type {Record<string, unknown>} */ (row.registration)
    : null;
  const lease = registration?.lease && typeof registration.lease === "object"
    ? /** @type {Record<string, unknown>} */ (registration.lease)
    : null;
  lines.push(lease
    ? `registration ${registration?.registered === true ? "registered" : "unregistered"} · lease ${String(lease.holder_cli)}/${String(lease.holder_session)}${lease.verified === true ? " verified" : " unverified"}`
    : `registration ${registration?.registered === true ? "registered" : "not registered"} · no lease`);

  lines.push(`inbox ${statusCount(row, "unread")} unread · ${statusCount(row, "needs_reply")} needs reply · ${statusCount(row, "from_owner")} from owner · ${statusCount(row, "outbox_unsent")} unsent`);

  const harness = row.harness && typeof row.harness === "object"
    ? /** @type {Record<string, unknown>} */ (row.harness)
    : null;
  if (harness) {
    const policy = statusPolicy(row);
    const wake = typeof harness.wake_path === "string" ? harness.wake_path : "none";
    lines.push(`harness ${String(harness.cli)} ${String(harness.session_id ?? "—")} · wake ${wake}${policy ? ` · policy ${policy}` : ""}`);
  }

  const cloud = row.cloud && typeof row.cloud === "object"
    ? /** @type {Record<string, unknown>} */ (row.cloud)
    : null;
  if (cloud) {
    const relay = cloud.relay && typeof cloud.relay === "object"
      ? /** @type {Record<string, unknown>} */ (cloud.relay)
      : null;
    const relayText = relay?.url
      ? `relay ${String(relay.state)} (${String(relay.url)})`
      : `relay ${String(relay?.state ?? "unset")}`;
    const keyAd = typeof cloud.key_ad_expiry === "string" ? ` · key ad until ${cloud.key_ad_expiry.slice(0, 10)}` : "";
    const account = typeof cloud.account === "string" ? ` · account ${cloud.account}` : "";
    lines.push(`cloud ${relayText}${keyAd}${account}`);
  }

  if (Array.isArray(row.devices)) {
    if (row.devices.length === 0) lines.push("devices none paired");
    for (const device of row.devices.slice(0, 8)) {
      if (device && typeof device === "object") {
        const d = /** @type {Record<string, unknown>} */ (device);
        const last = typeof d.last_presence === "string" ? ` · seen ${d.last_presence.slice(0, 16).replace("T", " ")}` : "";
        lines.push(`device ${String(d.host)} at ${String(d.address)} (${String(d.reachability)})${last}`);
      }
    }
  }

  const project = row.project && typeof row.project === "object"
    ? /** @type {Record<string, unknown>} */ (row.project)
    : null;
  if (project) {
    const members = Array.isArray(project.members) ? project.members.filter((m) => typeof m === "string").join(", ") : "";
    lines.push(`project ${String(project.directory)} · lead ${String(project.lead ?? "—")} · members ${members}`);
  } else {
    lines.push("project none");
  }
  return lines;
}

/**
 * The last snapshot the band or command fetched, keyed by the session it belongs to, for the
 * pane to render. T308 AC2: never render another session's data — cleared on every failed or
 * unavailable fetch and on any session-id change, and consumers compare the key.
 * @type {{ sessionId: string, snapshot: unknown } | null}
 */
let lastStatus = null;

/**
 * The stored snapshot, only when it belongs to the given session; null otherwise.
 * @param {string | null} sessionId
 * @returns {unknown}
 */
export function currentSnapshot(sessionId) {
  return sessionId && lastStatus && lastStatus.sessionId === sessionId ? lastStatus.snapshot : null;
}

/**
 * @param {{ ok?: boolean, text?: unknown }} response
 * @param {string} sessionId
 * @returns {{ text: string, snapshot: unknown, raw: string | null }}
 */
function fromResponse(response, sessionId) {
  if (!response || response.ok !== true || typeof response.text !== "string") {
    lastStatus = null;
    return { text: "mbx: unavailable", snapshot: null, raw: null };
  }
  try {
    const snapshot = JSON.parse(response.text);
    const text = renderStatus(sessionId, snapshot);
    if (text === "mbx: unavailable") {
      lastStatus = null;
      return { text, snapshot: null, raw: null };
    }
    lastStatus = { sessionId, snapshot };
    return { text, snapshot, raw: response.text };
  } catch {
    lastStatus = null;
    return { text: "mbx: unavailable", snapshot: null, raw: null };
  }
}

/**
 * @param {{ sessionId: string | null, fetchImpl?: (url: string) => Promise<{ ok?: boolean, text?: unknown }> }} opts
 * @returns {Promise<{ text: string, snapshot: unknown, raw: string | null }>}
 */
export async function readStatus(opts) {
  const sessionId = opts.sessionId;
  if (!sessionId) {
    lastStatus = null;
    return { text: renderStatus(null, null), snapshot: null, raw: null };
  }
  if (!opts.fetchImpl) {
    lastStatus = null;
    return { text: "mbx: unavailable", snapshot: null, raw: null };
  }
  try {
    const response = await opts.fetchImpl(statusRequestUrl(sessionId));
    return fromResponse(response, sessionId);
  } catch {
    lastStatus = null;
    return { text: "mbx: unavailable", snapshot: null, raw: null };
  }
}

/** @type {{ sessionId: string, at: number, raw: string } | null} */
let cache = null;

/**
 * @param {Record<string, string | undefined>} env
 * @param {{ fetchImpl?: (url: string) => Promise<{ ok?: boolean, text?: unknown }>, now?: number }} [deps]
 * @returns {Promise<string>}
 */
export async function statusText(env, deps = {}) {
  const sessionId = resolveSessionId(env);
  if (!sessionId) return renderStatus(null, null);
  const now = deps.now ?? 0;
  if (cache && cache.sessionId === sessionId && now - cache.at < CACHE_MS) {
    try {
      return renderStatus(sessionId, JSON.parse(cache.raw));
    } catch {
      cache = null;
    }
  }
  const result = await readStatus({ sessionId, fetchImpl: deps.fetchImpl });
  if (result.raw) cache = { sessionId, at: now, raw: result.raw };
  return result.text;
}

/** Test-only reset so one case cannot reuse another's snapshot. */
export function resetStatusCache() {
  cache = null;
}

/**
 * @param {unknown} value
 * @returns {string}
 */
function envString(value) {
  return typeof value === "string" ? value : "";
}

/**
 * T542: the engine's own `$.session.id()` is the session id, and it follows /clear and resume.
 * The env vars are a fallback for a host without it: after /reload-plugins on 2.1.296 they read empty.
 * @param {any} $
 * @returns {Promise<Record<string, string>>}
 */
async function sessionEnv($) {
  let sid = "";
  try { sid = envString(await $.session.id()); } catch { /* no session noun: env below */ }
  return {
    CLAUDE_CODE_SESSION_ID: sid || envString(await $.env.get("CLAUDE_CODE_SESSION_ID")),
    CLAUDE_SESSION_ID: envString(await $.env.get("CLAUDE_SESSION_ID")),
  };
}

/**
 * Production read. `$` stays on this top-level function so `claude plugin validate`
 * sees `$.env.get`, `$.clock.now`, and `$.http.fetch`.
 * @param {{ env: { get: (name: string) => Promise<unknown> }, clock: { now: () => Promise<number> }, http: { fetch: (url: string) => Promise<{ ok?: boolean, text?: unknown }> } }} $
 * @returns {Promise<{ band: string, sections: string[], snapshot: unknown }>}
 */
export async function loadStatus($) {
  const env = await sessionEnv($);
  const sessionId = resolveSessionId(env);
  const now = await $.clock.now();
  const band = await statusText(env, {
    now: typeof now === "number" ? now : 0,
    fetchImpl: (url) => $.http.fetch(url),
  });
  // the snapshot belongs to this session only (currentSnapshot keys by id; failures clear it)
  const snapshot = currentSnapshot(sessionId);
  const sections = renderSections(snapshot) ?? [band];
  return { band, sections, snapshot };
}

/** Test-only reset so one case cannot reuse another's snapshot. */
export function resetStatusState() {
  resetStatusCache();
  lastStatus = null;
}

/**
 * Claude Code mod entry. Draws the AbovePrompt band, answers /mbx-status, and
 * renders the full v2 sections in a pane the command opens.
 * @param {(event: string, matcherOrHook: unknown, hook?: unknown) => unknown} on
 */
export function register(on) {
  on("session.start", async ($, e, next) => {
    await $.command.register({
      name: "mbx-status",
      description: "Show this session's AgentMBX status",
    });
    // The persistent unread indicator (T415 AC2): poll the same endpoint the band uses and
    // keep one line under the prompt current; the invalidate keeps band and pane fresh. The
    // callback closes over `$` (documented for timers). The host keeps a status line until it is
    // changed, so nothing to show must clear it with `$.ui.status(undefined)`, or the last count
    // stays forever (T658). Every tick sets it, as before, so a host-side reset is repaired.
    $.clock.every(INDICATOR_MS, async () => {
      try {
        const { snapshot } = await loadStatus($);
        const line = statusLineText(snapshot) ?? undefined;
        $.ui.status(line);
        $.ui.invalidate("ui.render");
      } catch { /* next tick */ }
    });
    return next(e);
  });

  on("command.run", { command: "mbx-status" }, async ($) => {
    try {
      const { sections } = await loadStatus($);
      // The pane is the visual surface; the printed sections are the same content, so a session
      // where mods cannot draw (headless, narrow terminal) still gets the full answer (AC3).
      try {
        const placed = await $.ui.open({ id: PANE_ID, title: "MBX", closeOnEscape: true });
        if (placed && placed.isPlaced === false) {
          $.ui.toast(`mbx: pane waiting for a wider terminal (${placed.reason ?? "narrow"}); the sections print below`);
        }
      } catch { /* pane unavailable: the printed sections below are the fallback */ }
      return { text: sections.join("\n") };
    } catch {
      return { text: "mbx: unavailable" };
    }
  });

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    try {
      if (e?.props?.hasSurvey) return next(e);
      const { Text } = $.ui.resolve(e);
      const env = await sessionEnv($);
      const now = await $.clock.now();
      await statusText(env, {
        now: typeof now === "number" ? now : 0,
        fetchImpl: (url) => $.http.fetch(url),
      });
      const sid = resolveSessionId(env);
      return Text({ children: [bandText(sid, currentSnapshot(sid))] });
    } catch {
      return next(e);
    }
  });

  on("ui.render", { component: "Pane" }, async ($, e, next) => {
    try {
      if (e.requestId !== PANE_ID) return next(e);
      const { Box, Text } = $.ui.resolve(e);
      // The pane must never show another session's snapshot either: resolve the current
      // session id and read only the snapshot stored under it (T308 AC2).
      const env = await sessionEnv($);
      const sid = resolveSessionId(env);
      const sections = renderSections(currentSnapshot(sid)) ?? ["mbx: unavailable"];
      return Box({
        flexDirection: "column",
        children: sections.map((line, i) => Text({ key: `s${i}`, children: [line] })),
      });
    } catch {
      return next(e);
    }
  });
}
