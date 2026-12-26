// T1050: the MCP _meta session-id keys and patterns are registry data, and contextFor reads them from there.
// The extraction itself is covered unchanged by mcp-relay-context, agy-mcp-conversations and opencode-no-meta-context.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { HARNESSES, mcpMetaSessionIds } from "../src/harness/registry.ts";

const UUID = "019a0b1c-2d3e-4f50-8a6b-7c8d9e0f1a2b";

test("T1050 AC1: each adapter names its _meta keys and valid ids", () => {
  assert.deepEqual(HARNESSES.map((h) => h.id).filter((id) => mcpMetaSessionIds(id)), ["codex", "opencode", "agy"]);
  assert.equal(mcpMetaSessionIds("unknown"), undefined);
  const codex = mcpMetaSessionIds("codex")!, opencode = mcpMetaSessionIds("opencode")!, agy = mcpMetaSessionIds("agy")!;
  assert.deepEqual(codex.keys, ["threadId"]);
  assert.deepEqual(opencode.keys, ["ai.opencode/sessionID", "sessionID"]);
  assert.deepEqual(agy.keys, ["antigravity.google/conversation_id"]);
  assert.deepEqual([codex.root, opencode.root, agy.root], [undefined, undefined, "antigravity.google/root_conversation_id"]);
  for (const s of [codex, agy]) {
    assert.ok(s.pattern.test(UUID) && s.pattern.test(UUID.toUpperCase()));
    for (const bad of ["", "ses_abc", `${UUID}x`, `x${UUID}`]) assert.equal(s.pattern.test(bad), false, bad);
  }
  assert.ok(opencode.pattern.test("ses_abc123"));
  for (const bad of ["ses_", UUID, "ses_a/b", `ses_${"a".repeat(129)}`]) assert.equal(opencode.pattern.test(bad), false, bad);
});

test("T1050 AC1: contextFor reads _meta only through the registry source", () => {
  const src = readFileSync("src/mcp.ts", "utf8");
  const start = src.indexOf("const contextFor = (extra: unknown)");
  assert.ok(start > 0);
  const body = src.slice(start, src.indexOf("\n  };", start));
  assert.match(body, /mcpMetaSessionIds\(env\.cli\)/);
  assert.doesNotMatch(body, /meta\?*\.(?:threadId|sessionID|\[["'])/);
});

test("T1117: a harness name found on Object.prototype has no session-id source and does not throw", () => {
  for (const name of ["constructor", "toString", "__proto__", "hasOwnProperty"]) assert.equal(mcpMetaSessionIds(name), undefined);
});
