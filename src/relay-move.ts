// Owner-signed relay move (0.5.64+). The owner tells this host to move from its current relay to a relay on
// *.cleocode.dev, in one owner-signed decision message that also carries a human one-liner for older versions.
// Trust rule (LEGACY-RELAY-REPOINTER section 2.2): only this host's own owner may move it. A redirect, an unsigned field, a
// grant-carrying agent, a delegate, or another owner's key never moves a host. The target relay must already serve the
// key the owner named (no trust on first use), and the switch backs config.json up first and writes it atomically.
import { copyFileSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fingerprint } from "./crypto.ts";
import type { Envelope } from "./envelope.ts";
import type { MbxNode } from "./node.ts";
import type { MessageRow } from "./store.ts";
import { relayFor } from "./relay-client.ts";
import { parseRelayFingerprint, relayInfo, relayPin } from "./relay-v2.ts";

/** The machine-readable line in the body: "mbx-relay-move/v1 {json}". Exactly one per message. */
export const RELAY_MOVE_TAG = "mbx-relay-move/v1";
/** Hosts a move may target. Compiled in: only a code change (a new release) extends it. */
export const RELAY_MOVE_ALLOWED_SUFFIX = ".cleocode.dev";
/** A notice is valid for at most this long after it was issued. */
export const RELAY_MOVE_MAX_TTL_MS = 90 * 86_400_000;
/** At most one applied move per host in this window (a repeat to the current relay is a no-op, not a move). */
export const RELAY_MOVE_MIN_INTERVAL_MS = 86_400_000;
/** An unreachable target is retried this often until the notice expires. */
export const RELAY_MOVE_RETRY_MS = 5 * 60_000;

export interface RelayMoveNotice { v: 1; type: "relay-move"; from?: string; to: string; to_key_fp: string; reason?: string; iat: string; not_before?: string; expires: string; seq: number }

export type RelayMoveOutcome =
  | { status: "moved"; from: string | null; to: string; key_fp: string; backup: string; seq: number }
  | { status: "already"; to: string }
  | { status: "rejected"; reason: string }
  | { status: "retry"; reason: string };

const PROJECT_PATH_RE = /^\/p\/[a-z0-9][a-z0-9_-]{0,62}\/?$/;
const norm = (u: string) => u.replace(/\/+$/, "");

/** The target relay URL is https on a *.cleocode.dev host, default port, no credentials, query or fragment, path /p/<project>. */
export function relayMoveTargetError(url: string): string | null {
  let u: URL;
  try { u = new URL(url); } catch { return "target is not a URL"; }
  if (u.protocol !== "https:") return "target must use https";
  if (u.username || u.password) return "target must not carry credentials";
  if (u.port) return "target must use the default https port";
  if (u.search || u.hash) return "target must not have a query or fragment";
  const host = u.hostname.toLowerCase();
  if (!host.endsWith(RELAY_MOVE_ALLOWED_SUFFIX) || host.length <= RELAY_MOVE_ALLOWED_SUFFIX.length) return `target host ${host} is not on *${RELAY_MOVE_ALLOWED_SUFFIX}`;
  if (!PROJECT_PATH_RE.test(u.pathname)) return "target path must be /p/<project>";
  if (`${u.origin}${u.pathname}` !== url && `${u.origin}${u.pathname}/` !== url) return "target URL is not in canonical form";
  return null;
}

/** Parse and shape-check the notice line of a message body. */
export function parseRelayMove(body: string): RelayMoveNotice | { error: string } {
  const lines = body.split("\n").filter((l) => l.startsWith(RELAY_MOVE_TAG + " "));
  if (lines.length !== 1) return { error: lines.length ? "more than one relay-move line" : "no relay-move line" };
  let n: unknown;
  try { n = JSON.parse(lines[0]!.slice(RELAY_MOVE_TAG.length + 1)); } catch { return { error: "relay-move line is not JSON" }; }
  const x = n as Partial<RelayMoveNotice>;
  if (!x || typeof x !== "object" || x.v !== 1 || x.type !== "relay-move") return { error: "not a v1 relay-move notice" };
  if (typeof x.to !== "string" || typeof x.to_key_fp !== "string" || typeof x.iat !== "string" || typeof x.expires !== "string") return { error: "notice needs to, to_key_fp, iat and expires" };
  if (!Number.isSafeInteger(x.seq) || x.seq! < 1) return { error: "notice seq must be a positive integer" };
  if (x.from !== undefined && typeof x.from !== "string") return { error: "notice from must be a string" };
  if (x.reason !== undefined && (typeof x.reason !== "string" || x.reason.length > 500)) return { error: "notice reason must be a string of at most 500 characters" };
  if (x.not_before !== undefined && typeof x.not_before !== "string") return { error: "notice not_before must be a time" };
  if (!parseRelayFingerprint(x.to_key_fp)) return { error: "notice to_key_fp is not a relay key fingerprint" };
  return x as RelayMoveNotice;
}

/** Build the notice body: a human paragraph for older versions and the machine line. The owner signs the whole message. */
export function relayMoveBody(n: RelayMoveNotice): string {
  const fp = parseRelayFingerprint(n.to_key_fp)!;
  return [
    `Owner relay move: this host should move${n.from ? ` from ${n.from}` : ""} to ${n.to} (relay key ${fp}).`,
    n.reason ? `Reason: ${n.reason}` : "",
    "AgentMBX 0.5.64 and later apply this automatically after checking the owner signature and the relay key.",
    "On an older version, run on this host:",
    `  agentmbx relay set ${n.to} --key ${fp}`,
    "  then restart the daemon (macOS: launchctl kickstart -k gui/$(id -u)/com.agentmbx.daemon), then: agentmbx update",
    `Valid until ${n.expires}.`,
    "",
    `${RELAY_MOVE_TAG} ${JSON.stringify(n)}`,
  ].filter((l, i) => l !== "" || i === 7).join("\n");
}

/**
 * Owner checks, all required: a decision message, signed directly by the owner (not a session grant, not a delegate),
 * by this host's own owner key, and the sending host's signature and current pairing verify (node.authorityFor).
 */
export function relayMoveAuthorityError(node: MbxNode, m: MessageRow): string | null {
  if (m.kind !== "decision") return "a relay move must be a decision message";
  let e: Envelope;
  try { e = JSON.parse(m.envelope) as Envelope; } catch { return "stored envelope is not readable"; }
  const a = e.authority;
  if (!a || a.owner_sig === undefined) return "not signed by the owner directly (a grant, a delegate or no authority never moves a host)";
  if (!node.ownerPub) return "this host has no owner key, so it cannot check an owner signature";
  if (a.owner_fp !== fingerprint(node.ownerPub)) return `signed by owner key ${a.owner_fp}, not this host's owner ${fingerprint(node.ownerPub)}`;
  const check = node.authorityFor(m);
  if (!check || !check.ok) return `owner authority does not verify: ${check && !check.ok ? check.reason : "no authority"}`;
  if (check.grant_id !== "direct") return "not signed by the owner directly";
  return null;
}

const seenKey = (id: string) => `relay-move-seen:${id}`;
const retryKey = (id: string) => `relay-move-retry:${id}`;

/** Evaluate one message and, when every check passes, switch this host's relay. Never throws for a bad notice. */
export async function applyRelayMove(node: MbxNode, m: MessageRow, o: { now?: number; f?: typeof fetch; env?: NodeJS.ProcessEnv } = {}): Promise<RelayMoveOutcome> {
  const now = o.now ?? Date.now(), f = o.f ?? fetch, env = o.env ?? process.env;
  const authErr = relayMoveAuthorityError(node, m);
  if (authErr) return { status: "rejected", reason: authErr };
  const n = parseRelayMove(m.body);
  if ("error" in n) return { status: "rejected", reason: n.error };
  const targetErr = relayMoveTargetError(n.to);
  if (targetErr) return { status: "rejected", reason: targetErr };
  const iat = Date.parse(n.iat), exp = Date.parse(n.expires), nbf = n.not_before ? Date.parse(n.not_before) : iat;
  if (!Number.isFinite(iat) || !Number.isFinite(exp) || !Number.isFinite(nbf)) return { status: "rejected", reason: "notice times are not valid ISO times" };
  if (exp <= now) return { status: "rejected", reason: "notice expired" };
  if (exp - iat > RELAY_MOVE_MAX_TTL_MS) return { status: "rejected", reason: "notice is valid for more than 90 days" };
  if (iat > now + 300_000) return { status: "rejected", reason: "notice is issued in the future" };
  if (nbf > now) return { status: "retry", reason: "notice is not valid yet" };
  const target = norm(n.to), current = relayFor(node), wantFp = parseRelayFingerprint(n.to_key_fp)!;
  // Idempotent: already on the target with the named key pinned. A repeat (or a re-send) changes nothing.
  const pinnedTarget = node.store.get(`relay-key:${n.to}`) ?? node.store.get(`relay-key:${target}`);
  if (current && norm(current) === target && pinnedTarget && fingerprint(pinnedTarget) === wantFp) return { status: "already", to: target };
  if (env.MBX_RELAY_URL) return { status: "rejected", reason: "MBX_RELAY_URL overrides config.json on this host; unset it before a move can apply" };
  if (n.from && (!current || norm(n.from) !== norm(current))) return { status: "rejected", reason: `notice moves from ${n.from}, but this host uses ${current ?? "no relay"}` };
  const lastSeq = Number(node.store.get("relay-move-seq") ?? 0);
  if (n.seq <= lastSeq) return { status: "rejected", reason: `notice seq ${n.seq} is not newer than the last applied ${lastSeq}` };
  const lastAt = Number(node.store.get("relay-move-last-at") ?? 0);
  if (lastAt && now - lastAt < RELAY_MOVE_MIN_INTERVAL_MS) return { status: "retry", reason: "a relay move was applied less than 24 h ago" };
  // No trust on first use: the target must serve exactly the key the owner named, right now.
  const info = await relayInfo(target, f).catch(() => null);
  if (!info) return { status: "retry", reason: `target relay ${target} is unreachable` };
  const served = fingerprint(info.relay_pubkey);
  if (served !== wantFp) return { status: "rejected", reason: `target relay serves key ${served}, not the owner-named ${wantFp}` };
  const pin = await relayPin(node, target, wantFp, f);
  if (!pin.ok || fingerprint(node.store.get(`relay-key:${target}`) ?? "") !== wantFp)
    return { status: "rejected", reason: `could not pin the target key: ${pin.message}` };
  node.store.set(`relay-key-src:${target}`, "owner-move");
  // Back up, then write atomically (temp file + rename), then switch the running daemon (relayFor reads node.config).
  const cfg = join(node.home, "config.json");
  const stamp = new Date(now).toISOString().replace(/[:.]/g, "-");
  const backup = `${cfg}.bak-pre-move-${stamp}`;
  const raw = readFileSync(cfg, "utf8");
  const c = JSON.parse(raw) as { relay?: string };
  copyFileSync(cfg, backup);
  const tmp = `${cfg}.tmp-move-${process.pid}`;
  writeFileSync(tmp, JSON.stringify({ ...c, relay: target }, null, 2) + "\n", { mode: 0o600 });
  renameSync(tmp, cfg);
  (node.config as { relay?: string }).relay = target;
  node.store.set("relay-move-seq", String(n.seq));
  node.store.set("relay-move-last-at", String(now));
  const record = { from: current, to: target, key_fp: wantFp, msg: m.id, seq: n.seq, reason: n.reason ?? null, at: new Date(now).toISOString(), backup };
  node.store.set("relay-moved", JSON.stringify(record));
  node.store.audit("relay.moved", record);
  return { status: "moved", from: current, to: target, key_fp: wantFp, backup, seq: n.seq };
}

/** The last applied move, for doctor and status. */
export function lastRelayMove(node: MbxNode): { from: string | null; to: string; key_fp: string; msg: string; seq: number; at: string; backup: string } | null {
  try { return JSON.parse(node.store.get("relay-moved") ?? "null"); } catch { return null; }
}

/** The notices a pass looks at. T1060: kind='decision' stays a literal, so the partial index messages_decision serves it. */
export const RELAY_MOVE_ROWS_SQL = `SELECT m.* FROM messages m WHERE m.kind='decision' AND instr(m.body, ?) > 0
    AND (m.origin <> 'local' OR EXISTS (SELECT 1 FROM deliveries d WHERE d.msg_id=m.id))
    AND NOT EXISTS (SELECT 1 FROM kv WHERE kv.k = 'relay-move-seen:' || m.id) ORDER BY m.ts LIMIT 50`;

/**
 * The daemon pass: look at decision messages that carry the relay-move tag, arrived from another host (a broadcast stored
 * here with no live mailbox still counts) or were delivered to a mailbox here (a notice this host only sent never moves
 * it), and were not handled yet (handled notices are excluded in the query, so they never fill the 50-row window). Each one is decided
 * once (moved, already, rejected) and audited; an unreachable or not-yet-valid notice is retried every 5 minutes.
 */
export async function relayMovePass(node: MbxNode, o: { now?: number; f?: typeof fetch; env?: NodeJS.ProcessEnv } = {}): Promise<RelayMoveOutcome[]> {
  const now = o.now ?? Date.now();
  const rows = node.store.db.prepare(RELAY_MOVE_ROWS_SQL).all(RELAY_MOVE_TAG + " ") as unknown as MessageRow[];
  const out: RelayMoveOutcome[] = [];
  for (const m of rows) {
    if (node.store.get(seenKey(m.id)) !== undefined) continue;
    const retryAt = Number(node.store.get(retryKey(m.id)) ?? 0);
    if (retryAt && retryAt > now) continue;
    const r = await applyRelayMove(node, m, o);
    out.push(r);
    if (r.status === "retry") { node.store.set(retryKey(m.id), String(now + RELAY_MOVE_RETRY_MS)); continue; }
    node.store.set(seenKey(m.id), r.status);
    node.store.db.prepare("DELETE FROM kv WHERE k=?").run(retryKey(m.id));
    if (r.status === "rejected") node.store.audit("relay.move_rejected", { msg: m.id, from: m.from_addr, reason: r.reason });
  }
  return out;
}
