// T913: each delivery records where it came from (direct, routed, forwarded, owner-transferred; unknown for legacy copies).
// Imported backlog (forwarded or owner-transferred by moveUnread) stays listed, searchable and readable in its own state, but
// never wakes a session, never counts as new work in hooks or the HUD and never becomes a reply obligation.
import { sendLeased } from "./helpers/leased-send.ts";
import { delegateWake } from "./helpers/wake-lease.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { formatFor, MbxNode, messageReadView, searchHit, summaryLine } from "../src/node.ts";
import { moveUnread } from "../src/identity-cleanup.ts";
import { hudLine, hudStatus } from "../src/hud.ts";
import { unansweredMail } from "../src/unanswered.ts";
import { officeBacklog } from "../src/lead-escalation.ts";
import { dispatchWakes, flagUntakenWakes, UNKNOWN_HOLD_MS, UNTAKEN_AFTER_MS } from "../src/wake.ts";
import { sweepUnanswered } from "../src/unanswered.ts";
import { opencodeHostSeams } from "../src/opencode-provider.ts";
import { completeOpencodeWake, resetOpencodeWakeQueue, waitForOpencodeWake } from "../src/opencode-wake-queue.ts";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "mbx-t913-"));
  const n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  for (const agent of ["reader", "prior", "retired", "sender"]) n.registerAgent(agent, {});
  const send = (to: string, subject = "work item", kind: "request" | "message" = "request") =>
    n.send({ from: "sender", to: [to], subject, body: "provenance body", kind }).envelope.id;
  const state = (id: string, agent = "reader") => (n.store.db.prepare("SELECT state FROM deliveries WHERE msg_id=? AND agent=?").get(id, agent) as { state: string } | undefined)?.state;
  return { n, home, send, state };
}

test("each delivery records its source; inbox, search and read show it; legacy copies are unknown", t => {
  const { n, send } = fixture(t);
  const direct = send("reader", "direct item");
  n.store.set("alias:oldname", "reader");
  const routed = send("oldname", "routed item");
  const forwarded = send("prior", "forwarded item"), owned = send("retired", "owned item");
  n.store.tx(() => moveUnread(n, "prior", "reader", { authority: "lead", project: "p" }));
  n.store.tx(() => moveUnread(n, "retired", "reader", { authority: "owner" }));
  // A copy an older writer made: no source row. It is reported as unknown, never inferred from aliases or recipients.
  const legacy = send("sender", "legacy item");
  n.store.db.prepare("INSERT INTO deliveries (msg_id,agent,state,updated_at,note) VALUES (?,?,?,?,NULL)").run(legacy, "reader", "delivered", new Date().toISOString());

  const want: Record<string, [string, string | null]> = { [direct]: ["direct", null], [routed]: ["routed", "oldname"],
    [forwarded]: ["forwarded", "prior"], [owned]: ["owner-transferred", "retired"], [legacy]: ["unknown", null] };
  const rows = n.inbox("reader");
  assert.equal(rows.length, 5);
  for (const m of rows) assert.deepEqual([m.source, m.source_origin], want[m.id], m.subject);
  const line = (id: string) => summaryLine(rows.find(m => m.id === id)!);
  assert.match(line(forwarded), /forwarded from prior/);
  assert.match(line(owned), /owner-transferred from retired/);
  assert.match(line(routed), /routed via oldname/);
  assert.doesNotMatch(line(direct), /forwarded|routed|unknown/);

  const hits = n.search("provenance", 20, "reader").map(searchHit);
  assert.deepEqual(hits.find(h => h.id === forwarded)?.source, "forwarded");
  assert.deepEqual(hits.find(h => h.id === owned)?.source_origin, "retired");

  const read = n.read(forwarded, "reader");
  assert.equal(read.source, "forwarded");
  assert.match(formatFor(n, read, "reader"), /delivery source: forwarded from prior \(imported backlog/);
  assert.doesNotMatch(formatFor(n, n.read(direct, "reader"), "reader"), /delivery source/);
  assert.match(formatFor(n, n.read(legacy, "reader"), "reader"), /delivery source: unknown/);
  assert.deepEqual(messageReadView(n, read, "reader", "metadata").delivery, { source: "forwarded", origin: "prior" });
  assert.equal(n.read(direct, "sender").source, undefined, "a sender has no copy, so no source");
});

test("moveUnread records every id, keeps a colliding copy's state and source, and audits a count and hash of all ids", t => {
  const { n, send, state } = fixture(t);
  const both = n.send({ from: "sender", to: ["prior", "reader"], subject: "both", body: "b", kind: "request" }).envelope.id;
  n.markRead([{ id: both }], "reader");
  const ids = [both];
  for (let i = 0; i < 60; i++) ids.push(send("prior"));
  n.markRead([{ id: ids[1] }], "prior");
  const r = n.store.tx(() => moveUnread(n, "prior", "reader", { authority: "lead", project: "p" }));
  assert.deepEqual([r.moved, r.deduplicated], [61, 1]);
  assert.deepEqual(n.store.deliverySource(both, "reader"), { source: "direct", origin: null }, "the target's own copy keeps its source");
  assert.equal(state(both), "read", "and its state");
  assert.equal(state(ids[1]), "read", "a moved copy keeps its state: nothing is reset");
  assert.equal(n.store.db.prepare("SELECT count(*) n FROM delivery_sources WHERE agent='reader' AND source='forwarded'").get()!.n, 60);
  assert.equal(n.store.db.prepare("SELECT count(*) n FROM delivery_sources WHERE agent='prior'").get()!.n, 0);
  const audit = JSON.parse((n.store.db.prepare("SELECT detail FROM audit WHERE event='identity.forward'").get() as { detail: string }).detail);
  const sorted = [...ids].sort();
  assert.equal(audit.ids_count, 61);
  assert.equal(audit.deduplicated, 1);
  assert.equal(audit.ids_sha256, createHash("sha256").update(sorted.join("\n")).digest("hex"));
  // A second hop keeps the mailbox the copy first came from.
  n.store.tx(() => moveUnread(n, "reader", "retired", { authority: "owner" }));
  assert.deepEqual(n.store.deliverySource(ids[2], "retired"), { source: "owner-transferred", origin: "prior" });
});

test("counts, HUD, obligations and office backlog count live work only; imported backlog is counted apart", t => {
  const { n, send, state } = fixture(t);
  const old = [send("prior"), send("prior"), send("prior")];
  n.markRead([{ id: old[0] }], "prior");
  n.store.tx(() => moveUnread(n, "prior", "reader", { authority: "owner" }));
  assert.deepEqual([n.unreadCount("reader"), n.newCount("reader"), n.importedCount("reader")], [0, 0, 2]);
  const fresh = send("reader");
  assert.deepEqual([n.unreadCount("reader"), n.newCount("reader"), n.importedCount("reader")], [1, 1, 2]);
  const snap = hudStatus(n, { agent: "reader", state: "bound", resolvedBy: "session_id" });
  assert.deepEqual([snap.unread, snap.new, snap.read, snap.needs_reply, snap.forwarded], [1, 1, 0, 0, 2]);
  assert.match(hudLine(snap), /1↑ 2 fwd/);
  assert.equal(hudStatus(n, { agent: "reader", state: "bound", resolvedBy: "session_id" }).forwarded, 2, "the memo keeps the split");
  // Work mail read long ago is a reply obligation only when it is live.
  n.markRead([{ id: fresh }], "reader");
  n.store.db.prepare("UPDATE deliveries SET updated_at=? WHERE agent='reader'").run(new Date(Date.now() - 3600_000).toISOString());
  assert.deepEqual(unansweredMail(n, "reader", 60_000).map(u => u.id), [fresh], "the read imported copy is no obligation");
  assert.deepEqual(n.inbox("reader", { live: true }).map(m => m.id), [fresh]);
  assert.equal(n.inbox("reader").length, 4, "imported backlog stays listed");
  assert.equal(n.search("provenance", 20, "reader").length, 4, "and searchable");
  assert.equal(state(old[1]), "delivered", "never acked or reset");
  assert.equal(officeBacklog(n, "reader").pending, 1, "an office backlog alert counts live work only");
});

test("a push wake never fires for imported backlog and names only live ids", async t => {
  const { n, send, state } = fixture(t);
  const real = opencodeHostSeams.args, prevDesk = process.env.MBX_NO_DESKTOP;
  opencodeHostSeams.args = (pids) => new Map(pids.map(p => [p, ["/Users/x/.opencode/bin/opencode", "serve", "--stdio", "--port", "0"]]));
  process.env.MBX_NO_DESKTOP = "1";
  t.after(() => { opencodeHostSeams.args = real; if (prevDesk === undefined) delete process.env.MBX_NO_DESKTOP; else process.env.MBX_NO_DESKTOP = prevDesk; resetOpencodeWakeQueue(); });
  n.bindSession({ agent: "reader", cli: "opencode", session_id: "ses_t913", pid: process.pid });
  delegateWake(n, "reader");
  // Leased senders, so the backlog would be wake-worthy work if it were live.
  const old = [0, 1].map(() => sendLeased(n, { from: "sender", to: ["prior"], subject: "old", body: "b", kind: "request" }).envelope.id);
  n.store.tx(() => moveUnread(n, "prior", "reader", { authority: "lead", project: "p" }));
  const attempts = () => (n.store.db.prepare("SELECT count(*) n FROM audit WHERE event='wake.attempt'").get() as { n: number }).n;
  assert.deepEqual(await dispatchWakes(n), [], "imported backlog alone wakes nobody");
  assert.equal(attempts(), 0);
  assert.deepEqual(old.map(id => state(id)), ["delivered", "delivered"], "it stays delivered, unacked and unread");
  const fresh = sendLeased(n, { from: "sender", to: ["reader"], subject: "live", body: "b", kind: "request" }).envelope.id;
  const poll = waitForOpencodeWake("ses_t913", process.pid, 2_000);
  const dispatched = dispatchWakes(n);
  const text = await poll;
  assert.ok(text?.includes(fresh), "live work still wakes");
  assert.match(text!, /\[mbx\] 1 new: /);
  for (const id of old) assert.equal(text!.includes(id), false, "no imported id is announced");
  completeOpencodeWake("ses_t913", "msg_plugin");
  await dispatched;
  assert.deepEqual(old.map(id => state(id)), ["delivered", "delivered"]);
});

test("hooks and MCP: imported backlog never raises a notice; live work shows N live / M forwarded", async t => {
  const { n, home, send } = fixture(t);
  const client = new Client({ name: "claude", version: "test" });
  t.after(async () => { await client.close(); });
  const bin = resolve("bin/agentmbx.js");
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"],
    env: { ...process.env, MBX_HOME: home, MBX_AGENT: "reader", MBX_CLI: "claude", MBX_NO_DESKTOP: "1", AGENTMBX_DEV: "1" } as Record<string, string> }));
  await client.callTool({ name: "mbx_whoami", arguments: {} });
  const sid = "t913-hook-session";
  const run = (event: string, input: Record<string, unknown> = {}) => spawnSync(process.execPath, [bin, "hook", event, "--cli", "claude"],
    { input: JSON.stringify({ session_id: sid, cwd: process.cwd(), ...input }), encoding: "utf8", timeout: 10_000,
      env: { ...process.env, MBX_HOME: home, MBX_AGENT: "unrelated", AGENTMBX_DEV: "1", MBX_NO_DESKTOP: "1" } });
  delegateWake(n, "reader"); // the owner delegated work, so a Stop may continue for live mail
  assert.equal(run("prompt", { prompt: "hello" }).status, 0); // bind the hook session and take the entry
  const old = [send("prior"), send("prior")];
  n.store.tx(() => moveUnread(n, "prior", "reader", { authority: "owner" }));
  const quiet = run("prompt", { prompt: "anything new?" });
  assert.equal(quiet.status, 0, quiet.stderr);
  assert.doesNotMatch(quiet.stdout, /unread/, "imported backlog alone raises no notice");
  const stop = run("stop");
  assert.equal(stop.status, 0, stop.stderr);
  assert.doesNotMatch(stop.stdout, /"decision":"block"/, "nor continues a turn");
  const fresh = send("reader");
  const live = run("prompt", { prompt: "and now?" });
  assert.match(live.stdout, /\[mbx\] 1 live \/ 2 forwarded unread/);
  const busy = run("stop");
  assert.match(busy.stdout, /"decision":"block"/, "live work does continue a turn");
  assert.ok(busy.stdout.includes(fresh) && !old.some(id => busy.stdout.includes(id)), "naming only the live id");
  const start = run("session-start", { source: "resume" });
  assert.match(start.stdout, /1 live \/ 2 forwarded unread/);

  const inbox = await client.callTool({ name: "mbx_inbox", arguments: {} });
  const listed = (inbox.structuredContent as { messages: { id: string; source: string; source_origin: string | null }[] }).messages;
  assert.deepEqual(listed.map(m => [m.id, m.source, m.source_origin]).sort(),
    [[old[0], "owner-transferred", "prior"], [old[1], "owner-transferred", "prior"], [fresh, "direct", null]].sort());
  const search = await client.callTool({ name: "mbx_search", arguments: { query: "provenance", metadata: true } });
  assert.equal((search.structuredContent as { messages: { id: string; source: string }[] }).messages.find(m => m.id === old[0])?.source, "owner-transferred");
  const read = await client.callTool({ name: "mbx_read", arguments: { ids: [old[0]] } });
  assert.match((read.content as { text: string }[])[0].text, /delivery source: owner-transferred from prior/);
  assert.equal(n.store.db.prepare("SELECT state FROM deliveries WHERE msg_id=? AND agent='reader'").get(old[1])!.state, "delivered", "imported backlog is never acked by any of this");
});

test("import lifecycle: no untaken flag, no rebind or sweep reset, no obligation and no auto-ack for imported mail", async t => {
  const { n, state } = fixture(t);
  const prevDesk = process.env.MBX_NO_DESKTOP; process.env.MBX_NO_DESKTOP = "1";
  t.after(() => { if (prevDesk === undefined) delete process.env.MBX_NO_DESKTOP; else process.env.MBX_NO_DESKTOP = prevDesk; });
  const note = (id: string) => (n.store.db.prepare("SELECT note FROM deliveries WHERE msg_id=? AND agent='reader'").get(id) as { note: string | null }).note;
  const mk = (to: string, kind: "request" | "status", needs_reply: boolean) => sendLeased(n, { from: "sender", to: [to], subject: `${kind} item`, body: "b", kind, needs_reply }).envelope.id;
  // Imported: a needs_reply request already notified in the old mailbox, and an informational status.
  const req = mk("prior", "request", true), status = mk("prior", "status", false), held = mk("prior", "request", false);
  n.setDelivery(req, "prior", "notified");
  n.setDelivery(held, "prior", "notified", "unknown");
  n.store.tx(() => moveUnread(n, "prior", "reader", { authority: "owner" }));
  // Live controls of each kind, so every assertion below is non-vacuous.
  const liveReq = mk("reader", "request", true), liveHeld = mk("reader", "request", false), liveStatus = mk("reader", "status", false);
  n.setDelivery(liveReq, "reader", "notified");
  n.setDelivery(liveHeld, "reader", "notified", "unknown");
  const old = new Date(Date.now() - UNTAKEN_AFTER_MS - UNKNOWN_HOLD_MS - 60_000).toISOString();
  n.store.db.prepare("UPDATE deliveries SET updated_at=? WHERE agent='reader'").run(old);

  // 1. The untaken sweep flags only the live stuck wake.
  assert.deepEqual(flagUntakenWakes(n), [{ agent: "reader", count: 1 }]);
  assert.deepEqual([note(liveReq), note(req)], ["untaken", null]);
  // 6. The periodic pass (no session bound yet, so nothing is woken) restores held (unknown) live mail only.
  await dispatchWakes(n);
  // The live one leaves its unknown hold (then this pass handles it like any delivered mail); the imported one keeps it.
  assert.deepEqual([note(liveHeld) === "unknown", state(held), note(held)], [false, "notified", "unknown"]);
  // 2. A rebind re-arms the live untaken wake but never resets imported mail, even one already marked untaken by an older build.
  n.store.db.prepare("UPDATE deliveries SET note='untaken' WHERE msg_id=? AND agent='reader'").run(req);
  n.bindSession({ agent: "reader", cli: "opencode", session_id: "ses_t913_rebind", pid: process.pid });
  assert.deepEqual([state(liveReq), state(req), note(req)], ["delivered", "notified", "untaken"]);
  // 3. The needs-reply list holds the live request only.
  assert.deepEqual(n.inbox("reader", { needsReply: true }).map(m => m.id), [liveReq]);
  // 4. A full read never acks imported mail, nor does the periodic sweep.
  n.markRead([{ id: status }, { id: liveStatus }], "reader");
  assert.deepEqual([state(liveStatus), state(status)], ["acked", "read"]);
  n.markRead([{ id: status }], "reader", { mode: "metadata" });
  n.store.db.prepare("UPDATE deliveries SET note=NULL WHERE msg_id=? AND agent='reader'").run(status);
  sweepUnanswered(n);
  assert.equal(state(status), "read", "the daemon's auto-ack sweep leaves imported mail unacked");
});
