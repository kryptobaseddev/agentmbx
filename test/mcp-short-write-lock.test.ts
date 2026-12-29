// T1156: mbx_project, mbx_handoff and mbx_thread read the store under a held read, never under the write lock, and still refuse a lost lease.
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { handoffKey } from "../src/handoff.ts";

async function world(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mbx-short-lock-"))), home = join(root, "home"), project = join(root, "proj");
  mkdirSync(project);
  const node = new MbxNode(home, { host: "alpha" }), client = new Client({ name: "short-lock", version: "1" });
  t.after(async () => { await client.close(); node.close(); rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  for (const name of ["reader", "sender"]) node.registerAgent(name);
  const armed = join(root, "armed"), outcome = join(root, "outcome"), hook = join(root, "hook.mjs");
  // These tools check canSee inside their read. Once armed, the first check lets another connection try to write, with no wait:
  // it gets the lock only when the server does not hold it. "steal" also ends the reader's lease there.
  writeFileSync(hook, `
    import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
    import { DatabaseSync } from "node:sqlite";
    import { MbxNode } from ${JSON.stringify(new URL("../src/node.ts", import.meta.url).href)};
    import { Store } from ${JSON.stringify(new URL("../src/store.ts", import.meta.url).href)};
    const { canSee } = MbxNode.prototype, { set } = Store.prototype;
    MbxNode.prototype.canSee = function (...args) {
      if (existsSync(${JSON.stringify(armed)})) {
        const mode = readFileSync(${JSON.stringify(armed)}, "utf8"), db = new DatabaseSync(${JSON.stringify(join(home, "mbx.db"))});
        rmSync(${JSON.stringify(armed)});
        try {
          db.exec("PRAGMA busy_timeout=0; BEGIN IMMEDIATE");
          if (mode === "steal") db.prepare("UPDATE identity_leases SET token='successor' WHERE name='reader'").run();
          db.exec("COMMIT");
          writeFileSync(${JSON.stringify(outcome)}, "wrote");
        } catch (e) { writeFileSync(${JSON.stringify(outcome)}, e.message); }
        finally { db.close(); }
      }
      return canSee.apply(this, args);
    };
    // The note's own write takes at least 5 ms, so it always crosses the 1 ms log threshold below.
    Store.prototype.set = function (k, v) { if (k.startsWith("handoff:")) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5); return set.call(this, k, v); };
  `);
  await client.connect(new StdioClientTransport({ command: process.execPath, args: ["--import", hook, join(import.meta.dirname, "../bin/agentmbx.js"), "mcp"], cwd: project,
    env: { PATH: process.env.PATH!, HOME: root, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_CLI: "claude", MBX_AGENT: "reader", MBX_NO_DESKTOP: "1", MBX_SLOW_TX_MS: "1" } }));
  assert.equal(((await client.callTool({ name: "mbx_whoami", arguments: {} })).structuredContent as { agent: string }).agent, "reader");
  const id = node.send({ from: "sender", to: ["reader"], project, subject: "work", body: "the body" }).envelope.id;
  const during = async (mode: "probe" | "steal", name: string, args: Record<string, unknown>) => {
    rmSync(outcome, { force: true });
    writeFileSync(armed, mode);
    const result = await client.callTool({ name, arguments: args });
    return { result, text: JSON.stringify(result.content), other: existsSync(outcome) ? readFileSync(outcome, "utf8") : "the read never ran" };
  };
  const contexts = () => Number(node.store.db.prepare("SELECT count(*) n FROM kv WHERE k LIKE 'provenance-context:%'").get()!.n);
  return { home, node, id, during, contexts };
}

test("T1156: another writer gets the lock while mbx_project and mbx_handoff read, and the log names the tool that held it", async (t) => {
  const { home, node, id, during, contexts } = await world(t);
  const ledger = await during("probe", "mbx_project", {});
  assert.equal(ledger.other, "wrote", "mbx_project reads without the write lock");
  assert.notEqual(ledger.result.isError, true, ledger.text);
  assert.match(ledger.text, /the body/);
  assert.ok(contexts() > 0, "the bodies it returned are still recorded as read by this session");
  const save = await during("probe", "mbx_handoff", { action: "save", note: "private note", msg_refs: [id] });
  assert.equal(save.other, "wrote", "mbx_handoff checks its refs without the write lock");
  assert.notEqual(save.result.isError, true, save.text);
  assert.match(node.store.get(handoffKey("reader")) ?? "", /private note/);
  assert.equal((node.store.db.prepare("SELECT state FROM deliveries WHERE msg_id=? AND agent='reader'").get(id) as { state: string }).state, "delivered", "neither of these marks mail read");
  const thread = await during("probe", "mbx_thread", { id });
  assert.equal(thread.other, "wrote", "mbx_thread reads without the write lock");
  assert.match(thread.text, /the body/);
  assert.match(thread.text, /reader@alpha: acked .* auto: read/, "the read is recorded before the thread is shown");
  assert.equal((node.store.db.prepare("SELECT state FROM deliveries WHERE msg_id=? AND agent='reader'").get(id) as { state: string }).state, "acked");
  const log = readFileSync(join(home, "slow-tx.log"), "utf8");
  assert.match(log, /"tool":"mbx_handoff"/);
  assert.doesNotMatch(log, /private note|the body/, "the tool's name only, never its arguments or mail");
});

for (const [name, args] of [["mbx_project", {}], ["mbx_handoff", { action: "save", note: "late note" }], ["mbx_thread", {}]] as const) test(`T1156: ${name} refuses a lease lost during its read`, async (t) => {
  const { node, id, during, contexts } = await world(t);
  const lost = await during("steal", name, name === "mbx_handoff" ? { ...args, msg_refs: [id] } : name === "mbx_thread" ? { id } : args);
  assert.equal(lost.other, "wrote");
  assert.equal(lost.result.isError, true, lost.text);
  assert.match(lost.text, /lease/);
  assert.doesNotMatch(lost.text, /the body/);
  assert.equal(contexts(), 0, "nothing was recorded as read");
  assert.equal(node.store.get(handoffKey("reader")), undefined, "no note was saved");
  assert.equal((node.store.db.prepare("SELECT state FROM deliveries WHERE msg_id=? AND agent='reader'").get(id) as { state: string }).state, "delivered", "nothing was marked read");
});
