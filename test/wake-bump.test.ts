// T949: the per-mailbox bump file that wakes a pushing MCP server from a delivery's commit.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { MbxNode } from "../src/node.ts";
import { _wakeBumpWatcher, bumpWake, onWakeBump, rewatchWakeBump } from "../src/wake-bump.ts";
import { muteWakes } from "../src/wake.ts";
import { bindWakeLease } from "./helpers/wake-lease.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => boolean, ms = 1000) => { for (let i = 0; i < ms / 5 && !f(); i++) await sleep(5); return f(); };

function setup(t: { after: (fn: () => unknown) => void }) {
  const home = mkdtempSync(join(tmpdir(), "mbx-bump-"));
  const n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return { home, n };
}

test("T949: a bump in the same tick as the subscription is not missed", async (t) => {
  const { home, n } = setup(t);
  for (let i = 0; i < 20; i++) {
    let calls = 0;
    const off = onWakeBump(home, `box-${i}`, () => { calls++; });
    bumpWake(n.store.db, home, `box-${i}`); // before libuv registered the watch with kqueue
    assert.ok(await until(() => calls > 0), `run ${i}: the subscriber hears of it (one more read after registration)`);
    off();
  }
});

test("T949: a watch that died is armed again by the next pass, and a later bump is caught quickly", async (t) => {
  const { home, n } = setup(t);
  let calls = 0;
  const off = onWakeBump(home, "worker", () => { calls++; });
  t.after(off);
  await sleep(50);
  _wakeBumpWatcher(home, "worker")!.emit("error", Object.assign(new Error("EMFILE: too many open files"), { code: "EMFILE" }));
  assert.equal(_wakeBumpWatcher(home, "worker"), undefined, "the failed watch is dropped");
  rewatchWakeBump(home, "worker");
  assert.ok(_wakeBumpWatcher(home, "worker"), "the pass arms it again");
  await sleep(50);
  calls = 0;
  const t0 = performance.now();
  bumpWake(n.store.db, home, "worker");
  assert.ok(await until(() => calls > 0, 500), "the bump reaches the re-armed watch");
  assert.ok(performance.now() - t0 < 200, `caught in ${(performance.now() - t0).toFixed(0)} ms`);
});

test("T949: a bump inside a transaction waits for the commit; a rollback drops it", async (t) => {
  const { home, n } = setup(t);
  let calls = 0;
  const off = onWakeBump(home, "worker", () => { calls++; });
  t.after(off);
  await sleep(50);
  calls = 0;
  assert.throws(() => n.store.tx(() => { bumpWake(n.store.db, home, "worker"); throw new Error("abort"); }));
  await sleep(100);
  assert.equal(calls, 0, "a rolled-back transaction bumps nobody");
  n.store.tx(() => bumpWake(n.store.db, home, "worker"));
  assert.ok(await until(() => calls > 0), "the committed one does");
});

test("T949: unmuting and a rebind that resurfaces held mail bump the mailbox", async (t) => {
  const { home, n } = setup(t);
  let calls = 0;
  const off = onWakeBump(home, "worker", () => { calls++; });
  t.after(off);
  await sleep(50);
  muteWakes(n, "worker", new Date(Date.now() + 60_000));
  await sleep(50);
  calls = 0;
  muteWakes(n, "worker", null);
  assert.ok(await until(() => calls > 0), "unmute bumps");

  bindWakeLease(n, { agent: "worker", cli: "claude", session_id: "sess-1", pid: process.pid, channel: true }); // the store goes with the test
  n.registerAgent("boss");
  const id = n.store.tx(() => {
    n.store.db.prepare("INSERT INTO messages (id,ts,from_addr,thread,reply_to,kind,subject,body,envelope,origin,trust,authority,received_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run("01TESTRESURFACE0000000000A", new Date().toISOString(), "boss@alpha", "t", null, "request", "s", "b", "{}", "local", "local", null, new Date().toISOString());
    n.store.addDelivery("01TESTRESURFACE0000000000A", "worker", "notified");
    n.store.db.prepare("UPDATE deliveries SET note='desktop' WHERE msg_id=?").run("01TESTRESURFACE0000000000A");
    return "01TESTRESURFACE0000000000A";
  });
  await sleep(50);
  calls = 0;
  bindWakeLease(n, { agent: "worker", cli: "claude", session_id: "sess-1", pid: process.pid, channel: true });
  assert.equal((n.store.db.prepare("SELECT state FROM deliveries WHERE msg_id=?").get(id) as { state: string }).state, "delivered", "the rebind resurfaced the desktop-noted mail");
  assert.ok(await until(() => calls > 0), "and bumped the mailbox");
});
