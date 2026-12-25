import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
// @ts-expect-error plain ESM script without types
import { surfaces, check } from "../scripts/capability-inventory.mjs";

test("T846: the capability inventory reads every surface kind from source", () => {
  const all = surfaces() as { kind: string; name: string }[];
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
  assert.deepEqual(family("receipts"), ["cli:receipts subscribe", "cli:receipts subscription", "cli:receipts unsubscribe"]);
  assert.deepEqual(family("agent-lease"), ["cli:agent-lease renew", "cli:agent-lease show"]);
  assert.ok(family("owner").includes("cli:owner attest"));
  assert.deepEqual(family("archive"), []);
});

test("T846: every surface has a keep/consolidate/remove verdict with a reason, and no verdict outlives its surface", () => {
  assert.deepEqual(check(), []);
});

const script = join(import.meta.dirname, "../scripts/capability-inventory.mjs");
function run(file: string, flag: string, status = 0) {
  const result = spawnSync(process.execPath, [file, flag], { encoding: "utf8", maxBuffer: 2 ** 22 });
  assert.equal(result.status, status, result.stderr);
  return JSON.parse(result.stdout);
}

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
  assert.ok(Buffer.byteLength(JSON.stringify(summary)) < 1024);
});

test("T916: missing verdicts fail summary without reading test bodies or promoting text matches", t => {
  const root = mkdtempSync(join(tmpdir(), "mbx-inventory-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ["scripts", "src", "test"]) mkdirSync(join(root, dir));
  const fixture = join(root, "scripts/capability-inventory.mjs");
  copyFileSync(script, fixture);
  for (const name of ["cli", "mcp", "http", "relay"]) writeFileSync(join(root, "src", name + ".ts"), "");
  writeFileSync(join(root, "src/http.ts"), 'post(node, peer.addr, "/v2/envelopes", body);');
  // The test directory is listable but reading this entry as a file would fail.
  mkdirSync(join(root, "test/placeholder.test.ts"));
  symlinkSync(join(root, "scripts"), join(root, "linked"), "junction");
  const alias = join(root, "linked/capability-inventory.mjs");
  const summary = run(alias, "--summary", 1);
  assert.equal(summary.total, 4);
  assert.equal(summary.integrityErrors, 4);
  assert.equal(summary.withoutTestLinks, 4);
  writeFileSync(join(root, "test/match.test.ts"), 'import "../src/cli.ts";');
  const full = run(fixture, "--json");
  assert.ok(full.surfaces.every((row: { coverage: string }) => row.coverage !== "runtime-tested"));
  const surfaces = Object.fromEntries(full.surfaces.map(({ id }: { id: string }) =>
    [id, { verdict: "keep", reason: "fixture", review: "inventoried", tests: [] }]));
  mkdirSync(join(root, "inventory"));
  writeFileSync(join(root, "inventory/verdicts.json"), JSON.stringify({ surfaces }));
  const checked = spawnSync(process.execPath, [alias, "--check"], { encoding: "utf8" });
  assert.equal(checked.status, 0, checked.stderr);
  assert.match(checked.stdout, /^ok: 4 surfaces, all with verdicts/);
});
