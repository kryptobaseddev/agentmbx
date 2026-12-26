// T1049: one harness registry. Every harness list is derived from src/harness/registry.ts and equals the list it
// replaced (AC1), and the registry's import graph never reaches node.ts or mcp.ts (AC2).
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { detectCli, HARNESSES, MCP_TIMEOUT_CLIS, PUSH_CLIS, REBINDING_CLIS as REGISTRY_REBINDING, SETUP_CLIS, SHARED_PROCESS_CLIS, sharedConversationCli as registryShared, STATUSLINE_CLIS, STOP_HOOK_CLIS, SUGGEST_CLIS, SYNC_CLIS, type RebindingCli, WAKE_HARNESSES } from "../src/harness/registry.ts";
import { SUGGEST_CLIS as SUGGEST_EXPORT } from "../src/statusline-suggest.ts";
import { CLIS } from "../src/setup.ts";
import { REBINDING_CLIS, sharedConversationCli } from "../src/cli-identity.ts";
import { CURRENT_CAPABILITIES } from "../src/wake-contract.ts";

test("T1049 AC1: each derivation equals the list it replaced", () => {
  assert.deepEqual([...SETUP_CLIS], ["claude", "codex", "opencode", "kimi", "hermes", "grok", "agy"]);
  assert.equal(CLIS, SETUP_CLIS);
  assert.deepEqual([...STATUSLINE_CLIS], ["claude", "codex", "kimi", "opencode", "grok", "copilot", "cursor", "gemini", "agy"]);
  assert.deepEqual([...WAKE_HARNESSES], ["claude", "codex", "opencode", "kimi", "hermes"]);
  assert.deepEqual(Object.keys(CURRENT_CAPABILITIES).sort(), [...WAKE_HARNESSES, "desktop"].sort());
  assert.deepEqual([...REBINDING_CLIS], ["claude", "hermes"]);
  assert.equal(REBINDING_CLIS, REGISTRY_REBINDING);
  assert.equal(sharedConversationCli, registryShared);
  assert.deepEqual(HARNESSES.map((h) => h.id).filter(sharedConversationCli), ["opencode", "agy"]);
  assert.equal(sharedConversationCli("unknown"), false);
});

test("T1080 AC1: the remaining per-feature lists equal the hard-coded lists they replaced", () => {
  assert.deepEqual([...MCP_TIMEOUT_CLIS], ["codex", "opencode", "hermes", "grok"]); // doctor.ts TIMEOUT_CLIS
  assert.deepEqual([...PUSH_CLIS], ["codex", "opencode"]); // node.ts WAKEABLE, mcp.ts noPush
  assert.deepEqual([...SHARED_PROCESS_CLIS], ["codex", "opencode", "agy"]); // cli.ts activity + session hint
  assert.deepEqual([...STOP_HOOK_CLIS].sort(), ["agy", "claude", "codex", "grok", "kimi", "opencode"]); // cli.ts stop handler
  assert.deepEqual([...SUGGEST_CLIS], ["claude", "kimi", "grok"]);
  assert.equal(SUGGEST_EXPORT, SUGGEST_CLIS);
  // status-sync.ts and sync-projection.ts: every setup harness plus cli/unknown (sync-projection gains grok and agy).
  assert.deepEqual([...SYNC_CLIS].sort(), ["agy", "claude", "cli", "codex", "grok", "hermes", "kimi", "opencode", "unknown"]);
  // No literal harness list is left in the files the registry now feeds.
  for (const f of ["src/doctor.ts", "src/node.ts", "src/mcp.ts", "src/statusline-suggest.ts", "src/status-sync.ts", "src/sync-projection.ts", "src/cli.ts"])
    assert.doesNotMatch(readFileSync(f, "utf8"), /\[\s*"(claude|codex|opencode|kimi|grok)",\s*"(codex|opencode|kimi|hermes|grok|agy)"/, f);
});

test("T1080 AC3: REBINDING_CLIS is a harness-id union that still answers any cli string", () => {
  const typed: readonly RebindingCli[] = REGISTRY_REBINDING;
  // @ts-expect-error a non-rebinding harness id is not a RebindingCli
  const bad: RebindingCli = "codex";
  assert.deepEqual([...typed], ["claude", "hermes"]);
  assert.equal(bad, "codex");
  const cli: string = "kimi";
  assert.equal(REGISTRY_REBINDING.includes(cli), false);
});

test("T1049 AC1: detectCli keeps detectHost's former regex chain", () => {
  // The chain it replaced, verbatim from src/mcp.ts before T1049.
  const before = (comm: string, args: string) => /claude/i.test(comm) || /claude/.test(args) ? "claude"
    : /^grok$/i.test(comm) ? "grok"
    : /codex/i.test(args) ? "codex" : /opencode/i.test(args) ? "opencode" : /kimi/i.test(args) ? "kimi" : /hermes/i.test(args) ? "hermes"
    : /^agy$/i.test(comm) ? "agy"
    : "unknown";
  const comms = ["claude", "Claude", "grok", "GROK", "ngrok", "agy", "AGY", "node", "codex", "kimi", "hermes", "opencode", "gemini", ""];
  const args = ["", "claude --resume x", "Claude", "grok \"fix the claude hook\"", "node /x/codex/bin", "opencode serve", "kimi --cwd /x/kimi-tools",
    "hermes chat", "agy", "python /x/HERMES", "/usr/bin/CODEX", "codex --cwd /x/opencode", "copilot", "gemini"];
  for (const c of comms) for (const a of args) assert.equal(detectCli(c, a), before(c, a), `comm=${c} args=${a}`);
});

test("T1049 AC2: the registry's import graph contains no node.ts or mcp.ts", () => {
  const seen = new Set<string>();
  const walk = (file: string) => {
    if (seen.has(file)) return;
    seen.add(file);
    for (const m of readFileSync(file, "utf8").matchAll(/(?:^|\n)\s*(?:import|export)\b[^;]*?\bfrom\s+["'](\.[^"']+)["']|\bimport\(\s*["'](\.[^"']+)["']\s*\)/g)) {
      walk(resolve(dirname(file), m[1] ?? m[2]));
    }
  };
  const registry = resolve("src/harness/registry.ts");
  walk(registry);
  assert.ok(seen.has(registry));
  for (const banned of ["src/node.ts", "src/mcp.ts"]) assert.equal(seen.has(join(process.cwd(), banned)), false, `${banned} reachable from registry.ts`);
});
