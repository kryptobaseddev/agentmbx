import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REMOTE_HELP } from "../src/remote.ts";
// @ts-expect-error plain ESM script without types
import { surfaces, check } from "../scripts/capability-inventory.mjs";

test("T846: the capability inventory reads every surface kind from source", () => {
  const all = surfaces({ discoverTests: false }) as { kind: string; name: string }[];
  const kinds = new Set(all.map(s => s.kind));
  for (const k of ["cli", "mcp-tool", "mcp-resource", "mcp-prompt", "daemon-http", "relay-http", "cloud-endpoint", "daemon-job", "module"]) assert.ok(kinds.has(k), `no ${k} surfaces found`);
  const names = new Set(all.map(s => s.name));
  for (const n of ["send", "mbx_inbox", "mbx://guide", "/v1/status", "src/mcp-relay.ts"]) assert.ok(names.has(n), `${n} missing`);
});

test("T934: the daemon inventory includes both envelope versions exactly once", () => {
  const all = surfaces({ discoverTests: false }) as { kind: string; name: string }[];
  const paths = all.filter(s => s.kind === "daemon-http").map(s => s.name);
  assert.deepEqual(paths.filter(p => p.endsWith("/envelopes")), ["/v1/envelopes", "/v2/envelopes"]);
  assert.ok(!all.some(s => s.kind === "relay-http" && s.name === "/v2/"), "a version prefix is not an endpoint");
});

test("T859: grouped CLI actions have separate verdicts without treating flag values as commands", () => {
  const rows = surfaces({ discoverTests: false }) as { id: string }[];
  const family = (name: string) => rows.filter(r => r.id.startsWith("cli:" + name + " ")).map(r => r.id);
  assert.deepEqual(family("receipts"), ["cli:receipts recent", "cli:receipts subscribe", "cli:receipts subscription", "cli:receipts unsubscribe"]);
  assert.deepEqual(family("agent-lease"), ["cli:agent-lease renew", "cli:agent-lease show"]);
  assert.ok(family("owner").includes("cli:owner attest"));
  assert.deepEqual(family("archive"), []);
});

test("T1115: local dispatch, HELP and reviewed rows stay in sync", () => {
  const all = surfaces({ discoverTests: false }) as { kind: string; name: string; id: string }[];
  const names = new Set(all.filter(s => s.kind === "cli").map(s => s.name));
  for (const command of ["help", "daemon uninstall", "retention off", "retention set", "hook stop",
    "statusline suggest", "relay serve", "relay keygen", "relay rotate-epoch", "relay quarantine"])
    assert.ok(names.has(command), command);
  for (const alias of ["-v", "--version", "-h", "--help", "statusline claude", "agent-lease --as"])
    assert.ok(!names.has(alias), alias);

  const source = readFileSync(join(import.meta.dirname, "../src/cli.ts"), "utf8");
  const routed = JSON.parse(source.match(/^const RELAY_SERVER_COMMANDS = (\[.*\]);/m)![1]) as string[];
  const server = source.match(/^async function relayServerCommand\([\s\S]*?^}/m)![0];
  assert.deepEqual(new Set(routed), new Set([...server.matchAll(/\bsub [!=]== "([^"]+)"/g)].map(m => m[1])));

  const changed = all.filter(s => s.name !== "hook stop" && s.name !== "help");
  changed.push({ kind: "cli", name: "hook invented", id: "cli:hook invented" });
  const drift = check(changed);
  assert.ok(drift.includes("missing CLI help: hook stop"));
  assert.ok(drift.includes("missing CLI help: help"));
  assert.ok(drift.includes("missing CLI dispatch: hook invented"));
  assert.ok(drift.includes("no verdict: cli:hook invented"));
});

test("T1093: remote help, dispatch and the inventory cover the same commands exactly once", () => {
  const source = readFileSync(join(import.meta.dirname, "../src/remote.ts"), "utf8");
  const dispatch = [...source.matchAll(/^ *(?:if \(sub === |case )"([^"]+)"/gm)].map(m => "remote " + m[1]).sort();
  const help = [...REMOTE_HELP.matchAll(/^ +agentmbx (remote [a-z0-9-]+)/gm)].map(m => m[1]).sort();
  assert.ok(dispatch.includes("remote send") && dispatch.includes("remote call"));
  assert.deepEqual(help, dispatch);
  const all = surfaces({ discoverTests: false }) as { kind: string; name: string; module: string }[];
  const remote = all.filter(s => s.kind === "cli" && s.name.startsWith("remote "));
  assert.deepEqual(remote.map(s => s.name).sort(), dispatch);
  assert.ok(remote.every(s => s.module === "src/remote.ts"));
});

test("T846: every surface has a keep/consolidate/remove verdict with a reason, and no verdict outlives its surface", () => {
  assert.deepEqual(check(), []);
});

const script = join(import.meta.dirname, "../scripts/capability-inventory.mjs");
test("T16821: default-off signed receipt endpoint and its native builder have truthful distinct verdicts", () => {
  const lookup = (id: string) => {
    const r = spawnSync(process.execPath,[script,"--surface",id],{encoding:"utf8",maxBuffer:2**22});
    assert.equal(r.status,0,r.stderr);
    return JSON.parse(r.stdout);
  };
  const endpoint=lookup("cloud-endpoint:/v1/host/session-presence");
  assert.equal(endpoint.integrityErrors,0);
  assert.equal(endpoint.surface.coverage,"historical-test-only");
  assert.match(endpoint.surface.detail,/serving or runtime status is not inferred/);
  assert.match(endpoint.surface.reason,/Explicit default-off single signed receipt submission/);
  const module=lookup("module:src/nexus-session-presence.ts");
  assert.equal(module.integrityErrors,0);
  assert.deepEqual(module.surface.tests,["mcp.test.ts","nexus-session-presence.test.ts"]);
});

function run(file: string, flag: string, status = 0) {
  const result = spawnSync(process.execPath, [file, flag], { encoding: "utf8", maxBuffer: 2 ** 22 });
  assert.equal(result.status, status, result.stderr);
  return JSON.parse(result.stdout);
}

test("T877: the mailbox query classification table is not evidence of module imports or job calls", () => {
  const file = "project-mailbox.test.ts";
  type Row = { id: string; tests: string[] };
  const report = run(script, "--json");
  const candidates = surfaces() as Row[];
  for (const rows of [candidates, report.surfaces as Row[]]) {
    const links = new Map(rows.map(row => [row.id, row.tests]));
    for (const name of ["cli", "mcp", "lead-controls", "lead-escalation", "loop-detector", "persona-gc",
      "probe", "project-inbox", "prompt-hook", "diagnostics", "handoff", "hud"]) {
      assert.equal(links.get("module:src/" + name + ".ts")?.includes(file), false, name);
    }
    assert.equal(links.get("daemon-job:surfaceStrandedToLead@60s")?.includes(file), false);
    assert.ok(links.get("daemon-job:surfaceStrandedToLead@60s")?.includes("lead-escalation.test.ts"));
    assert.ok(links.get("module:src/project-ledger.ts")?.includes(file));
    assert.ok(links.get("module:src/project-mailbox.ts")?.includes(file));
    assert.ok(links.get("module:src/harness/registry.ts")?.includes("harness-registry.test.ts"));
  }
  assert.ok(candidates.find(r => r.id === "module:src/core.ts")?.tests.includes("inbox-backlog.test.ts"));
  assert.ok(candidates.find(r => r.id === "module:src/persona-gc.ts")?.tests.includes("project-inbox.test.ts"));
  assert.ok(!report.gaps.some((g: { id: string }) => g.id === "project-mailbox-test-static-scan"));
});

test("T1032: the public RPC verbs have individual verdicts and reviewed test links", () => {
  const rows: { kind: string; name: string; module: string; tests: string[]; coverage: string }[] = run(script, "--json").surfaces;
  const rpc = rows.filter(row => row.kind === "daemon-rpc");
  assert.deepEqual(rpc.map(row => row.name).sort(), [
    "ack", "agents", "identity.claim", "identity.list", "identity.release", "identity.result", "inbox", "read", "reply", "rpc.methods", "search.tasks", "send", "session.join", "status", "task.threads", "version",
  ]);
  for (const row of rpc) {
    assert.equal(row.module, "src/daemon-rpc.ts");
    assert.ok(row.tests.includes("daemon-rpc.test.ts"), row.name);
  }
  for (const row of rows) assert.equal(row.coverage, row.tests.length ? "historical-test-only" : "untested", row.name);
  const report = spawnSync(process.execPath, [script], { encoding: "utf8" });
  assert.equal(report.status, 0, report.stderr);
  assert.match(report.stdout, /\| daemon-rpc \| 16 \| 16 \| 0 \|/);
  assert.match(report.stdout, /historical-test-only/);
  assert.doesNotMatch(report.stdout, /runtime-tested/);
});

test("T916: summary counts agree with the full report and keep the evidence reachable", () => {
  const summary = run(script, "--summary"), full = run(script, "--json");
  const rows: { verdict: string; review: string; tests: string[] }[] = full.surfaces;
  assert.equal(summary.total, rows.length);
  assert.equal(summary.namedGaps, full.gaps.length);
  assert.equal(summary.pendingReview, rows.filter(r => r.review === "inventoried").length);
  assert.equal(summary.withoutTestLinks, rows.filter(r => !r.tests.length).length);
  for (const v of ["keep", "consolidate", "remove"])
    assert.equal(summary.verdicts[v], rows.filter(r => r.verdict === v).length);
  assert.equal(summary.integrityErrors, 0);
  assert.match(summary.full, /capability-inventory\.mjs --json$/);
  assert.match(summary.lookup, /--surface <kind>:<name>$/);
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) < 1024);
});

test("T1032: exact inventory lookup preserves the entire row and refuses partial or missing IDs", () => {
  const full = run(script, "--json");
  for (const id of ["daemon-rpc:identity.release", "cli:identity claim", "module:src/mcp.ts", "module:src/harness/registry.ts"]) {
    const result = spawnSync(process.execPath, [script, "--surface", id], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    const one = JSON.parse(result.stdout);
    assert.equal(one.surface.id, id);
    assert.deepEqual(one.surface, full.surfaces.find((row: { id: string }) => row.id === id));
    assert.equal(one.namedGaps, full.gaps.length);
    assert.equal(one.integrityErrors, 0);
    assert.equal(one.surfaces, undefined);
  }
  for (const args of [[], ["--json"], ["daemon-rpc:identity"], ["cli:identity", "claim"]]) {
    const result = spawnSync(process.execPath, [script, "--surface", ...args], { encoding: "utf8" });
    assert.equal(result.status, 1);
    assert.ok(result.stdout.length < 256);
  }
});

test("T916: missing verdicts fail summary without reading test bodies or promoting text matches", t => {
  const root = mkdtempSync(join(tmpdir(), "mbx-inventory-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["scripts", "src", "test"]) mkdirSync(join(root, dir));
  const fixture = join(root, "scripts/capability-inventory.mjs");
  copyFileSync(script, fixture);
  for (const name of ["cli", "mcp", "http", "relay"]) writeFileSync(join(root, "src", name + ".ts"), "");
  const rpc = join(root, "src/daemon-rpc.ts");
  writeFileSync(rpc, 'export const RPC_VERBS = ["example.read"] as const;');
  writeFileSync(join(root, "src/http.ts"), 'post(node, peer.addr, "/v2/envelopes", body);');
  // The test directory is listable but reading this entry as a file would fail.
  mkdirSync(join(root, "test/placeholder.test.ts"));
  symlinkSync(join(root, "scripts"), join(root, "linked"), "junction");
  const alias = join(root, "linked/capability-inventory.mjs");
  const summary = run(alias, "--summary", 1);
  assert.equal(summary.total, 6);
  assert.equal(summary.integrityErrors, 6);
  assert.equal(summary.withoutTestLinks, 6);
  writeFileSync(join(root, "test/match.test.ts"), 'import "../src/cli.ts";');
  const full = run(fixture, "--json");
  assert.ok(full.surfaces.every((row: { coverage: string }) => row.coverage === "untested"));
  const surfaces = Object.fromEntries(full.surfaces.map(({ id }: { id: string }) =>
    [id, { verdict: "keep", reason: "fixture", review: "inventoried", tests: [] }]));
  mkdirSync(join(root, "inventory"));
  writeFileSync(join(root, "inventory/verdicts.json"), JSON.stringify({ surfaces }));
  const checked = spawnSync(process.execPath, [alias, "--check"], { encoding: "utf8" });
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stdout, /^ok: 6 surfaces, all with verdicts/);
  mkdirSync(join(root, "src/nested"));
  writeFileSync(join(root, "src/nested/cli.ts"), "");
  const nested = spawnSync(process.execPath, [alias, "--check"], { encoding: "utf8" });
  assert.equal(nested.status, 1);
  assert.match(nested.stderr, /no verdict: module:src\/nested\/cli\.ts/);
  rmSync(join(root, "src/nested/cli.ts"));
  writeFileSync(rpc, 'export const RPC_VERBS = ["example.write"] as const;');
  const drift = spawnSync(process.execPath, [alias, "--check"], { encoding: "utf8" });
  assert.equal(drift.status, 1);
  assert.match(drift.stderr, /no verdict: daemon-rpc:example\.write/);
  assert.match(drift.stderr, /no longer has: daemon-rpc:example\.read/);
});
