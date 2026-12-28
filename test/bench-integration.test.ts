// T942: the integration benchmark's percentiles are nearest-rank over the timed samples.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stats } from "../bench/integration.ts";

test("bench stats: nearest-rank p50, p95 and max", () => {
  const xs = Array.from({ length: 30 }, (_, i) => 30 - i); // 30..1, unsorted on purpose
  assert.deepEqual(stats(xs), { n: 30, p50: 15, p95: 29, p99: 30, max: 30 });
  assert.deepEqual(stats([7]), { n: 1, p50: 7, p95: 7, p99: 7, max: 7 });
});

test("T869: a running Linux daemon has no control socket, forced MCP falls back and RPC has no timings", { skip: process.platform !== "linux" }, t => {
  const root = mkdtempSync(join(tmpdir(), "mbx-linux-")), json = join(root, "results.json");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  execFileSync(process.execPath, ["bench/integration.ts", "--only", "rpc,mcp,cold,hook,e2e", "--n", "1", "--json", json],
    { env: { PATH: process.env.PATH, HOME: root, TMPDIR: root }, timeout: 60000 });
  const { current } = JSON.parse(readFileSync(json, "utf8"));
  assert.deepEqual(current["MBXRPC1 send"], { na: "no daemon control socket" });
  assert.deepEqual(current["Claude relay hooks"], { na: "no daemon control socket" });
  assert.equal(current["Claude prompt hook, node path (MBX_HOOK_FASTPATH=0)"].n, 1);
  assert.equal(current["Claude post-tool hook, claude-posttool.sh (nothing new)"].n, 1);
  for (const tool of ["mbx_inbox", "mbx_send"]) {
    assert.equal(current[`MCP ${tool} (in-process)`].n, 1);
    assert.equal(current[`MCP ${tool} (in-process fallback)`].n, 1);
  }
  assert.equal(current["MCP cold start to initialize (in-process fallback)"].n, 1);
  assert.equal(current["E2E send to wake (in-process fallback)"].n, 1);
  assert.ok(!Object.keys(current).some(name => name.includes("relay shim")));
});
