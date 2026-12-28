// T1060: what a send no longer does while its caller waits, and what it still does.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPair, sha256, signData, verifyData } from "../src/crypto.ts";
import { buildEnvelope, readContentProvenance, signEnvelope } from "../src/envelope.ts";
import { MbxNode } from "../src/node.ts";
import { DEFERRED_CHECKPOINT, deferCheckpoints } from "../src/store.ts";

const PAGE = 4096;
function world(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "mbx-send-cost-")), node = new MbxNode(home, { host: "alpha", bind: "127.0.0.1", port: 0 });
  t.after(() => { node.close(); rmSync(home, { recursive: true, force: true }); });
  node.registerAgent("me"); node.registerAgent("you");
  node.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  const send = (i: number, body = "x".repeat(1024)) => node.send({ from: "me", to: ["you"], subject: `m ${i}`, body, unverifiedSender: true });
  const main = () => createHash("sha256").update(readFileSync(join(home, "mbx.db"))).digest("hex");
  const walPages = () => Math.floor(statSync(join(home, "mbx.db-wal")).size / (PAGE + 24));
  return { home, node, send, main, walPages };
}

test("T1060: a deferring connection's checkpoint runs on another thread, neither inside a send's commit nor ahead of the next send", (t) => {
  const w = world(t), wrote = deferCheckpoints(w.node.store), before = w.main();
  assert.equal((w.node.store.db.prepare("PRAGMA synchronous").get() as { synchronous: number }).synchronous, 2, "every commit still syncs the WAL");
  let sent = 0;
  while (w.walPages() <= 1100) w.send(sent++);
  assert.equal(w.main(), before, "no commit checkpointed, though the WAL passed SQLite's own 1000 pages");
  for (let i = 0; i < DEFERRED_CHECKPOINT.writes; i++) wrote();
  // This thread never yields from here on, so a checkpoint that needed it could not run.
  const held = new Int32Array(new SharedArrayBuffer(4)), hold = () => Atomics.wait(held, 0, 0, 10);
  for (let i = 0; i < 1000 && w.main() === before; i++) hold();
  assert.notEqual(w.main(), before, "the checkpoint ran while the sending thread was held");
  let restarted = false;
  for (let i = 0; i < 200 && !restarted; i++) { const pages = w.walPages(); w.send(sent++); restarted = w.walPages() === pages; hold(); }
  assert.ok(restarted, "a later commit starts the WAL over instead of growing it");
  assert.equal((w.node.store.db.prepare("SELECT count(*) n FROM messages").get() as { n: number }).n, sent);
});

test("T1060: with no deferred checkpoint at all, a commit past the backstop still checkpoints", (t) => {
  const w = world(t), before = w.main();
  deferCheckpoints(w.node.store); // its returned function is never called
  const big = "y".repeat(60_000);
  for (let i = 0; i < 1000 && w.walPages() <= DEFERRED_CHECKPOINT.backstopPages; i++) w.send(i, big);
  assert.ok(w.walPages() > DEFERRED_CHECKPOINT.backstopPages);
  assert.notEqual(w.main(), before);
});

function crashAfterSends(t: TestContext, count: number) {
  const home = mkdtempSync(join(tmpdir(), "mbx-send-kill-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const db = join(home, "mbx.db");
  const beforeCheckpoint = count < DEFERRED_CHECKPOINT.writes;
  const src = new URL("../src/", import.meta.url).href;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `
    const { MbxNode } = await import(${JSON.stringify(src + "node.ts")}); const { deferCheckpoints } = await import(${JSON.stringify(src + "store.ts")});
    const { copyFileSync, writeSync } = await import("node:fs");
    const n = new MbxNode(${JSON.stringify(home)}, { host: "alpha", bind: "127.0.0.1", port: 0 });
    n.registerAgent("me"); n.registerAgent("you"); const wrote = deferCheckpoints(n.store);
    if (${beforeCheckpoint}) {
      n.store.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      copyFileSync(${JSON.stringify(db)}, ${JSON.stringify(db + ".before")});
    }
    for (let i = 0; i < ${count}; i++) { const s = n.send({ from: "me", to: ["you"], subject: "k " + i, body: "z".repeat(1024), unverifiedSender: true }); writeSync(1, s.envelope.id + "\\n"); wrote(); }
    process.kill(process.pid, "SIGKILL");`], { encoding: "utf8", env: { ...process.env, AGENTMBX_DEV: "1" } });
  assert.equal(r.signal, "SIGKILL", r.stderr);
  const ids = r.stdout.trim().split("\n");
  assert.equal(ids.length, count);
  assert.equal(new Set(ids).size, count);
  if (beforeCheckpoint) {
    // Opening the database can itself recover the WAL. Check both files first.
    assert.ok(statSync(db + "-wal").size > 32, "WAL contains more than its header");
    assert.ok(readFileSync(db).equals(readFileSync(db + ".before")), "no send reached the main database");
  }
  const n = new MbxNode(home, { host: "alpha", bind: "127.0.0.1", port: 0 });
  try {
    assert.equal((n.store.db.prepare("PRAGMA integrity_check").get() as { integrity_check: string }).integrity_check, "ok");
    for (const id of ids) assert.ok(n.store.db.prepare("SELECT 1 FROM deliveries WHERE msg_id=? AND agent='you'").get(id), `${id} is stored and delivered`);
  } finally { n.close(); }
}

test("T1060: messages committed before the first checkpoint survive SIGKILL", (t) =>
  crashAfterSends(t, DEFERRED_CHECKPOINT.writes - 1));
test("T1060: messages survive SIGKILL after 60 sends", (t) =>
  crashAfterSends(t, 60));

test("T1060: only the envelope just signed here skips its own signature check; a parent's is always checked", () => {
  const key = generateKeyPair(), other = generateKeyPair(), at = new Date(Date.now() - 1000);
  const make = (kind: "firsthand-outside" | "derived-outside", parent?: ReturnType<typeof buildEnvelope>) => {
    const e = buildEnvelope({ from: "me@alpha", to: ["you@alpha"], subject: "s", body: "payload" }, at);
    const roots = parent ? parent.meta.provenance!.roots : [{ message_id: e.id, from: e.from, content_sha256: sha256(e.body), since: e.ts }];
    e.meta.provenance = { v: 2, kind, content_sha256: sha256(e.body), roots, parents: parent ? [parent.id] : [] };
    return e;
  };
  const sources = (parent?: unknown) => ({ publicKey: (h: string) => h === "alpha" ? key.publicKey : undefined, message: () => parent });
  const good = signEnvelope(make("firsthand-outside"), "alpha", key.publicKey, key.privateKey);
  assert.deepEqual(readContentProvenance(good, sources(), Date.now(), true), readContentProvenance(good, sources()));
  const forged = signEnvelope(make("firsthand-outside"), "alpha", other.publicKey, other.privateKey);
  assert.equal(readContentProvenance(forged, sources()).kind, "unknown", "without the flag a foreign signature is refused");
  assert.equal(readContentProvenance(good, { ...sources(), publicKey: () => undefined }, Date.now(), true).kind, "unknown", "the host's key must still be known");
  const child = signEnvelope(make("derived-outside", forged), "alpha", key.publicKey, key.privateKey);
  const r = readContentProvenance(child, sources(forged), Date.now(), true);
  assert.equal(r.kind, "unknown"); assert.match(r.reason!, /unverified envelope/);
});

test("T1060: reused key objects sign and verify per key, across more keys than are kept", () => {
  const keys = Array.from({ length: 150 }, generateKeyPair);
  for (let round = 0; round < 2; round++) keys.forEach((k, i) => {
    const sig = signData(k.privateKey, `m${i}`);
    assert.equal(verifyData(k.publicKey, `m${i}`, sig), true);
    assert.equal(verifyData(keys[(i + 1) % keys.length]!.publicKey, `m${i}`, sig), false);
  });
  assert.equal(verifyData("not a key", "m", signData(keys[0]!.privateKey, "m")), false);
});
