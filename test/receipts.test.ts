// T980: audit history must not cost a scan per message on a ledger or sent page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MbxNode } from "../src/node.ts";
import { deliveryReceipts } from "../src/receipts.ts";
import { signReceipt } from "../src/remote-receipts.ts";

test("local and signed receipts seek by message after reopening an existing store", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-receipts-"));
  let reopened: MbxNode | undefined;
  t.after(() => { reopened?.close(); rmSync(home, { recursive: true, force: true }); });
  const first = new MbxNode(home, { host: "alpha" });
  const version = first.store.schemaVersion();
  const msg = first.send({ from: "sender", to: ["bass", "drum"], subject: "pair", body: "x" }).envelope.id;
  try {
    // Simulate an old store or a missing index with a surviving schema marker.
    first.store.db.exec("DROP INDEX IF EXISTS audit_peer_message");
    const add = first.store.db.prepare("INSERT INTO audit VALUES (?, 'peer_action', ?)");
    add.run("2026-01-02", JSON.stringify({ msg, recipient: "bass", did: "latest" }));
    add.run("2026-01-01", JSON.stringify({ msg, recipient: "bass", did: "previous" }));
    add.run("2026-01-03", JSON.stringify({ msg, recipient: "drum", did: "other" }));
    add.run("2026-01-04", JSON.stringify({ msg: "another", recipient: "bass", did: "unrelated" }));
    add.run("2026-01-05", "malformed");
  } finally { first.close(); }
  const n = reopened = new MbxNode(home, { host: "alpha" });
  assert.equal(n.store.schemaVersion(), version);
  const db = n.store.db, prepare = db.prepare.bind(db);
  assert.equal(prepare("SELECT count(*) n FROM audit WHERE event='peer_action'").get()!.n, 5);
  const plans: string[] = [];
  t.mock.method(db, "prepare", (sql: string) => {
    if (sql.includes("FROM audit") && sql.includes("peer_action")) {
      const rows = prepare("EXPLAIN QUERY PLAN " + sql).all(...Array(sql.split("?").length - 1).fill(msg));
      plans.push(rows.map(r => r.detail).join(" | "));
    }
    return prepare(sql);
  });
  const local = deliveryReceipts(n, n.message(msg)!);
  assert.deepEqual(local.map(r => [r.address, r.did]), [["bass@alpha", "latest"], ["drum@alpha", "other"]]);
  const signed = signReceipt(n, { seq: 1, msg_id: msg, agent: "bass", state: "acked", note: null, at: new Date().toISOString() });
  assert.equal(signed.rec.did, "latest");
  assert.equal(plans.length, 2);
  for (const plan of plans) assert.match(plan, /SEARCH audit USING INDEX audit_peer_message/);
});
