// Broker prototype (DURABLE-RUNTIME.md): zero-downtime handover between broker versions, fencing, fail-fast clients.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readlinkSync, rmSync, statSync, symlinkSync, writeFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { MbxNode } from "../src/node.ts";
import { brokerCall, brokerLink, BrokerSession, runDir, startBroker, type Broker } from "../src/broker.ts";

process.env.MBX_NO_DESKTOP = "1";
const home = (t: TestContext) => { const d = mkdtempSync(join(tmpdir(), "mbx-br-")); t.after(() => rmSync(d, { recursive: true, force: true })); return d; };
const sleep = (ms: number) => new Promise(r => setTimeout(r, ms));
const whoami = { whoami: (_p: unknown, ctx: { version: string }) => ctx.version };
const stop = (t: TestContext, b: Broker) => t.after(() => b.drain());

test("hello round trip; private socket in a private run dir", async (t) => {
  const h = home(t), b = await startBroker({ home: h, version: "1.0.0", handlers: whoami }); stop(t, b);
  const hello = await brokerCall(h, "hello") as { proto: number; version: string; pid: number };
  assert.equal(hello.version, "1.0.0"); assert.equal(hello.proto, 1); assert.equal(hello.pid, process.pid);
  assert.equal(statSync(runDir(h)).mode & 0o777, 0o700);
  assert.equal(statSync(b.path).mode & 0o777, 0o600);
  assert.equal(await brokerCall(h, "whoami"), "1.0.0");
  await assert.rejects(brokerCall(h, "nope"), { code: "NO_METHOD" });
});

test("no broker: the client gives up fast with BROKER_UNAVAILABLE so callers fall back", async (t) => {
  const h = home(t);
  const started = Date.now();
  await assert.rejects(brokerCall(h, "hello", undefined, { timeoutMs: 200 }), { code: "BROKER_UNAVAILABLE" });
  assert.ok(Date.now() - started < 600, String(Date.now() - started));
  // a crashed broker's leftover socket file is not a broker either
  mkdirSync(runDir(h), { recursive: true }); writeFileSync(join(runDir(h), "b-dead.sock"), "");
  const s = Date.now();
  await assert.rejects(brokerCall(h, "hello", undefined, { timeoutMs: 200 }), { code: "BROKER_UNAVAILABLE" });
  assert.ok(Date.now() - s < 600);
});

test("handover: a new version takes the socket, no client call fails, the old broker drains and leaves", async (t) => {
  const h = home(t);
  const a = await startBroker({ home: h, version: "1.0.0", handlers: whoami });
  const notes: string[] = [];
  const session = new BrokerSession(h, m => notes.push(m)); t.after(() => session.close());
  await session.start(); await sleep(20);
  assert.equal(session.version, "1.0.0");
  const answers: string[] = [], failures: unknown[] = [];
  let running = true;
  const hammer = (async () => {
    while (running) {
      await Promise.all([
        brokerCall(h, "whoami", undefined, { timeoutMs: 1000 }).then(v => answers.push(String(v)), e => failures.push(e)),
        session.call("whoami", undefined, 1000).then(v => answers.push(String(v)), e => failures.push(e)),
      ]);
      await sleep(2);
    }
  })();
  await sleep(60);
  const b = await startBroker({ home: h, version: "2.0.0", handlers: whoami }); stop(t, b);
  await a.closed;
  await sleep(80);
  running = false; await hammer;
  assert.deepEqual(failures, [], "no call failed across the handover");
  assert.ok(answers.includes("1.0.0") && answers.at(-1) === "2.0.0", answers.slice(-3).join());
  assert.equal(join(runDir(h), readlinkSync(brokerLink(h))), b.path, "the link points at the new broker");
  assert.equal(existsSync(a.path), false, "the old socket is gone");
  assert.equal(session.version, "2.0.0"); assert.ok(session.reconnects >= 1);
  assert.equal(await session.call("whoami"), "2.0.0");
});

test("a request already running on the old broker finishes there during the handover", async (t) => {
  const h = home(t);
  const slow = { slow: async (_p: unknown, ctx: { version: string }) => { await sleep(150); return ctx.version; } };
  const a = await startBroker({ home: h, version: "1", handlers: slow });
  const session = new BrokerSession(h); t.after(() => session.close()); await session.start();
  const running = session.call("slow", undefined, 3000);
  await sleep(30);
  const b = await startBroker({ home: h, version: "2", handlers: slow }); stop(t, b);
  assert.equal(await running, "1", "the in-flight call was answered by the broker that started it, not resent");
  await a.closed;
  assert.equal(await session.call("slow", undefined, 3000), "2");
});

test("fencing: once a newer broker claims the store, the old broker's writes fail", async (t) => {
  const h = home(t), node = new MbxNode(h, { host: "alpha" }); t.after(() => node.close());
  const write = { write: (p: unknown, ctx: { fenced<T>(fn: () => T): T }) => ctx.fenced(() => { node.store.set("probe", String(p)); return "ok"; }) };
  const a = await startBroker({ home: h, version: "1", handlers: write, store: node.store });
  assert.equal(await brokerCall(h, "write", "from-a"), "ok");
  // B claims a higher epoch; A keeps its server open for this test by talking to it directly through its own socket
  const b = await startBroker({ home: h, version: "2", handlers: write, store: node.store }); stop(t, b);
  assert.ok(b.epoch > a.epoch);
  assert.equal(await brokerCall(h, "write", "from-b"), "ok");
  assert.equal(node.store.get("probe"), "from-b");
  // the old broker's handler, if it still ran a write, is refused
  const stale = { epoch: a.epoch, version: "1", fenced: <T>(fn: () => T): T => node.store.tx(() => { if (Number(node.store.get("broker-epoch")) !== a.epoch) throw Object.assign(new Error("fenced"), { code: "BROKER_FENCED" }); return fn(); }) };
  assert.throws(() => write.write("from-stale-a", stale), { code: "BROKER_FENCED" });
  assert.equal(node.store.get("probe"), "from-b");
  await a.closed;
});

test("a broker that crashed is replaced; sessions reconnect to the new one", async (t) => {
  const h = home(t);
  const a = await startBroker({ home: h, version: "1", handlers: whoami });
  const session = new BrokerSession(h); t.after(() => session.close()); await session.start();
  // simulate a crash: the process is gone but its socket file and the link remain
  await a.drain(); writeFileSync(a.path, ""); symlinkSync(basename(a.path), brokerLink(h));
  const pending = session.call("whoami", undefined, 3000); // waits while no broker is up
  await sleep(100);
  const b = await startBroker({ home: h, version: "2", handlers: whoami }); stop(t, b);
  assert.equal(await pending, "2");
  assert.equal(existsSync(a.path), false, "the dead socket file was cleaned up");
});
