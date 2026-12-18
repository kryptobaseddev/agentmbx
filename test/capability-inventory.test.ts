import { test } from "node:test";
import assert from "node:assert/strict";
// @ts-expect-error plain ESM script without types
import { surfaces, check } from "../scripts/capability-inventory.mjs";

test("T846: the capability inventory reads every surface kind from source", () => {
  const all = surfaces() as { kind: string; name: string }[];
  const kinds = new Set(all.map(s => s.kind));
  for (const k of ["cli", "mcp-tool", "mcp-resource", "mcp-prompt", "daemon-http", "relay-http", "cloud-endpoint", "daemon-job", "module"]) assert.ok(kinds.has(k), `no ${k} surfaces found`);
  const names = new Set(all.map(s => s.name));
  for (const n of ["send", "mbx_inbox", "mbx://guide", "/v1/status", "src/mcp-relay.ts"]) assert.ok(names.has(n), `${n} missing`);
});

test("T846: every surface has a keep/consolidate/remove verdict with a reason, and no verdict outlives its surface", () => {
  assert.deepEqual(check(), []);
});
