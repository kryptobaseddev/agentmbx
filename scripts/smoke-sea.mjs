#!/usr/bin/env node
// Smoke-test a built single executable: node scripts/smoke-sea.mjs build/agentmbx-<platform>-<arch>
// Runs version, init, send, inbox (exercises node:sqlite inside the SEA) and an MCP initialize + tools/list +
// mbx_whoami over stdio, all against a throwaway MBX_HOME. Exits non-zero on the first failure.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

const bin = resolve(process.argv[2] ?? `build/agentmbx-${process.platform}-${process.arch}`);
const home = mkdtempSync(join(tmpdir(), "agentmbx-smoke-"));
const env = { ...process.env, MBX_AGENT: "", MBX_HOME: home, MBX_NO_DESKTOP: "1", MBX_NO_UPDATE_CHECK: "1" };
const run = (...args) => execFileSync(bin, args, { env, encoding: "utf8" }).trim();
const check = (cond, what) => { if (!cond) throw new Error(`smoke failed: ${what}`); console.log(`ok  ${what}`); };

let child;
try {
  const v = run("version");
  check(/^agentmbx \d+\.\d+\.\d+\S* \(sea,/.test(v), `version reports a SEA build: ${v}`);
  check(run("init", "--host", "smoke").includes("host: smoke"), "init");
  // T205: a name no agent has ever held is refused, not created
  const early = spawnSync(bin, ["send", "--as", "alice", "--to", "smoker", "--subject", "smoke test", "-m", "hi"], { env, encoding: "utf8", timeout: 5000 });
  check(early.status === 1 && /not sent: "smoker" is not an agent/.test(early.stderr), "send to a never-held name is refused");
  const id = run("send", "--as", "alice", "--to", "smoker", "--new-mailbox", "--subject", "smoke test", "-m", "hi");
  check(/^[0-9A-Z]{26}$/.test(id), `send -> ${id}`);
  const refused = () => spawnSync(bin, ["inbox", "--as", "smoker"], { env, encoding: "utf8", timeout: 5000 });
  const before = refused();
  check(before.status === 1 && before.stdout === "", "shell name alone cannot read a mailbox");

  child = spawn(bin, ["mcp"], { env: { ...env, MBX_AGENT: "smoker", MBX_CLI: "claude" }, stdio: ["pipe", "pipe", "inherit"] });
  let buf = ""; const waiting = new Map();
  child.stdout.on("data", (d) => {
    buf += d; let i;
    while ((i = buf.indexOf("\n")) >= 0) {
      const line = buf.slice(0, i); buf = buf.slice(i + 1);
      const msg = JSON.parse(line); waiting.get(msg.id)?.(msg); waiting.delete(msg.id);
    }
  });
  let next = 1;
  const rpc = (method, params) => new Promise((res, rej) => {
    const id = next++; const t = setTimeout(() => rej(new Error(`MCP ${method} timed out`)), 15_000);
    waiting.set(id, (m) => { clearTimeout(t); m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result); });
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
  });
  const init = await rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "smoke", version: "1" } });
  check(init.serverInfo?.name === "mbx", `MCP initialize (server ${init.serverInfo?.name} ${init.serverInfo?.version})`);
  child.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) + "\n");
  const tools = (await rpc("tools/list", {})).tools.map((t) => t.name);
  check(tools.includes("mbx_send") && tools.includes("mbx_whoami") && tools.includes("mbx_replay"), `MCP tools/list (${tools.length} tools)`);
  const who = await rpc("tools/call", { name: "mbx_whoami", arguments: {} });
  check(who.structuredContent?.address === "smoker@smoke", `MCP mbx_whoami -> ${who.structuredContent?.address}`);
  const snapshot = () => {
    const db = new DatabaseSync(join(home, "mbx.db"), { readOnly: true });
    try {
      db.exec("BEGIN");
      return JSON.stringify(db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name<>'session_exposures' ORDER BY name").all().map(({ name }) => {
        const where = name === "kv" ? " WHERE k NOT GLOB 'provenance-context:*' AND k NOT GLOB 'taint:*' AND k NOT GLOB 'session-firsthand:*' AND k NOT GLOB 'relay-depth:*'"
          : name === "audit" ? " WHERE event<>'provenance.exposure_observed'" : "";
        return [name, db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"${where}`).all()];
      }));
    } finally { db.close(); }
  };
  const beforeReplay = snapshot();
  const backlog = await rpc("tools/call", { name: "mbx_project", arguments: { view: "backlog" } });
  check(!backlog.isError && Number.isInteger(backlog.structuredContent?.deliveries),
    `MCP backlog uses the embedded worker: ${backlog.content?.[0]?.text}`);
  const counts = JSON.parse(run("inbox", "--as", "smoker", "--backlog", "--json"));
  check(JSON.stringify(counts) === JSON.stringify(backlog.structuredContent), "packaged CLI and MCP backlog counts agree");
  const replay = async (args) => {
    const result = await rpc("tools/call", { name: "mbx_replay", arguments: args });
    check(!result.isError && result.content?.length === 1, "replay returns one successful JSON page");
    const raw = result.content[0].text;
    check(Buffer.byteLength(raw) <= 2048, "replay respects byte bound");
    return JSON.parse(raw);
  };
  const page = await replay({ limit: 1, max_bytes: 2048 });
  check(page.messages.length === 1 && page.messages[0].id === id && typeof page.next_cursor === "string", "held mailbox replay includes delivered fixture");
  const cliPage = JSON.parse(run("replay", "--as", "smoker", "--limit", "1", "--max-bytes", "2048"));
  check(JSON.stringify(cliPage) === JSON.stringify(page), "packaged CLI replay matches actual held MCP page");
  const cliNext = JSON.parse(run("replay", "--as", "smoker", "--cursor", cliPage.next_cursor, "--limit", "1", "--max-bytes", "2048"));
  check(cliNext.messages.length === 0 && !cliNext.has_more, "packaged CLI replay continuation omits prior page");
  const retry = await replay({ limit: 1, max_bytes: 2048 });
  check(JSON.stringify(page) === JSON.stringify(retry), "replay retry preserves page and cursor");
  const diagnostic = JSON.parse(run("diagnostics", "--mailbox", "smoker", "--json"));
  // The held MCP process reports its own build (T183): installed and connector versions are separate fields that agree here.
  const pkg = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
  check(diagnostic.builds.installed.version === pkg && diagnostic.builds.connector.version === pkg && diagnostic.builds.connector.tools?.includes("mbx_replay"),
    "diagnostics reports installed and running connector builds separately");
  check(diagnostic.ownership.state === "held" && diagnostic.messages.unread === 1, "diagnostics observes holder and unread fixture without consuming mail");
  check(!JSON.stringify(diagnostic).includes("smoke test"), "diagnostics omits message subjects and bodies");
  check(snapshot() === beforeReplay, "replay and diagnostics preserve delivery, lease, checkpoint and authority rows");
  const observations = new DatabaseSync(join(home, "mbx.db"), { readOnly: true });
  try {
    // T1160: the replayed body counts as read, so its sender and depth join the reading session's history, and nothing else does.
    const depth = observations.prepare("SELECT v FROM kv WHERE k GLOB 'relay-depth:*'").all().map((r) => JSON.parse(r.v));
    check(depth.length > 0 && depth.every((h) => h.length === 1 && h[0].from === "alice@smoke" && h[0].id === id), "replay records the sender in the relay history");
    check(!!observations.prepare("SELECT 1 FROM kv WHERE k GLOB 'provenance-context:*'").get()
      && !!observations.prepare("SELECT 1 FROM session_exposures").get(), "returned replay bodies record conversation inputs");
  } finally { observations.close(); }
  check(run("inbox", "--as", "smoker").includes("smoke test"), "leased inbox (node:sqlite inside SEA)");
  check(run("read", id, "--as", "smoker").includes("unverified-sender"), "unleased send is labelled at read time");
  check(run("whoami", "--as", "smoker").includes("smoker@smoke"), "leased CLI whoami");
  check(run("ack", id, "--as", "smoker").includes(id), "leased CLI acknowledgement");
  const acknowledged = await replay({ limit: 1, max_bytes: 2048 });
  check(acknowledged.messages[0]?.id === id, "replay retains acknowledged history");
  const completed = await replay({ cursor: acknowledged.next_cursor, limit: 1, max_bytes: 2048 });
  check(completed.messages.length === 0 && !completed.has_more, "completed replay cursor polls without duplicate history");
  const released = await rpc("tools/call", { name: "mbx_identity", arguments: { action: "release" } });
  check(!released.isError, "MCP identity release");
  const after = refused();
  check(after.status === 1 && after.stdout === "", "released MCP cannot authorize CLI access");
  const deniedReplay = spawnSync(bin, ["replay", "--as", "smoker"], { env, encoding: "utf8", timeout: 5000 });
  check(deniedReplay.status === 1 && deniedReplay.stdout === "", "released holder cannot authorize packaged CLI replay");
  console.log("SEA smoke test passed");
} finally {
  if (child && child.exitCode === null) {
    const closed = new Promise(resolve => child.once("close", resolve));
    child.kill();
    const timer = setTimeout(() => child.kill("SIGKILL"), 5000);
    await closed; clearTimeout(timer);
  }
  rmSync(home, { recursive: true, force: true });
}
