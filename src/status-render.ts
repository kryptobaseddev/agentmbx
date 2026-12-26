// T1051: the one status renderer. Every surface that names this session's persona renders it from the same
// mbx.status/v2 snapshot through these pure functions: the Claude mod band (renderStatus, bandText), the OpenCode
// sidebar (identityText) and the statusline segment the daemon writes (hudLine). A v1 body is tolerated: its counts
// sit at the top level instead of under `inbox`.
//
// The mod sandbox imports nothing and the sidebar ships as loose files, so the code between the markers below is
// inlined into both: `node scripts/sync-status-render.ts` writes it, types stripped, into plugins/claude/hooks/register.js
// and, as TypeScript, into src/status-render-source.ts (setup writes that into the sidebar's tui.ts), and
// test/status-render.test.ts fails when either copy drifts. Inside the markers: erasable types only, no template
// literals, and no names the copies already use.

// <status-render>
type StatusRecord = Record<string, unknown>;

/** The object itself, or null. */
function statusRecord(value: unknown): StatusRecord | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as StatusRecord : null;
}

/** An mbx.status/v2 (or v1) snapshot, or null for anything else. */
function statusRow(value: unknown): StatusRecord | null {
  const row = statusRecord(value);
  return row && (row.schema === "mbx.status/v2" || row.schema === "mbx.status/v1") ? row : null;
}

/** Display-safe text: control characters cannot reach a terminal or a sidebar. */
function statusClean(value: unknown, max: number): string {
  return String(value ?? "").replace(/[\u0000-\u001f\u007f-\u009f]/g, " ").trim().slice(0, max);
}

/** A count from `inbox` (v2) or the top level (v1); anything that is not a finite number is 0. */
function statusCount(row: StatusRecord, key: string): number {
  const value = (statusRecord(row.inbox) ?? row)[key];
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** The mailbox this session holds: `mailbox` when the daemon sends it (T1066), else the bound identity's name. */
function statusName(row: StatusRecord): string {
  const identity = statusRecord(row.identity);
  if (identity?.state !== "bound") return "";
  const name = typeof row.mailbox === "string" && row.mailbox.trim() ? row.mailbox : identity.name;
  return typeof name === "string" ? statusClean(name, 80) : "";
}

/** v1 carries policy at the top, v2 on harness. */
function statusPolicy(row: StatusRecord): string {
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
function statusFresh(row: StatusRecord): number {
  const inbox = statusRecord(row.inbox) ?? row;
  return typeof inbox.new === "number" ? statusCount(row, "new") : statusCount(row, "unread");
}

/**
 * The persona text every surface shows, in one of three states: bound is the mailbox name with its role;
 * unbound is "unbound: <reason>" only when the daemon says unbound; anything else, ambiguous included, is
 * "unknown". Never "unbound" for a state the daemon did not report.
 */
export function identityText(snapshot: unknown): string {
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
export function renderStatus(sessionId: string | null, snapshot: unknown): string {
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
export function bandText(sessionId: string | null, snapshot: unknown): string {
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
export function hudLine(snapshot: unknown): string {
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
