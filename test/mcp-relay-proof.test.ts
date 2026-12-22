// T978: a peer proof that rejects, or a socket error while the proof is pending, costs only that connection: the daemon does not
// crash (no unhandled rejection, no uncaught socket error), keeps serving sessions, and keeps no closer for the dropped connection.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawn } from "node:child_process";
import { createConnection, type Socket } from "node:net";
import { MbxNode } from "../src/node.ts";
import { relayControlPath, relaySessionPath, startMcpRelay } from "../src/mcp-relay.ts";

type Proof = (sock: Socket) => Promise<boolean>;
const b64 = (s: string) => Buffer.from(s).toString("base64");

const opts = { skip: process.platform === "win32", timeout: 5_000 };

/** A relay whose peer proofs follow a plan per fake shim (a live child of this process: the daemon checks the claimed parent). */
function relayWith(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "mbx-relayproof-")), home = join(root, "mail");
  const node = new MbxNode(home, { host: "alpha" });
  // Each fake shim's proofs, in order: its registration's, then its session connections'.
  const plans = new Map<number, Proof[]>();
  const served: number[] = [];
  const relay = startMcpRelay(node, {
    peer: (sock, pid) => (plans.get(pid)?.shift() ?? (async () => true))(sock),
    run: (async (_n: unknown, p: { pid: number }) => { served.push(p.pid); }) as never,
  });
  const kids: ReturnType<typeof spawn>[] = [];
  t.after(() => { for (const k of kids) k.kill(); relay.stop(); node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const shim = (...proofs: Proof[]) => { const k = spawn("/bin/sleep", ["30"], { stdio: "ignore" }); kids.push(k); plans.set(k.pid!, proofs); return k.pid!; };
  const register = (pid: number) => new Promise<string>((res, rej) => {
    const c = createConnection(relayControlPath(home)); let out = "";
    c.on("data", d => { out += d; }); c.on("close", () => res(out)); c.on("error", rej);
    c.write(`MBXRELAY1 ${pid} ${process.pid} 0 ${b64("/")} ${b64("MBX_AGENT=\0")}\n`);
  });
  const connect = (pid: number) => { const c = createConnection(relaySessionPath(home, pid)); c.on("error", () => {}); return c; };
  const closers = (pid: number) => (relay.sessions.get(pid) as unknown as { closers: unknown[] }).closers.length;
  /** A new session registers and its connection is served: the daemon still works. */
  const serves = async () => {
    const c = shim();
    assert.equal(await register(c), "ok\n");
    const s = connect(c);
    await until(() => served.includes(c));
    s.destroy();
    return served.includes(c);
  };
  return { relay, served, shim, register, connect, closers, serves };
}
const closed = (c: Socket) => new Promise<void>(r => { if (c.destroyed) r(); else c.once("close", () => r()); });
const until = async (ok: () => boolean) => { for (let i = 0; i < 200 && !ok(); i++) await new Promise(r => setTimeout(r, 10)); };
const reject: Proof = async () => { throw new Error("proof read failed"); };

test("T978: a registration whose peer proof rejects is dropped, with no unhandled rejection", opts, async (t) => {
  const r = relayWith(t), pid = r.shim(reject);
  assert.equal(await r.register(pid), "", "the registration connection is dropped");
  assert.equal(r.relay.sessions.has(pid), false);
  assert.ok(await r.serves(), "the daemon keeps serving");
});

test("T978: a session connection whose peer proof rejects is destroyed; its closer goes; the session serves the next one", opts, async (t) => {
  const r = relayWith(t), pid = r.shim(async () => true, reject);
  assert.equal(await r.register(pid), "ok\n");
  await closed(r.connect(pid));
  assert.equal(r.relay.sessions.has(pid), true, "an unproven connection does not end the session");
  await until(() => r.closers(pid) === 0);
  assert.equal(r.closers(pid), 0, "the failed connection's closer is dropped");
  const next = r.connect(pid);
  await until(() => r.served.includes(pid));
  assert.deepEqual(r.served, [pid], "the session serves its next proven connection");
  next.destroy();
  assert.ok(await r.serves(), "the daemon keeps serving other sessions");
});

test("T978: a socket error while the peer proof is pending is handled; its closer goes; the daemon keeps serving", opts, async (t) => {
  const r = relayWith(t);
  const pid = r.shim(async () => true, async (sock) => { sock.destroy(Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })); return new Promise<boolean>(() => {}); });
  assert.equal(await r.register(pid), "ok\n");
  await closed(r.connect(pid));
  await until(() => r.closers(pid) === 0);
  assert.equal(r.closers(pid), 0, "the errored connection's closer is dropped");
  assert.ok(await r.serves(), "the daemon keeps serving other sessions");
});
