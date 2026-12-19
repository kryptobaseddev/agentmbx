#!/usr/bin/env node
// T846: source-owned AgentMBX capability inventory. Every surface is read from source, so the list cannot drift:
// CLI commands (the HELP text), MCP tools, resources and prompts (registrations), daemon HTTP routes,
// relay routes, cloud endpoints this client calls, daemon background jobs and every src module.
// Verdicts (keep / consolidate / remove, with a reason and review state) live in inventory/verdicts.json.
//   node scripts/capability-inventory.mjs           print the inventory as markdown
//   node scripts/capability-inventory.mjs --json    print it as JSON
//   node scripts/capability-inventory.mjs --check   exit 1 if a surface has no verdict or a verdict names no surface
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = f => readFileSync(join(root, f), "utf8");
const srcFiles = readdirSync(join(root, "src")).filter(f => f.endsWith(".ts")).sort();
const testFiles = readdirSync(join(root, "test")).filter(f => f.endsWith(".test.ts")).sort();
const testText = Object.fromEntries(testFiles.map(f => [f, read(`test/${f}`)]));
const uniq = a => [...new Set(a)];
const testsMatching = re => testFiles.filter(f => re.test(testText[f]));
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function surfaces() {
  const out = [];
  const add = (kind, name, module, tests, detail = "") => out.push({ id: `${kind}:${name}`, kind, name, module, tests, detail });

  // CLI: the first one or two words of each "agentmbx …" line in HELP (a second word counts when it is a plain subcommand).
  const cli = read("src/cli.ts");
  const help = cli.slice(cli.indexOf("const HELP = `"), cli.indexOf("`;", cli.indexOf("const HELP = `")));
  const cmds = uniq([...help.matchAll(/agentmbx ((?:[a-z][a-z0-9-]*)(?:[ |](?!agentmbx)[a-z][a-z0-9-]*)?)/g)].map(m => m[1])
    .flatMap(c => { if (c.includes("|")) return c.split("|"); const [a, b] = c.split(" "); return b && !/^(and|then|on|the|or|in|to|with|is|runs?)$/.test(b) ? [`${a} ${b}`] : [a]; }));
  for (const c of cmds.sort()) {
    const words = c.split(" ");
    const re = new RegExp(`["'\`](?:${esc(words[0])})["'\`][^\\n]*${words[1] ? `["'\`]${esc(words[1])}["'\`]` : ""}|agentmbx ${esc(c)}\\b|bin/agentmbx\\.js"?\\)?,?\\s*\\[?[^\\n]*["']${esc(words[0])}["']${words[1] ? `,\\s*["']${esc(words[1])}["']` : ""}`);
    add("cli", c, "src/cli.ts", testsMatching(re));
  }

  // MCP: tools, resources and prompts registered by the server (the probe registrations near the top are excluded by line).
  const mcp = read("src/mcp.ts");
  const body = mcp.slice(mcp.indexOf("server.registerTool(\"mbx_identity\""));
  for (const m of body.matchAll(/server\.registerTool\("([a-z_]+)"/g)) add("mcp-tool", m[1], "src/mcp.ts", testsMatching(new RegExp(`["']${m[1]}["']`)));
  for (const m of body.matchAll(/server\.registerResource\("[^"]+", "([^"]+)"/g)) add("mcp-resource", m[1], "src/mcp.ts", testsMatching(new RegExp(esc(m[1]))));
  for (const m of body.matchAll(/server\.registerPrompt\("([a-z_]+)"/g)) add("mcp-prompt", m[1], "src/mcp.ts", testsMatching(new RegExp(`["']${m[1]}["']`)));

  // HTTP: daemon routes (http.ts) and relay routes (relay.ts), each tested if a test names the path.
  for (const [file, kind] of [["src/http.ts", "daemon-http"], ["src/relay.ts", "relay-http"]])
    for (const p of uniq([...read(file).matchAll(/pathname (?:===|\.startsWith\()\s*"(\/[^"]+)"/g)].map(m => m[1])).sort())
      add(kind, p, file, testsMatching(new RegExp(esc(p))));

  // Cloud endpoints this client calls (served by the agentmbx-cloud repo, not this one).
  for (const f of srcFiles) for (const p of uniq([...read(`src/${f}`).matchAll(/"(\/v1\/(?:host|auth)[a-zA-Z0-9/_-]*)"/g)].map(m => m[1])))
    add("cloud-endpoint", p, `src/${f}`, testsMatching(new RegExp(esc(p))), "served by agentmbx-cloud");

  // Daemon background jobs: the functions the daemon calls on a timer.
  const dStart = cli.indexOf("setInterval(tick, 2000)"), daemon = cli.slice(dStart - 4000, dStart + 12000);
  const jobs = uniq([...daemon.matchAll(/setInterval\(((?:(?!setInterval\()[\s\S])*?), (\d[\d_]*)\)(?:\.unref\(\))?;/g)].flatMap(m => {
    const ms = m[2].replace(/_/g, ""), fns = [...m[1].matchAll(/(?:void |try \{ )?([a-zA-Z]+)\((?:node|\)|fetch)/g)].map(x => x[1]).filter(n => !/^(setTimeout|then|catch|browse|stuckHosts|notifyDesktop|now)$/.test(n));
    return (fns.length ? fns : [m[1].trim()]).map(n => `${n}@${Number(ms) / 1000}s`);
  }));
  for (const j of jobs) { const n = j.split("@")[0]; add("daemon-job", j, new RegExp(`node\\.${esc(n)}\\(`).test(daemon) ? "src/node.ts" : srcFiles.map(f => `src/${f}`).find(f => new RegExp(`export (?:async )?function ${esc(n)}\\b|export const ${esc(n)}\\b`).test(read(f))) ?? "src/cli.ts", testsMatching(new RegExp(`\\b${esc(n)}\\b`))); }

  // Modules: every src file and the test files that import it.
  for (const f of srcFiles) { const base = f.replace(/\.ts$/, ""); add("module", `src/${f}`, `src/${f}`, testsMatching(new RegExp(`src/${esc(base)}\\.(?:ts|js)["']`))); }
  return out;
}

const verdictsPath = join(root, "inventory/verdicts.json");
export const loadVerdicts = () => existsSync(verdictsPath) ? JSON.parse(readFileSync(verdictsPath, "utf8")) : { surfaces: {} };

export function check() {
  const all = surfaces(), v = loadVerdicts().surfaces, ids = new Set(all.map(s => s.id)), problems = [];
  for (const s of all) if (!v[s.id]) problems.push(`no verdict: ${s.id}`);
  for (const id of Object.keys(v)) if (!ids.has(id)) problems.push(`verdict for a surface the source no longer has: ${id}`);
  for (const [id, x] of Object.entries(v)) {
    if (!["keep", "consolidate", "remove"].includes(x.verdict)) problems.push(`bad verdict for ${id}: ${x.verdict}`);
    if (!x.reason) problems.push(`no reason for ${id}`);
    if (!["source-reviewed", "inventoried"].includes(x.review)) problems.push(`bad review state for ${id}: ${x.review}`);
    for (const t of x.tests ?? []) if (!testFiles.includes(t)) problems.push(`${id} names a test file that does not exist: ${t}`);
  }
  return problems;
}

function render(fmt) {
  const all = surfaces(), v = loadVerdicts(), rows = all.map(s => { const x = v.surfaces[s.id] ?? {}, tests = x.tests ?? s.tests; return { ...s, ...x, tests, coverage: tests.length ? "runtime-tested" : "untested" }; });
  if (fmt === "json") return JSON.stringify({ generated: "scripts/capability-inventory.mjs", gaps: v.gaps ?? [], surfaces: rows }, null, 2);
  const kinds = uniq(rows.map(r => r.kind)), count = (k, f) => rows.filter(r => r.kind === k && f(r)).length;
  const lines = ["# AgentMBX capability inventory (T846)", "",
    "Generated from source by `node scripts/capability-inventory.mjs`; verdicts in `inventory/verdicts.json`; `test/capability-inventory.test.ts` fails when a surface has no verdict.", "",
    "Coverage states: **runtime-tested** = a reviewer confirmed at least one test file in this repo exercises the surface (CI runs every test file; tests that only grep source do not count); **untested** = none does. Review states: **source-reviewed** = a reviewer read the owning code for this verdict; **inventoried** = listed with a verdict from its description only.", "",
    "| kind | surfaces | runtime-tested | untested | source-reviewed | keep | consolidate | remove |", "|---|---|---|---|---|---|---|---|",
    ...kinds.map(k => `| ${k} | ${count(k, () => true)} | ${count(k, r => r.coverage === "runtime-tested")} | ${count(k, r => r.coverage === "untested")} | ${count(k, r => r.review === "source-reviewed")} | ${count(k, r => r.verdict === "keep")} | ${count(k, r => r.verdict === "consolidate")} | ${count(k, r => r.verdict === "remove")} |`), ""];
  if (v.gaps?.length) lines.push("## Known gaps (not proven by any current test)", "", ...v.gaps.map(g => `- **${g.id}**: ${g.detail}`), "");
  for (const k of kinds) {
    lines.push(`## ${k}`, "", "| surface | module | coverage | tests | review | verdict | reason |", "|---|---|---|---|---|---|---|");
    for (const r of rows.filter(r => r.kind === k)) lines.push(`| \`${r.name}\` | ${r.module} | ${r.coverage} | ${r.tests.length ? r.tests.slice(0, 3).join(", ") + (r.tests.length > 3 ? ` +${r.tests.length - 3}` : "") : "none"} | ${r.review ?? "—"} | ${r.verdict ?? "—"} | ${(r.reason ?? "").replace(/\|/g, "\\|")} |`);
    lines.push("");
  }
  return lines.join("\n");
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  if (process.argv.includes("--check")) { const p = check(); if (p.length) { console.error(p.join("\n")); process.exit(1); } console.log(`ok: ${surfaces().length} surfaces, all with verdicts`); }
  else console.log(render(process.argv.includes("--json") ? "json" : "md"));
}
