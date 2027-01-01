// T1187: `agentmbx host fresh-identity` gives a copied computer its own name and keys (design: host-identity-design, step 1).
// It is not a rotation: the old key signs nothing and no relay, peer or Nexus is told. The computer that keeps the old key
// notices nothing. Mail signed by the old key is not this computer's own any more, so the key does not go to retired-keys.json.
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { generateEncKeyPair } from "./body-encryption.ts";
import { fingerprint, generateKeyPair, type KeyPair } from "./crypto.ts";
import { NAME_RE } from "./envelope.ts";
import { KEEP_SHARED_KEY, markSharedKey, recordComputer } from "./host-copy.ts";
import { commitIdentityChange, IDENTITY_STATE, NEXT_DIR, withStoreAlone, writePrivate } from "./identity-change.ts";
import { identityLeaseStatus, inspectLeaseProcesses, type IdentityLease } from "./identity-leases.ts";
import { finishRotation } from "./key-rotation.ts";
import { MbxNode } from "./node.ts";
import { policySummary, policyUnexpired, storedPolicies } from "./policy.ts";
import { privatePath } from "./private-files.ts";

interface Manifest { v: 1; kind: "before-fresh-identity" | "before-undo"; host: string; key_fp: string; created_at: string }
export interface FreshIdentityPlan {
  from: string; to: string; key_fp: string; mailboxes: string[]; peers: string[]; live: string[];
  queued: number; quarantined: number; policies: string[]; leads: { agent: string; project: string }[];
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(path, "utf8")) as T;
const MANIFEST = "manifest.json";

function assertInitialized(home: string): void {
  for (const f of ["config.json", "host.key", "enc.key", "mbx.db"]) if (!existsSync(join(home, f))) throw new Error(`this computer has no AgentMBX identity in ${home} yet. Run: agentmbx setup`);
}

/** Mailboxes a session holds now. One whose process cannot be read counts as held. */
function liveLeases(db: DatabaseSync): string[] {
  const rows = db.prepare("SELECT * FROM identity_leases WHERE released_at IS NULL ORDER BY name").all() as unknown as IdentityLease[];
  const seen = inspectLeaseProcesses(rows.map((r) => r.holder_pid)), now = Date.now();
  return rows.filter((r) => identityLeaseStatus(r, now, seen.get(r.holder_pid) ?? { alive: null, start: null }).state !== "expired").map((r) => r.name);
}
function refuseLive(live: string[]): void {
  if (live.length) throw new Error(`agent sessions still hold ${live.join(", ")}, and this command never ends them. End those sessions, then try again`);
}

function plan(home: string, to: string, db: DatabaseSync): FreshIdentityPlan {
  const from = readJson<{ host: string }>(join(home, "config.json")).host;
  if (!NAME_RE.test(to)) throw new Error(`invalid host name "${to}" (use a-z, 0-9, -)`);
  if (to === from) throw new Error(`this computer is already called ${from}. Choose another name: the other computer keeps this one`);
  if (db.prepare("SELECT 1 FROM peers WHERE host=?1 UNION SELECT 1 FROM agents WHERE host=?1").get(to)) throw new Error(`${to} is the name of another computer this one knows. Choose another name`);
  const names = (sql: string, ...args: string[]) => (db.prepare(sql).all(...args) as { n: string }[]).map((r) => r.n);
  const count = (table: string) => (db.prepare(`SELECT count(*) n FROM ${table}`).get() as { n: number }).n;
  const leads = (db.prepare(`SELECT project, record FROM project_leads WHERE revocation IS NULL UNION ALL SELECT key, record FROM lead_seats s
    WHERE kind='appointment' AND epoch=(SELECT max(epoch) FROM lead_seats x WHERE x.key=s.key)`).all() as { project: string; record: string }[]).flatMap((r) => {
    try { const l = JSON.parse(r.record) as { agent: string; host: string; exp: string }; return l.host === from && Date.parse(l.exp) > Date.now() ? [{ agent: l.agent, project: r.project }] : []; }
    catch { return []; }
  });
  return { from, to, key_fp: fingerprint(readJson<KeyPair>(join(home, "host.key")).publicKey), live: liveLeases(db), leads,
    mailboxes: names(`SELECT name n FROM agents WHERE host=? UNION SELECT name FROM identities UNION SELECT slot FROM project_mailboxes`, from)
      .filter((n) => !db.prepare("SELECT 1 FROM kv WHERE k IN ('retired:'||?1,'inbox-closed:'||?1)").get(n)),
    peers: names("SELECT host n FROM peers WHERE state='approved' ORDER BY host"), queued: count("outbox"), quarantined: count("relay_quarantine"),
    policies: storedPolicies(db).valid.filter((p) => p.currentOwner && !p.revoked && policyUnexpired(p.rec.exp) && [...p.rec.to.hosts, ...p.rec.from.hosts].includes(from))
      .map((p) => `${p.rec.id.slice(-6)}: ${policySummary(p.rec)}`) };
}

/** What `host fresh-identity --host <to>` would do. Reads only. */
export function planFreshIdentity(home: string, to: string): FreshIdentityPlan {
  assertInitialized(home);
  const db = new DatabaseSync(join(home, "mbx.db"), { readOnly: true });
  try { return plan(home, to, db); } finally { db.close(); }
}

export function describePlan(p: FreshIdentityPlan): string[] {
  return [
    `name: ${p.from} -> ${p.to}, with a new host key and a new encryption key. The computer that keeps ${p.from} (key ${p.key_fp}) is not touched or told.`,
    "set aside, kept only in the backup: key rotations and retired keys, the sign-in to the cloud and to Cleo Nexus, the relay grant, agent keys and agent leases, and the relay state of the old key.",
    `${p.mailboxes.length} mailboxes and all stored mail stay. Old mail from this computer is shown as unverified.`,
    ...(p.queued ? [`${p.queued} queued outgoing deliveries are not sent, because the old key signed them. Send those messages again afterwards.`] : []),
    ...(p.quarantined ? [`${p.quarantined} quarantined relay items stay only in the backup.`] : []),
    `Replies to @${p.from} in old threads reach the other computer or fail.`,
    ...p.policies.map((x) => `the owner must sign again, it names ${p.from}: policy ${x}`),
    ...p.leads.map((l) => `the owner must sign again, it names ${p.from}: agentmbx lead set ${l.agent} --project ${l.project}`),
  ];
}

export function nextSteps(p: FreshIdentityPlan): string[] {
  return ["start the daemon: agentmbx daemon install", ...(p.peers.length ? [`pair again with: ${p.peers.join(", ")}`] : []),
    "if the owner certified this computer as a device, certify it again: agentmbx owner add-device <host>",
    "then link Cleo Nexus again: cleo login. This computer needs its own CLEO device id before that."];
}

function makePrivate(path: string): void {
  const dir = lstatSync(path).isDirectory();
  privatePath(path, dir ? 0o700 : 0o600, false, false);
  if (dir) for (const f of readdirSync(path)) makePrivate(join(path, f));
}
/** Copy the identity files of `from` (without the store) and make the copies private. A symlink is refused. */
function copyIdentity(from: string, to: string): void {
  for (const f of IDENTITY_STATE) if (f !== "mbx.db" && existsSync(join(from, f))) { cpSync(join(from, f), join(to, f), { recursive: true }); makePrivate(join(to, f)); }
}

function backup(home: string, store: DatabaseSync, kind: Manifest["kind"]): string {
  const at = new Date().toISOString(), dir = join(home, `identity-backup-${at.replace(/[:.]/g, "-")}`);
  mkdirSync(dir, { mode: 0o700 });
  copyIdentity(home, dir);
  store.prepare("VACUUM INTO ?").run(join(dir, "mbx.db"));
  makePrivate(join(dir, "mbx.db"));
  writePrivate(join(dir, MANIFEST), { v: 1, kind, host: readJson<{ host: string }>(join(home, "config.json")).host,
    key_fp: fingerprint(readJson<KeyPair>(join(home, "host.key")).publicKey), created_at: at } satisfies Manifest);
  return dir;
}

function emptyNext(home: string): string {
  const next = join(home, NEXT_DIR);
  rmSync(next, { recursive: true, force: true }); // a try that never reached its journal
  mkdirSync(next, { mode: 0o700 });
  return next;
}

/** Move this host's own rows to the new name and drop what the old key signed or was known by. Signed records stay as they are. */
function rewriteStore(node: MbxNode, from: string): void {
  const db = node.store.db, to = node.host;
  node.store.tx(() => {
    db.prepare("UPDATE agents SET host=? WHERE host=?").run(to, from);
    db.prepare("UPDATE project_mailboxes SET home_host=? WHERE home_host=?").run(to, from);
    // What a session has read from outside stays known under the new name.
    db.prepare("UPDATE session_exposures SET host=?1, record=CASE WHEN json_valid(record) THEN json_set(record,'$.host',?1) ELSE record END WHERE host=?2").run(to, from);
    db.prepare("UPDATE nexus_mail SET our_name=? WHERE our_name IS NULL").run(from);
    for (const t of ["outbox", "receipt_outbox", "relay_receipt_wire", "relay_wire", "relay_sent", "relay_position", "relay_quarantine"]) db.exec(`DELETE FROM ${t}`);
    // Kept: the relay's own key and moves, what peers' keys were, read depth, and the owner's no to Nexus mail.
    db.exec(`DELETE FROM kv WHERE (k GLOB 'relay-*' AND NOT (k GLOB 'relay-key*' OR k GLOB 'relay-move*' OR k GLOB 'relay-depth:*' OR k GLOB 'relay-enc-newest:*' OR k GLOB 'relay-enc-rejected:*'))
      OR (k GLOB 'nexus.*' AND k NOT IN ('nexus.mail-off','nexus.mail-asks')) OR k IN ('relay.last_pull_at','sync.link','sync.state','fleet.cache')`);
    node.store.audit("host.fresh_identity", { from, to, key: fingerprint(node.key.publicKey) });
  });
}

/** Give this home its own name and keys. All or nothing, also across a crash. */
export function freshIdentity(home: string, to: string): { plan: FreshIdentityPlan; backup: string; key_fp: string } {
  assertInitialized(home);
  return withStoreAlone(home, (store) => {
    finishRotation(home);
    const p = plan(home, to, store);
    refuseLive(p.live);
    const dir = backup(home, store, "before-fresh-identity"), next = emptyNext(home);
    const { relay_grant: _old, ...config } = readJson<Record<string, unknown>>(join(home, "config.json")); // the grant names the old key
    writePrivate(join(next, "config.json"), { ...config, host: to });
    writePrivate(join(next, "host.key"), generateKeyPair());
    writePrivate(join(next, "enc.key"), generateEncKeyPair());
    recordComputer(next);
    copyFileSync(join(dir, "mbx.db"), join(next, "mbx.db"));
    const node = new MbxNode(next), key_fp = fingerprint(node.key.publicKey);
    try {
      rewriteStore(node, p.from);
      const lost = node.route(p.mailboxes.map((n) => `${n}@${to}`)).targets.filter((t) => t.unknown || t.host).map((t) => t.to);
      if (lost.length) throw new Error(`these mailboxes could not receive mail afterwards: ${lost.join(", ")}. Nothing was changed`);
    } finally { node.close(); }
    commitIdentityChange(home, store);
    return { plan: p, backup: dir, key_fp };
  });
}

function readBackup(dir: string): Manifest {
  let m: Manifest | null = null;
  try { m = readJson<Manifest>(join(dir, MANIFEST)); } catch { /* refused below */ }
  if (m?.v !== 1 || !["before-fresh-identity", "before-undo"].includes(m.kind) || ["config.json", "host.key", "enc.key", "mbx.db"].some((f) => !existsSync(join(dir, f)))
    || fingerprint(readJson<KeyPair>(join(dir, "host.key")).publicKey) !== m.key_fp || readJson<{ host: string }>(join(dir, "config.json")).host !== m.host)
    throw new Error(`${dir} is not a complete backup of agentmbx host fresh-identity`);
  return m;
}

export function describeUndo(home: string, backupDir: string): string[] {
  assertInitialized(home);
  const m = readBackup(resolve(backupDir));
  return [`restores the name ${m.host}, its keys (${m.key_fp}) and the mail store of ${m.created_at}. Mail since then stays only in a new backup.`,
    ...(m.kind === "before-fresh-identity" ? [`WARNING: that key is shared with another computer. The daemon will not start with it unless the owner runs: ${KEEP_SHARED_KEY}`] : [])];
}

/** Put a backup back. The present state is backed up first, so an undo can be undone. */
export function undoFreshIdentity(home: string, backupDir: string): { host: string; backup: string } {
  assertInitialized(home);
  const from = resolve(backupDir), m = readBackup(from);
  return withStoreAlone(home, (store) => {
    refuseLive(liveLeases(store));
    if (fingerprint(readJson<KeyPair>(join(home, "host.key")).publicKey) === m.key_fp) throw new Error(`this computer already has the key ${m.key_fp}; nothing to undo`);
    const dir = backup(home, store, "before-undo"), next = emptyNext(home);
    copyIdentity(from, next);
    copyFileSync(join(from, "mbx.db"), join(next, "mbx.db"));
    if (m.kind === "before-fresh-identity") markSharedKey(next);
    const node = new MbxNode(next);
    try { node.store.audit("host.identity_restored", { host: m.host, key: m.key_fp, backup: from }); } finally { node.close(); }
    commitIdentityChange(home, store);
    return { host: m.host, backup: dir };
  });
}
