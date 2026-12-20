// T927: the holder retires its own old backlog with a reversible archive (not an ack, not retention). Archived copies never
// wake, notify or count, but stay in search, thread, read and inbox --all; undo restores exactly one batch. Counts split
// into the last 24 hours and older, and needs-reply splits pending from resolved (answered later) and expired (past reply_by).
import { sendLeased } from "./helpers/leased-send.ts";
import { bindWakeLease, delegateWake } from "./helpers/wake-lease.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { hudStatus } from "../src/hud.ts";
import { dispatchWakes } from "../src/wake.ts";
import { loadSyncSnapshot } from "../src/sync-daemon.ts";
import { escalateUnheldMail } from "../src/stranded.ts";
import { buildRoster } from "../src/roster.ts";
import { mailboxActivity } from "../src/identity-cleanup.ts";
import { opencodeHostSeams } from "../src/opencode-provider.ts";
import { completeOpencodeWake, resetOpencodeWakeQueue, waitForOpencodeWake } from "../src/opencode-wake-queue.ts";

const DAY = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString();

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "mbx-t927-"));
  const n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  for (const agent of ["reader", "sender"]) n.registerAgent(agent, {});
  /** Mail sent and received `ageDays` ago (backdated in the store, as old backlog would be). */
  const old = (ageDays: number, subject = "archive backlog", needs_reply = false) => {
    const id = sendLeased(n, { from: "sender", to: ["reader"], subject, body: "archive body", kind: "request", needs_reply }).envelope.id;
    n.store.db.prepare("UPDATE messages SET ts=?, received_at=? WHERE id=?").run(iso(Date.now() - ageDays * DAY), iso(Date.now() - ageDays * DAY), id);
    return id;
  };
  const state = (id: string) => (n.store.db.prepare("SELECT state FROM deliveries WHERE msg_id=? AND agent='reader'").get(id) as { state: string }).state;
  return { n, home, old, state };
}

test("preview changes nothing; archive retires only the holder's older copies; undo restores exactly that batch", t => {
  const { n, old, state } = fixture(t);
  const ancient = [old(30), old(20, "archive backlog", true)], recent = old(5), fresh = old(0);
  n.markRead([{ id: ancient[0] }], "reader", { mode: "metadata" });
  const before = () => n.store.db.prepare("SELECT msg_id, agent, state, note FROM deliveries ORDER BY msg_id").all();
  const snapshot = before();
  const cutoff10 = iso(Date.now() - 10 * DAY), cutoff2 = iso(Date.now() - 2 * DAY);

  const p = n.store.archivePreview("reader", cutoff10);
  assert.deepEqual({ ...p, sample: [...p.sample].sort() }, { total: 2, unread: 1, read: 1, needs_reply: 1, sample: [...ancient].sort() });
  assert.deepEqual(before(), snapshot, "preview changed nothing");
  assert.equal(n.store.db.prepare("SELECT count(*) n FROM delivery_archive").get()!.n, 0);
  assert.deepEqual(n.ageSplit("reader"), { last_24h: 1, older: 3 });

  const a = n.store.archive("reader", cutoff10);
  assert.equal(a.count, 2);
  assert.match(a.batch, /^arc_[0-9a-f]{16}$/);
  const b = n.store.archive("reader", cutoff2);
  assert.equal(b.count, 1, "a second batch takes only what is not archived yet");
  assert.deepEqual(before(), snapshot, "archive is not an ack: every delivery state and note is unchanged");
  assert.equal(n.store.archive("sender", cutoff2).count, 0, "another mailbox's copies are never taken");

  // Not counted, not listed by default; still listed with --all, searchable, readable and in its thread.
  assert.deepEqual([n.unreadCount("reader"), n.newCount("reader"), n.importedCount("reader")], [1, 1, 0]);
  assert.deepEqual(n.ageSplit("reader"), { last_24h: 1, older: 0 });
  assert.deepEqual(n.needsReplySplit("reader"), { pending: 0, resolved: 0, expired: 0 });
  const snap = hudStatus(n, { agent: "reader", state: "bound", resolvedBy: "session_id" });
  assert.deepEqual([snap.unread, snap.new, snap.read, snap.forwarded ?? 0], [1, 1, 0, 0]);
  assert.deepEqual(n.inbox("reader").map(m => m.id), [fresh]);
  assert.equal(n.inbox("reader", { all: true }).length, 4);
  assert.deepEqual(n.inbox("reader", { needsReply: true }), []);
  assert.deepEqual(n.search("archive", 20, "reader").map(m => m.id).sort(), [...ancient, recent, fresh].sort(), "search still finds archived mail");
  assert.equal(n.read(ancient[1], "reader").id, ancient[1]);
  assert.deepEqual(n.thread(n.read(recent, "reader").thread, "reader").map(m => m.id), [recent]);

  // New mail after the cutoff is never archived, even when it arrives later.
  const later = old(0);
  assert.deepEqual(n.inbox("reader").map(m => m.id).sort(), [fresh, later].sort());

  assert.equal(n.store.unarchive("sender", b.batch), 0, "only the holder can undo its batch");
  assert.equal(n.store.unarchive("reader", b.batch), 1);
  assert.deepEqual(n.inbox("reader").map(m => m.id).sort(), [recent, fresh, later].sort(), "undo restored exactly batch b");
  assert.equal(n.store.unarchive("reader", a.batch), 2);
  assert.equal(n.inbox("reader").length, 5);
  assert.deepEqual([state(ancient[0]), state(ancient[1])], ["read", "delivered"]);
  assert.deepEqual(n.store.db.prepare("SELECT event FROM audit WHERE event LIKE 'mailbox.%archived' ORDER BY rowid").all().map(r => r.event),
    ["mailbox.archived", "mailbox.archived", "mailbox.archived", "mailbox.unarchived", "mailbox.unarchived"]);
});

test("needs-reply splits pending from resolved (a later reply in the thread) and expired (past reply_by)", t => {
  const { n } = fixture(t);
  const ask = (subject: string, metadata?: Record<string, unknown>) =>
    n.send({ from: "sender", to: ["reader"], subject, body: "b", kind: "request", needs_reply: true, metadata }).envelope;
  const pending = ask("pending"), answered = ask("answered"), expired = ask("expired", { reply_by: iso(Date.now() - DAY) });
  const future = ask("not yet due", { reply_by: iso(Date.now() + DAY) });
  n.send({ from: "reader", to: ["sender"], subject: "Re: answered", body: "done", kind: "reply", reply_to: answered.id, thread: answered.thread });
  assert.deepEqual(n.needsReplySplit("reader"), { pending: 2, resolved: 1, expired: 1 });
  assert.deepEqual(n.inbox("reader", { needsReply: true }).map(m => m.id).sort(), [pending.id, future.id].sort());
  assert.ok(n.inbox("reader").some(m => m.id === expired.id), "expired and resolved requests stay in the inbox");
});

test("archived mail never wakes a session; live mail still does", async t => {
  const { n, old, state } = fixture(t);
  const real = opencodeHostSeams.args, prevDesk = process.env.MBX_NO_DESKTOP;
  opencodeHostSeams.args = (pids) => new Map(pids.map(p => [p, ["/Users/x/.opencode/bin/opencode", "serve", "--stdio", "--port", "0"]]));
  process.env.MBX_NO_DESKTOP = "1";
  t.after(() => { opencodeHostSeams.args = real; if (prevDesk === undefined) delete process.env.MBX_NO_DESKTOP; else process.env.MBX_NO_DESKTOP = prevDesk; resetOpencodeWakeQueue(); });
  const backlog = [old(3), old(4)];
  n.store.archive("reader", iso(Date.now() - DAY));
  n.bindSession({ agent: "reader", cli: "opencode", session_id: "ses_t927", pid: process.pid });
  delegateWake(n, "reader");
  const attempts = () => (n.store.db.prepare("SELECT count(*) n FROM audit WHERE event='wake.attempt'").get() as { n: number }).n;
  assert.deepEqual(await dispatchWakes(n), [], "archived backlog alone wakes nobody");
  assert.equal(attempts(), 0);
  assert.deepEqual(backlog.map(state), ["delivered", "delivered"]);
  const fresh = sendLeased(n, { from: "sender", to: ["reader"], subject: "live", body: "b", kind: "request" }).envelope.id;
  const poll = waitForOpencodeWake("ses_t927", process.pid, 2_000);
  const dispatched = dispatchWakes(n);
  const text = await poll;
  assert.ok(text?.includes(fresh), "live work still wakes");
  for (const id of backlog) assert.equal(text!.includes(id), false, "no archived id is announced");
  completeOpencodeWake("ses_t927", "msg_plugin");
  await dispatched;
  assert.deepEqual(backlog.map(state), ["delivered", "delivered"]);
});

test("CLI: archive under the holder's lease (preview, archive, undo); hooks and status split counts by age", async t => {
  const { n, home, old } = fixture(t);
  const client = new Client({ name: "claude", version: "test" });
  t.after(async () => { await client.close(); });
  const bin = resolve("bin/agentmbx.js");
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"],
    env: { ...process.env, MBX_HOME: home, MBX_AGENT: "reader", MBX_CLI: "claude", MBX_NO_DESKTOP: "1", AGENTMBX_DEV: "1" } as Record<string, string> }));
  await client.callTool({ name: "mbx_whoami", arguments: {} });
  const env = { ...process.env, MBX_HOME: home, MBX_AGENT: "", MBX_DEBUG: "", AGENTMBX_DEV: "1", MBX_NO_DESKTOP: "1" };
  const cli = (...args: string[]) => spawnSync(process.execPath, [bin, ...args], { encoding: "utf8", input: "", env, timeout: 20_000 });
  const sid = "t927-hook-session";
  const hook = (event: string, input: Record<string, unknown> = {}) => spawnSync(process.execPath, [bin, "hook", event, "--cli", "claude"],
    { input: JSON.stringify({ session_id: sid, cwd: process.cwd(), ...input }), encoding: "utf8", timeout: 10_000, env: { ...env, MBX_AGENT: "unrelated" } });
  assert.equal(hook("prompt", { prompt: "hello" }).status, 0);
  const backlog = [old(9), old(8)], fresh = old(0);

  const start = hook("session-start", { source: "resume" });
  assert.match(start.stdout, /3 unread · 1 from the last 24h, 2 older/);
  const status = cli("status", "--cli", "claude", "--session", sid, "--json");
  assert.equal(status.status, 0, status.stderr);
  const s = JSON.parse(status.stdout);
  assert.deepEqual([s.unread, s.unread_last_24h, s.unread_older], [3, 1, 2]);
  const inbox = cli("inbox", "--as", "reader");
  assert.match(inbox.stderr, /3 unacked: 1 in the last 24h, 2 older/);
  const mcpInbox = await client.callTool({ name: "mbx_inbox", arguments: {} });
  assert.match((mcpInbox.content as { text: string }[])[0].text, /3 unacked: 1 in the last 24h, 2 older/);

  const cutoff = iso(Date.now() - DAY);
  const preview = cli("archive", "--as", "reader", "--before", cutoff, "--preview");
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /would archive 2 message\(s\) for reader .*: 2 unread, 0 read, 0 needs reply/);
  for (const id of backlog) assert.ok(preview.stdout.includes(id), "sample ids are listed");
  assert.equal(n.store.db.prepare("SELECT count(*) n FROM delivery_archive").get()!.n, 0, "preview archived nothing");

  assert.notEqual(cli("archive", "--as", "sender", "--before", cutoff).status, 0, "no lease for sender: refused");
  assert.equal(cli("archive", "--as", "reader", "--before", iso(Date.now() + DAY)).status, 2, "a future cutoff is refused");
  const done = cli("archive", "--as", "reader", "--before", cutoff, "--json");
  assert.equal(done.status, 0, done.stderr);
  const r = JSON.parse(done.stdout);
  assert.equal(r.count, 2);

  const after = hook("session-start", { source: "resume" });
  assert.match(after.stdout, /\[mbx\] 1 unread/);
  assert.doesNotMatch(after.stdout, /older/);
  const quiet = hook("prompt", { prompt: "anything?" });
  assert.equal(quiet.status, 0, quiet.stderr);
  const search = cli("search", "archive", "--as", "reader", "--json");
  assert.deepEqual(JSON.parse(search.stdout).map((h: { id: string }) => h.id).sort(), [...backlog, fresh].sort());
  assert.deepEqual(n.inbox("reader").map(m => m.id), [fresh]);

  assert.equal(cli("archive", "--undo", "arc_nosuchbatch0000", "--as", "reader").status, 4);
  const undo = cli("archive", "--undo", r.batch, "--as", "reader");
  assert.equal(undo.status, 0, undo.stderr);
  assert.match(undo.stdout, /restored 2 message\(s\)/);
  assert.equal(n.inbox("reader").length, 3);
});

test("review: the sync snapshot's unread count leaves with an archive and returns with its undo", t => {
  const { n, old } = fixture(t);
  old(3);
  const unread = () => loadSyncSnapshot(n, { contractAllowsProjectPaths: false }).agents.find(a => a.name === "reader")!.unread;
  const live = () => n.inbox("reader").length;
  assert.deepEqual([live(), unread()], [1, 1]);
  const { batch } = n.store.archive("reader", iso(Date.now() - DAY));
  assert.deepEqual([live(), unread()], [0, 0]);
  n.store.unarchive("reader", batch);
  assert.deepEqual([live(), unread()], [1, 1]);
});

test("review: archived urgent mail in an unheld mailbox is never escalated", t => {
  const { n, old } = fixture(t);
  const id = old(3, "urgent backlog", true);
  const { batch } = n.store.archive("reader", iso(Date.now() - DAY));
  assert.deepEqual(escalateUnheldMail(n), [], "archived: no escalation");
  n.store.unarchive("reader", batch);
  assert.deepEqual(escalateUnheldMail(n).map(e => [e.id, e.mailbox]), [[id, "reader"]], "restored: it escalates as before");
});

test("review: a rename onto a mailbox that has its own copy never archives that copy", t => {
  const { n } = fixture(t);
  for (const agent of ["before", "after"]) n.registerAgent(agent, {});
  const id = sendLeased(n, { from: "sender", to: ["before", "after"], subject: "both", body: "b", kind: "request" }).envelope.id;
  n.store.db.prepare("UPDATE messages SET ts=?, received_at=? WHERE id=?").run(iso(Date.now() - 3 * DAY), iso(Date.now() - 3 * DAY), id);
  n.bindSession({ agent: "before", cli: "claude", session_id: "t927-rename", pid: process.pid });
  assert.equal(n.store.archive("before", iso(Date.now() - DAY)).count, 1);
  assert.equal(n.inbox("after").length, 1);
  n.addAlias("before", "after", process.pid);
  assert.deepEqual(n.inbox("after").map(m => m.id), [id], "the destination's own live copy survives the merge");
  assert.equal(n.store.db.prepare("SELECT count(*) n FROM delivery_archive WHERE msg_id=?").get(id)!.n, 0);
});

test("review: an archived untaken wake is not a stuck session, and mailbox stats count it apart", t => {
  const { n, old } = fixture(t);
  const id = old(3);
  n.store.db.prepare("UPDATE deliveries SET state='notified', note='untaken' WHERE msg_id=? AND agent='reader'").run(id);
  bindWakeLease(n, { agent: "reader", cli: "claude", session_id: "t927-roster", pid: process.pid });
  const reason = () => buildRoster(n, { all: true, ask: "*" }).agents.find(a => a.name === "reader")?.reason ?? "";
  assert.match(reason(), /untaken/, "control: the live untaken wake is reported");
  const { batch } = n.store.archive("reader", iso(Date.now() - DAY));
  assert.doesNotMatch(reason(), /untaken|stuck/);
  const { stats } = mailboxActivity(n, "reader");
  assert.deepEqual([stats.unread, stats.unacked, stats.total], [0, 1, 1], "unread is actionable; unacked and total keep cleanup safety");
  n.store.unarchive("reader", batch);
  assert.match(reason(), /untaken/, "undo restores the untaken signal");
  assert.equal(mailboxActivity(n, "reader").stats.unread, 1);
});

test("T927: an archived untaken delivery cannot make its live reader look stuck", t => {
  const { n, old } = fixture(t);
  const id = old(3, "old request", true);
  n.store.db.prepare("UPDATE deliveries SET state='notified', note='untaken' WHERE msg_id=? AND agent='reader'").run(id);
  const lease = bindWakeLease(n, { agent: "reader", cli: "claude", session_id: "t927-live", pid: process.pid });
  try {
    const check = () => {
      const row = buildRoster(n, { all: true, ask: "*" }).agents.find(a => a.name === "reader")!;
      assert.equal(row.state, "live");
      const { total, unread } = mailboxActivity(n, "reader").stats;
      return [row.reason.includes("untaken"), unread, total];
    };
    const before = check();
    const { batch } = n.store.archive("reader", iso(Date.now() - DAY));
    const archived = check();
    assert.equal(n.store.unarchive("reader", batch), 1);
    assert.deepEqual([before, archived, check()], [[true, 1, 1], [false, 0, 1], [true, 1, 1]]);
  } finally { lease.release(); }
});
