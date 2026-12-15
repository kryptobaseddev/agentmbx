// T803: `agentmbx doctor --json` is the agentmbx.doctor/v1 contract cleo doctor reads (ADR-100 2.1). One JSON object on
// stdout, stable ids that do not follow label wording, status = worst severity, exit 0 ok / 1 fail / 2 warn.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { MbxNode } from "../src/node.ts";
import { DOCTOR_SCHEMA, doctorExitCode, doctorJson, doctorStatus, storeBusyChecks, type Check } from "../src/doctor.ts";
import { version } from "../src/version.ts";

const CLI = resolve("bin/agentmbx.js");
/** A loopback port nothing listens on (fetch refuses "bad" ports like 1 before connecting, so pick a real one). */
const closedPort = (): number => Number(spawnSync(process.execPath, ["-e",
  "const s=require('node:net').createServer().listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>console.log(p))})"], { encoding: "utf8" }).stdout.trim());
const ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const SEVERITIES = new Set(["ok", "info", "warn", "fail"]);

function fixture(t: { after: (fn: () => void) => void }) {
  const root = mkdtempSync(join(tmpdir(), "mbx-doctor-json-"));
  const home = join(root, "home"), mbx = join(root, "mbx");
  t.after(() => rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  new MbxNode(mbx, { host: "alpha", port: closedPort() }).close(); // nothing listens there: the daemon check is a refused fail
  return { home, mbx, env: { ...process.env, AGENTMBX_DEV: "1", HOME: home, MBX_HOME: mbx, MBX_NO_DESKTOP: "1" } };
}

/** The contract every doctor --json document satisfies, whatever this machine's state. */
function assertContract(doc: Record<string, unknown>) {
  assert.deepEqual(Object.keys(doc), ["schema", "version", "host", "status", "checks"]);
  assert.equal(doc.schema, DOCTOR_SCHEMA);
  assert.equal(doc.version, version());
  assert.ok(["ok", "warn", "fail"].includes(doc.status as string));
  const checks = doc.checks as Record<string, unknown>[];
  assert.ok(Array.isArray(checks) && checks.length > 0);
  const keys = new Set<string>();
  for (const c of checks) {
    assert.match(c.id as string, ID, JSON.stringify(c));
    assert.ok(SEVERITIES.has(c.severity as string), JSON.stringify(c));
    assert.equal(typeof c.label, "string");
    assert.ok(c.fix === undefined || (typeof c.fix === "string" && c.fix.length > 0), "fix is a command or omitted");
    assert.ok(c.subject === undefined || typeof c.subject === "string");
    if (c.fix_command !== undefined) {
      assert.ok(typeof c.fix === "string", "fix_command only accompanies a prose fix");
      assert.ok(Array.isArray(c.fix_command) && c.fix_command.length > 1 && c.fix_command.every((a: unknown) => typeof a === "string" && a.length > 0));
      assert.equal(c.fix_command[0], "agentmbx");
    }
    for (const k of Object.keys(c)) assert.ok(["id", "subject", "severity", "label", "fix", "fix_command"].includes(k), `unexpected key ${k}`);
    const key = `${c.id}\0${c.subject ?? ""}`;
    assert.ok(!keys.has(key), `id ${c.id} repeats for subject ${c.subject ?? "(none)"}`);
    keys.add(key);
  }
  const worst = checks.some((c) => c.severity === "fail") ? "fail" : checks.some((c) => c.severity === "warn") ? "warn" : "ok";
  assert.equal(doc.status, worst, "status is the worst severity");
}

test("status is the worst severity and maps to the exit code; info counts as ok", () => {
  const c = (id: string, level: Check["level"]): Check => ({ id, level, label: id });
  assert.equal(doctorStatus([c("a", "ok"), c("b", "info")]), "ok");
  assert.equal(doctorStatus([c("a", "ok"), c("b", "warn"), c("c", "info")]), "warn");
  assert.equal(doctorStatus([c("a", "warn"), c("b", "fail")]), "fail");
  assert.deepEqual([doctorExitCode("ok"), doctorExitCode("warn"), doctorExitCode("fail")], [0, 2, 1]);
  const doc = doctorJson([{ id: "statusline", subject: "claude", level: "warn", label: "claude: x", fix: "agentmbx setup --only skill", fixArgv: ["agentmbx", "setup", "--only", "skill"] },
    { id: "mcp-orphans", level: "warn", label: "y", fix: "reconnect affected harness MCP connections" }, c("skill", "ok")], "alpha");
  assert.deepEqual(doc.checks, [
    { id: "statusline", subject: "claude", severity: "warn", label: "claude: x", fix: "agentmbx setup --only skill", fix_command: ["agentmbx", "setup", "--only", "skill"] },
    { id: "mcp-orphans", severity: "warn", label: "y", fix: "reconnect affected harness MCP connections" },
    { id: "skill", severity: "ok", label: "skill" }]);
  assert.equal(doc.host, "alpha");
  assertContract(doc as unknown as Record<string, unknown>);
});

test("ids do not come from label text: the busy-store family keeps its ids", () => {
  const checks = storeBusyChecks(mkdtempSync(join(tmpdir(), "mbx-doctor-json-busy-")), new Error("database is locked"));
  assert.equal(checks[0].id, "store-busy");
  for (const ch of checks) assert.match(ch.id, ID);
});

test("doctor --json prints one agentmbx.doctor/v1 object and exits by its status", (t) => {
  const { env } = fixture(t);
  const r = spawnSync(process.execPath, [CLI, "doctor", "--json"], { encoding: "utf8", env, timeout: 120_000 });
  const doc = JSON.parse(r.stdout); // the whole of stdout is one JSON document
  assertContract(doc);
  assert.equal(doc.host, "alpha");
  assert.equal(r.status, doctorExitCode(doc.status), r.stderr);
  const ids = new Set(doc.checks.map((c: { id: string }) => c.id));
  for (const id of ["agentmbx-version", "host-initialized", "daemon", "skill"]) assert.ok(ids.has(id), `missing ${id}`);
  const daemon = doc.checks.find((c: { id: string }) => c.id === "daemon");
  assert.equal(daemon.severity, "fail");
  assert.deepEqual(daemon.fix_command, ["agentmbx", "daemon", "install"], "a refused port: the fix is exactly one command");
  const skill = doc.checks.find((c: { id: string }) => c.id === "skill");
  assert.equal(skill.fix_command, undefined, "a fix that offers a choice has no fix_command");
  assert.equal(r.status, 1);

  const text = spawnSync(process.execPath, [CLI, "doctor"], { encoding: "utf8", env, timeout: 120_000 });
  assert.throws(() => JSON.parse(text.stdout), "text output is unchanged without --json");
  assert.equal(text.status, 1, "text mode still exits 1 only on a fail");
});

test("doctor --json refuses --fix and prints nothing on stdout", (t) => {
  const { env } = fixture(t);
  const r = spawnSync(process.execPath, [CLI, "doctor", "--json", "--fix"], { encoding: "utf8", env, timeout: 60_000 });
  assert.notEqual(r.status, 0);
  assert.equal(r.stdout, "");
  assert.match(r.stderr, /read-only/);
});

test("a locked store still yields a valid doctor --json document with store-busy", async (t) => {
  const { env, mbx } = fixture(t);
  const code = "const {DatabaseSync}=require('node:sqlite');const d=new DatabaseSync(process.argv[1]);d.exec('BEGIN IMMEDIATE');console.log('held');process.stdin.on('data',()=>{d.exec('COMMIT');process.exit(0)});setTimeout(()=>process.exit(0),60000);";
  const holder = spawn(process.execPath, ["-e", code, join(mbx, "mbx.db")], { stdio: ["pipe", "pipe", "inherit"] });
  t.after(() => holder.kill());
  await new Promise<void>((ok) => holder.stdout!.once("data", () => ok()));
  const r = await new Promise<{ status: number | null; stdout: string; stderr: string }>((ok) => {
    const child = spawn(process.execPath, [CLI, "doctor", "--json"], { env });
    let stdout = "", stderr = "";
    child.stdout.on("data", (d) => { stdout += d; }); child.stderr.on("data", (d) => { stderr += d; });
    child.on("close", (status) => ok({ status, stdout, stderr }));
  });
  await new Promise<void>((ok) => { holder.once("close", () => ok()); holder.stdin!.write("go\n"); });
  const doc = JSON.parse(r.stdout);
  assertContract(doc);
  assert.equal(doc.host, "alpha", "the host comes from config.json, not the locked store");
  assert.equal(doc.status, "fail");
  assert.ok(doc.checks.some((c: { id: string; severity: string }) => c.id === "store-busy" && c.severity === "fail"), r.stdout);
  assert.equal(r.status, 1, r.stderr);
  assert.doesNotMatch(r.stderr, /at .*store\.ts/, "no stack trace");
});
