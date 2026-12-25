// T961: the inbox picks its page on (ts, id) through the covering messages_page index, then reads only that page's rows. Every
// filter must list exactly what the single-query form (before T961) listed: same rows, order, state, source and authority.
import { sendLeased } from "./helpers/leased-send.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { MbxNode, type InboxOptions } from "../src/node.ts";
import { ARCHIVED_DELIVERY_SQL, LIVE_DELIVERY_SQL, REPLY_EXPIRED_SQL, REPLY_RESOLVED_SQL } from "../src/store.ts";

const iso = (ms: number) => new Date(ms).toISOString();

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "mbx-t961-"));
  const n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); });
  for (const agent of ["reader", "sender", "other"]) n.registerAgent(agent, {});
  return { n, home };
}

/** The inbox query exactly as it was before T961: one statement that sorts every matching row whole. */
function before(n: MbxNode, agent: string, opts: InboxOptions) {
  const where = ["d.agent=?"], args: string[] = [agent];
  if (!opts.all) where.push("d.state <> 'acked'");
  if (opts.since !== undefined) { where.push("m.ts >= ?"); args.push(new Date(Date.parse(opts.since)).toISOString()); }
  if (opts.from) { where.push("(m.from_addr=? OR substr(m.from_addr,1,instr(m.from_addr,'@')-1)=?)"); args.push(opts.from, opts.from); }
  if (opts.needsReply) { where.push(`json_extract(m.envelope,'$.needs_reply')=1 AND NOT ${REPLY_RESOLVED_SQL} AND NOT ${REPLY_EXPIRED_SQL}`); args.push(`${agent}@${n.host}`, new Date().toISOString()); }
  if (opts.live || opts.needsReply) where.push(LIVE_DELIVERY_SQL);
  else if (!opts.all) where.push(`NOT ${ARCHIVED_DELIVERY_SQL}`);
  const order = opts.newest ? "m.ts DESC, m.id DESC" : "m.ts, m.id";
  return (n.store.db.prepare(`SELECT m.*, d.state, coalesce(ds.source,'unknown') AS source, ds.origin AS source_origin
    FROM deliveries d JOIN messages m ON m.id=d.msg_id LEFT JOIN delivery_sources ds ON ds.msg_id=d.msg_id AND ds.agent=d.agent
    WHERE ${where.join(" AND ")} ORDER BY ${order} LIMIT ?`).all(...args, opts.limit ?? 50) as unknown as Parameters<MbxNode["currentAuthority"]>[0][])
    .map((m) => n.currentAuthority(m));
}

test("every inbox filter lists the same rows, in the same order, as the single-query form", (t) => {
  const { n } = fixture(t);
  const base = Date.now() - 30 * 86_400_000, ids: string[] = [];
  for (let i = 0; i < 40; i++) {
    const from = i % 3 === 0 ? "other" : "sender";
    const id = sendLeased(n, { from, to: ["reader"], subject: `m${i}`, body: "b", kind: "request", needs_reply: i % 4 === 0 }).envelope.id;
    // Backdated, with runs of equal ts so the (ts, id) tie-break decides the order.
    const at = iso(base + Math.floor(i / 3) * 86_400_000);
    n.store.db.prepare("UPDATE messages SET ts=?, received_at=? WHERE id=?").run(at, at, id);
    ids.push(id);
  }
  n.store.db.prepare(`UPDATE deliveries SET state='acked' WHERE agent='reader' AND msg_id IN (${ids.filter((_, i) => i % 5 === 0).map(() => "?").join(",")})`)
    .run(...ids.filter((_, i) => i % 5 === 0));
  n.store.db.prepare("UPDATE deliveries SET state='read' WHERE agent='reader' AND msg_id=?").run(ids[7]!);
  assert.ok(n.store.archive("reader", iso(base + 3 * 86_400_000)).count > 0, "some backlog is archived");
  for (const [i, source] of [[11, "forwarded"], [13, "owner-transferred"], [17, "routed"]] as const)
    n.store.db.prepare("INSERT OR REPLACE INTO delivery_sources (msg_id,agent,source,origin,at) VALUES (?,?,?,?,?)").run(ids[i]!, "reader", source, "elsewhere", iso(Date.now()));
  // reader answered m8's thread, so it is no longer pending
  const m8 = n.message(ids[8]!)!;
  const reply = sendLeased(n, { from: "reader", to: ["sender"], subject: "re", body: "ok", kind: "reply", needs_reply: false, reply_to: ids[8], refs: [] }).envelope.id;
  n.store.db.prepare("UPDATE messages SET thread=?, ts=? WHERE id=?").run(m8.thread, iso(Date.now()), reply);

  const since = iso(base + 5 * 86_400_000);
  const cases: InboxOptions[] = [{}, { all: true }, { newest: true }, { all: true, newest: true }, { limit: 3 }, { all: true, limit: 7, newest: true },
    { from: "sender" }, { from: `other@${n.host}` }, { from: "nobody" }, { since }, { since, from: "other", newest: true },
    { needsReply: true }, { live: true }, { all: true, live: true }, { from: "sender", limit: 2 }, { limit: 500 }];
  for (const opts of cases) {
    const got = n.inbox("reader", opts), want = before(n, "reader", opts);
    assert.deepEqual(got, want, JSON.stringify(opts));
  }
  assert.ok(n.inbox("reader", { all: true, limit: 500 }).length > n.inbox("reader", { limit: 500 }).length, "the fixture has acked and archived copies");
  assert.deepEqual(n.inbox("other", { all: true }), [], "another mailbox sees none of reader's copies");
});

test("the page is chosen on the covering index; a store opened without it gets it", () => {
  const home = mkdtempSync(join(tmpdir(), "mbx-t961-"));
  try {
    const n = new MbxNode(home, { host: "alpha" });
    const sql = "SELECT d.msg_id FROM deliveries d JOIN messages m INDEXED BY messages_page ON m.id=d.msg_id WHERE d.agent=? AND (m.from_addr=? OR substr(m.from_addr,1,instr(m.from_addr,'@')-1)=?) ORDER BY m.ts, m.id LIMIT 5";
    const plan = (n.store.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all("reader", "x", "x") as { detail: string }[]).map((r) => r.detail).join(" | ");
    assert.match(plan, /COVERING INDEX messages_page/);
    n.close();
    const db = new DatabaseSync(join(home, "mbx.db"));
    db.exec("DROP INDEX messages_page"); db.close();
    const again = new MbxNode(home, { host: "alpha" });
    try {
      assert.ok(again.store.db.prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='messages_page'").get(), "reopening restores the index");
      assert.deepEqual(again.inbox("reader"), []);
    } finally { again.close(); }
  } finally { rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }); }
});

test("T965: an inbox whose store lost messages_page while open still answers, unhinted, the same rows", (t) => {
  const { n } = fixture(t);
  for (let i = 0; i < 5; i++) sendLeased(n, { from: "sender", to: ["reader"], subject: `m${i}`, body: "b", kind: "request", needs_reply: false });
  const want = n.inbox("reader");
  n.store.db.exec("DROP INDEX messages_page");
  assert.equal(want.length, 5);
  assert.deepEqual(n.inbox("reader"), want);
  assert.deepEqual(n.inbox("reader", { all: true, from: "sender", newest: true }), before(n, "reader", { all: true, from: "sender", newest: true }));
});
