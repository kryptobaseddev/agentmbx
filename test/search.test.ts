import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { MbxNode } from "../src/node.ts";
import { buildEnvelope, signEnvelope } from "../src/envelope.ts";
import { readSessionTaint, taintKey } from "../src/session-taint.ts";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "mbx-search-"));
  const n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  return n;
}

test("scoped search applies visibility before limiting ranked results", (t) => {
  const n = fixture(t);
  for (let i = 0; i < 30; i++) n.send({ from: "other", to: ["elsewhere"], subject: "needle", body: "needle needle needle" });
  const own = n.send({ from: "sender", to: ["primary"], subject: "my result", body: `needle ${"padding ".repeat(100)}` }).envelope.id;
  assert.ok(!n.search("needle", 20).some(m => m.id === own), "fixture ranks unrelated mail ahead of the visible result");
  assert.deepEqual(n.search("needle", 1, "primary").map(m => m.id), [own]);
});

test("scoped search matches visibility for direct, sent, linked and separately bound mail", (t) => {
  const n = fixture(t);
  n.linkIdentity("shell", "primary");
  const send = (from: string, to: string[]) => n.send({ from, to, subject: "needle", body: "body" }).envelope.id;
  const direct = send("other", ["primary", "shell"]);
  const linked = send("other", ["shell"]);
  const sent = send("primary", ["elsewhere"]);
  const linkedSent = send("shell", ["elsewhere"]);
  send("other", ["elsewhere"]);
  const expected = () => n.search("needle", 100).filter(m => n.canSee(m, "primary")).map(m => m.id);
  assert.deepEqual(n.search("needle", 100, "primary").map(m => m.id), expected());
  assert.deepEqual(new Set(expected()), new Set([direct, sent]));
  assert.equal(n.search("needle", 2, "primary").length, 2);
  assert.deepEqual(n.search("needle", 0, "primary"), []);
  assert.deepEqual(n.search(' " ', 10, "primary"), []);
  n.bindSession({ agent: "shell", cli: "kimi", session_id: "separate", pid: process.pid });
  assert.deepEqual(n.search("needle", 100, "primary").map(m => m.id), expected());
  assert.deepEqual(new Set(expected()), new Set([direct, sent]));
});

test("remote senders with the same name do not gain local sender visibility", (t) => {
  const n = fixture(t);
  const home = mkdtempSync(join(tmpdir(), "mbx-search-peer-"));
  const peer = new MbxNode(home, { host: "beta" });
  t.after(() => { peer.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const foreign = peer.send({ from: "primary", to: ["elsewhere"], subject: "needle", body: "remote private" }).envelope;
  const received = peer.send({ from: "primary", to: ["primary"], subject: "needle", body: "remote delivered" }).envelope;
  n.store.insertMessage(foreign, "beta", "verified", null);
  n.store.insertMessage(received, "beta", "verified", null);
  n.store.addDelivery(received.id, "primary");
  assert.deepEqual(n.search("needle", 10, "primary").map(m => m.id), [received.id]);
  // T913: a scoped search also carries the reader's copy source.
  assert.deepEqual(n.search("needle", 10, "primary"), n.search("needle", 10).filter(m => n.canSee(m, "primary")).map(m => n.withSource(m, "primary")));
  assert.equal(n.search("needle", 10, "primary")[0].source, "direct");
});

// T905: one match per task, newest by message time, independent of text rank.
test("task search filters project and visibility before selecting the newest exact task", t => {
  const n = fixture(t);
  for (let i = 0; i < 25; i++)
    n.send({ from: "sender", to: ["reader"], subject: "T123", body: "T123 T123 T123", project_key: "alpha" });
  const newest = n.send({ from: "sender", to: ["reader"], subject: "new", body: "T123 " + "padding ".repeat(90), project_key: "alpha" }).envelope;
  n.send({ from: "sender", to: ["other"], subject: "T123", body: "private", project_key: "alpha" });
  n.send({ from: "sender", to: ["reader"], subject: "T123", body: "beta:T123", project_key: "alpha" });
  n.send({ from: "sender", to: ["reader"], subject: "T123", body: "other project", project_key: "beta" });
  const named = n.send({ from: "sender", to: ["reader"], subject: "cross", body: "alpha:T456", project_key: "beta" }).envelope;
  n.send({ from: "sender", to: ["reader"], subject: "T1234", body: "prefix", project_key: "alpha" });
  n.store.db.prepare("UPDATE messages SET ts=? WHERE id=?").run("2030-01-01T00:00:00.000Z", newest.id);
  n.store.db.prepare("UPDATE messages SET ts=? WHERE subject='T123' AND body NOT LIKE 'T123 T123%'").run("2031-01-01T00:00:00.000Z");
  const tiny = n.send({ from: "sender", to: ["reader"], subject: "short", body: "T1 T1234567", project_key: "alpha" }).envelope;
  assert.deepEqual(n.searchTasks(["T1","T1234567"], "reader", "alpha").results.map(r => r.message?.id), [tiny.id,tiny.id]);
  const tasks = ["T123", "T456", "T999"];
  const out = n.searchTasks(tasks, "reader", "alpha");
  assert.deepEqual(out.results.map(r => [r.task, r.message?.id]), [["T123", newest.id], ["T456", named.id], ["T999", undefined]]);
  assert.equal(out.results[2].message, null);
  const tied = ["first","second"].map(subject => n.send({ from: "sender", to: ["reader"], subject, body: "T333", project_key: "alpha" }).envelope.id);
  n.store.db.prepare("UPDATE messages SET ts=? WHERE body='T333'").run("2026-01-01T00:00:00.000Z");
  assert.equal(n.searchTasks(["T333"], "reader", "alpha").results[0].message?.id, tied.sort().at(-1));
  for (const invalid of [[], ["T123", "T123"], ["T123 OR T456"], Array.from({length: 11}, (_, i) => "T" + (100 + i))])
    assert.throws(() => n.searchTasks(invalid, "reader", "alpha"), /tasks/i);
  assert.throws(() => n.searchTasks(tasks, "reader", ""), /project/i);
});

// T1067: a task's threads, newest activity first, paged by cursor, and only threads the caller may see.
test("task threads lists the caller's visible threads for a task with counts, unread and a cursor", t => {
  const n = fixture(t);
  const ts = (id: string, at: string) => n.store.db.prepare("UPDATE messages SET ts=? WHERE id=?").run(at, id);
  const a = n.send({ from: "sender", to: ["reader"], subject: "first", body: "about T42", project_key: "alpha" }).envelope;
  const aReply = n.send({ from: "reader", to: ["sender"], subject: "re: first", body: "no ref", reply_to: a.id, thread: a.thread }).envelope;
  const b = n.send({ from: "reader", to: ["sender"], subject: "second", body: "T42 sent by me", project_key: "alpha" }).envelope;
  const c = n.send({ from: "sender", to: ["reader"], subject: "third", body: "T42 again", project_key: "alpha" }).envelope;
  const priv = n.send({ from: "sender", to: ["other"], subject: "private", body: "T42 not yours", project_key: "alpha" }).envelope;
  n.send({ from: "sender", to: ["reader"], subject: "elsewhere", body: "T42 in beta", project_key: "beta" });
  ts(a.id, "2026-01-01T00:00:00.000Z"); ts(aReply.id, "2026-01-05T00:00:00.000Z"); ts(b.id, "2026-01-03T00:00:00.000Z"); ts(c.id, "2026-01-04T00:00:00.000Z");
  ts(priv.id, "2026-01-09T00:00:00.000Z");
  n.markRead([{ id: c.id }], "reader", { mode: "metadata" });
  const all = n.taskThreads("T42", "reader", { project: "alpha" });
  assert.equal(all.next_cursor, null);
  assert.equal(all.threads.find(x => x.id === priv.thread), undefined, "another agent's private thread is not returned");
  assert.deepEqual(all.threads.map(x => [x.id, x.subject, x.last_activity, x.messages, x.unread]), [
    [a.thread, "first", "2026-01-05T00:00:00.000Z", 2, 1],
    [c.thread, "third", "2026-01-04T00:00:00.000Z", 1, 0],
    [b.thread, "second", "2026-01-03T00:00:00.000Z", 1, 0],
  ]);
  assert.equal(n.taskThreads("T42", "reader").threads.length, 4, "without a project, every visible task ref counts");
  assert.deepEqual(n.taskThreads("T42", "other", { project: "alpha" }).threads.map(x => x.id), [priv.thread]);
  const p1 = n.taskThreads("T42", "reader", { project: "alpha", limit: 2 });
  assert.deepEqual(p1.threads.map(x => x.id), [a.thread, c.thread]);
  const p2 = n.taskThreads("T42", "reader", { project: "alpha", limit: 2, cursor: p1.next_cursor! });
  assert.deepEqual([p2.threads.map(x => x.id), p2.next_cursor], [[b.thread], null]);
  for (const bad of [{ limit: 0 }, { limit: 101 }, { cursor: "nope" }, { project: "" }])
    assert.throws(() => n.taskThreads("T42", "reader", bad), { code: "USAGE_ERROR" });
  assert.throws(() => n.taskThreads("T42 OR T1", "reader"), { code: "USAGE_ERROR" });
});

test("leased search returns metadata only across CLI, MCP and library, without changing delivery state", async t => {
  const n = fixture(t);
  for (const a of ["reader", "sender"]) n.registerAgent(a, {});
  const fresh = n.send({ from: "sender", to: ["reader"], subject: "T789 ready", body: "private body", project_key: "alpha" }).envelope;
  const env = { ...process.env, MBX_HOME: n.home, MBX_AGENT: "reader", MBX_CLI: "claude", MBX_NO_DESKTOP: "1", AGENTMBX_DEV: "1" } as Record<string,string>;
  const bin = join(import.meta.dirname, "../bin/agentmbx.js");
  const client = new Client({ name: "claude", version: "test" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], env }));
    await client.callTool({ name: "mbx_whoami", arguments: {} });
    const session = n.store.db.prepare("SELECT session_id FROM sessions WHERE agent='reader' AND session_key IS NOT NULL").get()!.session_id as string;
    const snapshot = () => n.store.db.prepare("SELECT * FROM deliveries ORDER BY msg_id,agent").all();
    const before = snapshot();
    const cli = (...args: string[]) => spawnSync(process.execPath, [bin, "search", "--as", "reader", "--cli", "claude", "--session", session, ...args], { env, encoding: "utf8" });
    const single = cli("T789", "--json");
    assert.equal(single.status, 0, single.stderr);
    const hit = { id: fresh.id, from: fresh.from, ts: fresh.ts, subject: fresh.subject, source: "direct", source_origin: null }; // T913: the reader's copy source
    assert.deepEqual(JSON.parse(single.stdout), [hit]);
    assert.match(cli("T789").stdout, /T789 ready/);
    const tasks = ["T789", "T999"];
    const args = ["--tasks", tasks.join(","), "--project", "alpha", "--json"];
    const batch = cli(...args);
    assert.equal(batch.status, 0, batch.stderr);
    const expected = { schema: "mbx.task-search/v1", results: [{ task:"T789", message:hit }, { task:"T999", message:null }] };
    assert.deepEqual(JSON.parse(batch.stdout), expected);
    const mcp = await client.callTool({ name: "mbx_search", arguments: { tasks, project: "alpha" } });
    assert.deepEqual(mcp.structuredContent, expected);
    const ordinary = await client.callTool({ name: "mbx_search", arguments: { query:"T789" } });
    assert.deepEqual(ordinary.structuredContent, { ids: [fresh.id] });
    const detailed = await client.callTool({ name: "mbx_search", arguments: { query:"T789", metadata:true } });
    assert.deepEqual(detailed.structuredContent, { ids: [fresh.id], messages: [hit] });
    const exact = await client.callTool({ name: "mbx_search", arguments: { query:"private body", exact:true } });
    assert.deepEqual(exact.structuredContent, { matches: [{ id: fresh.id, text: "private body" }] });
    const exactCli = cli("private body", "--exact");
    assert.equal(exactCli.status, 0, exactCli.stderr);
    assert.deepEqual(JSON.parse(exactCli.stdout), { id: fresh.id, text: "private body" });
    const mixed = await client.callTool({ name: "mbx_search", arguments: { tasks, project:"alpha", metadata:true } });
    assert.equal(mixed.isError, true);
    const lib = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { openMailbox } from ${JSON.stringify(new URL("../src/core.ts", import.meta.url).href)};
      const mail = openMailbox({ as:"reader", cli:"claude", session:process.argv[1] });
      try { console.log(JSON.stringify([mail.search("T789"),mail.searchTasks(["T789","T999"],"alpha")])); }
      finally { mail.close(); }`, session], { env, encoding: "utf8" });
    assert.equal(lib.status, 0, lib.stderr);
    assert.deepEqual(JSON.parse(lib.stdout), [[hit],expected]);
    assert.notEqual(cli("T123", ...args).status, 0);
    assert.notEqual(cli("--tasks", "T789", "--json").status, 0);
    const denied = spawnSync(process.execPath, [bin,"search","--as","sender","--cli","claude","--session",session,...args], {env,encoding:"utf8"});
    assert.notEqual(denied.status, 0);
    assert.deepEqual(snapshot(), before);
  } finally { await client.close(); }
});

for (const transport of ["cli", "mcp"] as const) {
  test(`T1136: ${transport} exact search records body disclosure without marking mail read`, async t => {
    const n = fixture(t);
    n.registerAgent("reader", {});
    const draft = buildEnvelope({ from: "sender@alpha", to: ["reader"], subject: "outside", body: "private body" });
    const message = signEnvelope({ ...draft, meta: { ...draft.meta, origin: "external", external_since: "yesterday" } }, "alpha", n.key.publicKey, n.key.privateKey);
    n.store.insertMessage(message, "local", "local", null);
    n.store.addDelivery(message.id, "reader");
    const env = { ...process.env, MBX_HOME: n.home, MBX_AGENT: "reader", MBX_CLI: "claude", MBX_NO_DESKTOP: "1", AGENTMBX_DEV: "1" } as Record<string,string>;
    const bin = join(import.meta.dirname, "../bin/agentmbx.js");
    const client = new Client({ name: "claude", version: "test" });
    let session: string;
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath, args: [bin, "mcp"], env }));
      await client.callTool({ name: "mbx_whoami", arguments: {} });
      session = n.store.db.prepare("SELECT session_id FROM sessions WHERE agent='reader' AND session_key IS NOT NULL").get()!.session_id as string;
      const before = n.store.db.prepare("SELECT * FROM deliveries ORDER BY msg_id,agent").all();
      if (transport === "cli") {
        const exposureBefore = n.store.get(taintKey("claude", session));
        const preload = join(n.home, "fail-exact-commit.mjs");
        writeFileSync(preload, `import { DatabaseSync } from "node:sqlite";
          let exact = false;
          const prepare = DatabaseSync.prototype.prepare;
          DatabaseSync.prototype.prepare = function (sql, ...args) {
            if (sql.includes("FROM messages_fts")) exact = true;
            return prepare.call(this, sql, ...args);
          };
          const exec = DatabaseSync.prototype.exec;
          DatabaseSync.prototype.exec = function (sql, ...args) {
            if (sql === "COMMIT" && exact) throw new Error("injected exact-search commit failure");
            return exec.call(this, sql, ...args);
          };`);
        const failed = spawnSync(process.execPath, [bin, "search", "--as", "reader", "--cli", "claude", "--session", session, "private body", "--exact"],
          { env: { ...env, NODE_OPTIONS: `--import ${preload}` }, encoding: "utf8" });
        assert.notEqual(failed.status, 0);
        assert.equal(failed.stdout, "");
        assert.match(failed.stderr, /injected exact-search commit failure/);
        assert.equal(n.store.get(taintKey("claude", session)), exposureBefore);
      }
      if (transport === "mcp") {
        const result = await client.callTool({ name: "mbx_search", arguments: { query: "private body", exact: true } });
        assert.deepEqual(result.structuredContent, { matches: [{ id: message.id, text: "private body" }] });
      } else {
        const result = spawnSync(process.execPath, [bin, "search", "--as", "reader", "--cli", "claude", "--session", session, "private body", "--exact"], { env, encoding: "utf8" });
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), { id: message.id, text: "private body" });
      }
      assert.equal(readSessionTaint(n.store, "claude", session)?.id, message.id);
      assert.deepEqual(n.store.db.prepare("SELECT * FROM deliveries ORDER BY msg_id,agent").all(), before);
    } finally {
      await client.close();
    }
  });
}
