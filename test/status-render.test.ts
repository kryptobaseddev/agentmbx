// T1051: one status renderer for the Claude mod, the OpenCode sidebar and the statusline. AC1: every v2 fixture the
// mod ships gives the same identity text on all three surfaces. AC2: the inlined copies cannot drift from
// src/status-render.ts, and the mod still passes `claude plugin validate`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { identityText } from "../src/status-render.ts";
import { STATUS_RENDER_TS } from "../src/status-render-source.ts";
import { hudLine } from "../src/hud.ts";
import { opencodeSidebarSchemaSource, opencodeSidebarSource } from "../src/opencode-sidebar.ts";
import { version } from "../src/version.ts";
import { bandText, renderSections } from "../plugins/claude/hooks/register.js";
import { between, MOD_PATH, SIDEBAR_PATH, sidebarModule, SOURCE_PATH, statusRenderJs, statusRenderTs } from "../scripts/sync-status-render.ts";

const FIXTURES = new URL("../plugins/claude/fixtures/", import.meta.url);
const fixtures = readdirSync(FIXTURES).filter((f) => /^v2-.*\.json$/.test(f)).sort();
const read = (name: string): Record<string, unknown> => JSON.parse(readFileSync(new URL(name, FIXTURES), "utf8")) as Record<string, unknown>;

async function sidebar(t: { after: (fn: () => void) => void }): Promise<{ formatStatusV2: (s: unknown) => string }> {
  const dir = mkdtempSync(join(tmpdir(), "mbx-status-render-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  writeFileSync(join(dir, "status-schema.ts"), opencodeSidebarSchemaSource());
  writeFileSync(join(dir, "tui.ts"), opencodeSidebarSource(version()));
  return await import(join(dir, "tui.ts")) as { formatStatusV2: (s: unknown) => string };
}

/** The identity segment each surface shows: the text after "mbx " up to its surface-specific tail. */
function surfaces(mod: { formatStatusV2: (s: unknown) => string }, snap: Record<string, unknown>): Record<string, string> {
  const harness = snap.harness as { session_id: string };
  return {
    band: bandText(harness.session_id, snap).replace(/^● /, "").split("\n")[0]!,
    sidebar: mod.formatStatusV2(snap),
    statusline: hudLine(snap),
  };
}

test("T1051 AC1: every v2 fixture shows the same identity text on the band, the sidebar and the statusline", async (t) => {
  assert.deepEqual(fixtures, ["v2-bound.json", "v2-unbound.json"]);
  const mod = await sidebar(t);
  const seen: string[] = [];
  for (const name of fixtures) {
    const snap = read(name), want = `mbx ${identityText(snap)}`;
    seen.push(identityText(snap));
    for (const [surface, text] of Object.entries(surfaces(mod, snap))) {
      assert.ok(text === want || text.startsWith(`${want} `), `${name} on ${surface}: ${JSON.stringify(text)} should start with ${JSON.stringify(want)}`);
    }
  }
  assert.deepEqual(seen, ["agentmbx-kimi(builder)", "unbound: no persona"]);
});

test("T1051: three distinct states, and unknown is never shown as unbound", async (t) => {
  const mod = await sidebar(t);
  const bound = read("v2-bound.json"), unbound = read("v2-unbound.json");
  const cases: [string, Record<string, unknown>, string][] = [
    ["bound", bound, "agentmbx-kimi(builder)"],
    ["bound, mailbox wins", { ...bound, mailbox: "agentmbx-dev" }, "agentmbx-dev(builder)"],
    ["unbound with its reason", unbound, "unbound: no persona"],
    ["unbound, lost to another holder", { ...unbound, identity: { name: null, role: null, state: "unbound", lost_to: { name: "axiom-lab-dev", cli: "opencode", session: "ses_eb054f813ffeln2D4EWV1oNkeu" } } }, "unbound: axiom-lab-dev held by opencode ses_eb054f813ffe"],
    ["ambiguous is unknown", { ...unbound, identity: { name: null, role: null, state: "ambiguous", candidates: ["a", "b"] } }, "unknown: ambiguous"],
    ["a state the renderer does not know", { ...unbound, identity: { name: null, role: null, state: "unknown" } }, "unknown"],
    ["bound with no name", { ...bound, identity: { name: null, role: null, state: "bound" } }, "unknown"],
    ["no identity", { ...bound, identity: undefined }, "unknown"],
  ];
  for (const [label, snap, want] of cases) {
    assert.equal(identityText(snap), want, label);
    for (const [surface, text] of Object.entries(surfaces(mod, snap))) {
      assert.ok(text.startsWith(`mbx ${want}`), `${label} on ${surface}: ${JSON.stringify(text)}`);
      if (!want.startsWith("unbound")) assert.doesNotMatch(text, /unbound/, `${label} on ${surface} never says unbound`);
    }
    assert.equal(renderSections(snap)![0]!.replace(/^identity /, "mbx "), `mbx ${want}`, `${label} in the pane`);
  }
  assert.equal(identityText({ ...bound, identity: { name: "evil\u001b[2J", role: "x", state: "bound" } }), "evil [2J(x)", "control characters never reach a terminal");
  assert.equal(identityText(null), "unknown");
  assert.equal(bandText(null, bound), "mbx unknown: no session id", "the daemon was never asked: unknown, not unbound");
});

test("T1051 AC2: the inlined copies match src/status-render.ts, and a changed copy is caught", () => {
  const js = statusRenderJs();
  const mod = readFileSync(MOD_PATH, "utf8");
  assert.equal(between(mod, MOD_PATH).body, js, "plugins/claude/hooks/register.js drifted: run node scripts/sync-status-render.ts");
  const ts = statusRenderTs();
  assert.equal(readFileSync(SIDEBAR_PATH, "utf8"), sidebarModule(ts), "src/status-render-source.ts drifted: run node scripts/sync-status-render.ts");
  assert.equal(STATUS_RENDER_TS, ts);
  assert.ok(opencodeSidebarSource(version()).includes(ts), "setup writes the renderer into the sidebar's tui.ts");
  // the check is not vacuous: an edit to the source, or to a copy, changes what is compared
  const source = readFileSync(SOURCE_PATH, "utf8");
  assert.notEqual(statusRenderJs(source.replace('"no persona"', '"no persona yet"')), between(mod, MOD_PATH).body);
  const edited = mod.replace('"unknown: ambiguous"', '"ambiguous"');
  assert.notEqual(edited, mod);
  assert.notEqual(between(edited, MOD_PATH).body, js);
  assert.throws(() => between(mod.replace("// </status-render>", ""), MOD_PATH), /expected one/);
});

test("T1051 AC2: the mod passes claude plugin validate", (t) => {
  const which = spawnSync("claude", ["--version"], { encoding: "utf8" });
  if (which.error || which.status !== 0) { t.skip("claude CLI unavailable"); return; }
  const r = spawnSync("claude", ["plugin", "validate", new URL("../plugins/claude", import.meta.url).pathname], { encoding: "utf8", timeout: 60_000 });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Validation passed/);
});
