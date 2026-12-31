#!/usr/bin/env node
// T846: source-owned AgentMBX capability inventory. Every surface is read from source, so the list cannot drift:
// CLI commands (the HELP text), MCP tools, resources and prompts (registrations), daemon HTTP routes,
// daemon RPC verbs, relay routes, cloud endpoints this client calls, daemon background jobs and every src module.
// Verdicts (keep / consolidate / remove, with a reason and review state) live in inventory/verdicts.json.
//   node scripts/capability-inventory.mjs           print the inventory as markdown
//   node scripts/capability-inventory.mjs --json    print it as JSON
//   node scripts/capability-inventory.mjs --surface daemon-rpc:identity.release   one full record as JSON
//   node scripts/capability-inventory.mjs --summary   bounded JSON counts and links to the full report
//   node scripts/capability-inventory.mjs --check   exit 1 if a surface has no verdict or a verdict names no surface
import { readFileSync, readdirSync, existsSync, realpathSync } from "node:fs";
import { join, dirname, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const read = f => readFileSync(join(root, f), "utf8");
const src = join(root, "src");
const srcFiles = readdirSync(src, { recursive: true, withFileTypes: true })
  .filter(f => f.isFile() && f.name.endsWith(".ts"))
  .map(f => relative(src, join(f.parentPath, f.name)).split(sep).join("/")).sort();
const testFiles = readdirSync(join(root, "test")).filter(f => f.endsWith(".test.ts")).sort();
const uniq = a => [...new Set(a)];
const esc = s => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Only exploratory callers need possible test matches. Reports use reviewed file links.
export function surfaces({ discoverTests = true } = {}) {
  const testText = discoverTests ? testFiles.map(f => read(`test/${f}`)) : [];
  const testsMatching = re => discoverTests ? testFiles.filter((_, i) => re.test(testText[i])) : [];
  // Use one source snapshot for endpoints, jobs and registrations within this call.
  const paths = srcFiles.map(f => `src/${f}`);
  const source = Object.fromEntries(paths.map(path => [path, read(path)]));
  const out = [];
  const add = (kind, name, module, tests, detail = "") => out.push({ id: `${kind}:${name}`, kind, name, module, tests, detail });

  // CLI: the first one or two words of each "agentmbx …" line in HELP (a second word counts when it is a plain subcommand).
  const cli = source["src/cli.ts"];
  const help = cli.slice(cli.indexOf("const HELP = `"), cli.indexOf("`;", cli.indexOf("const HELP = `")));
  // The top-level help abbreviates the delegated remote commands.
  const remoteHelp = source["src/remote.ts"]?.match(/const REMOTE_HELP = `([^`]*)`/)?.[1] ?? "";
  // Expand "receipts subscribe [flags] | receipts unsubscribe" only for the
  // same verb. A pipe between options or argument values is not a command.
  const usage = (help + "\n" + remoteHelp).replace(/^ +agentmbx ([a-z][a-z0-9-]*) .*$/gm,
    (line, verb) => line.replaceAll(" | " + verb + " ", " | agentmbx " + verb + " "));
  const cmds = uniq([...usage.matchAll(/agentmbx ([a-z][a-z0-9-]*(?:\|[a-z][a-z0-9-]*)*)(?: (?!agentmbx)([a-z][a-z0-9-]*(?:\|[a-z][a-z0-9-]*)*))?/g)]
    .flatMap(([, verb, actions]) => {
      if (verb.includes("|")) return verb.split("|"); // read|thread
      if (!actions || /^(and|then|on|the|or|in|to|with|is|runs?)$/.test(actions)) return [verb];
      return actions.split("|").map(action => verb + " " + action); // agent-lease renew|show
    }));
  for (const c of cmds.sort()) {
    const words = c.split(" ");
    const re = new RegExp(`["'\`](?:${esc(words[0])})["'\`][^\\n]*${words[1] ? `["'\`]${esc(words[1])}["'\`]` : ""}|agentmbx ${esc(c)}\\b|bin/agentmbx\\.js"?\\)?,?\\s*\\[?[^\\n]*["']${esc(words[0])}["']${words[1] ? `,\\s*["']${esc(words[1])}["']` : ""}`);
    add("cli", c, words[0] === "remote" ? "src/remote.ts" : "src/cli.ts", testsMatching(re));
  }

  // MCP: tools, resources and prompts registered by the server (the probe registrations near the top are excluded by line).
  const mcp = source["src/mcp.ts"];
  const body = mcp.slice(mcp.indexOf("server.registerTool(\"mbx_identity\""));
  for (const m of body.matchAll(/server\.registerTool\("([a-z_]+)"/g)) add("mcp-tool", m[1], "src/mcp.ts", testsMatching(new RegExp(`["']${m[1]}["']`)));
  for (const m of body.matchAll(/server\.registerResource\("[^"]+", "([^"]+)"/g)) add("mcp-resource", m[1], "src/mcp.ts", testsMatching(new RegExp(esc(m[1]))));
  for (const m of body.matchAll(/server\.registerPrompt\("([a-z_]+)"/g)) add("mcp-prompt", m[1], "src/mcp.ts", testsMatching(new RegExp(`["']${m[1]}["']`)));

  // Read the public contract without importing the daemon or counting private jobs such as mcp.backlog.
  const rpcFile = "src/daemon-rpc.ts";
  const declaration = source[rpcFile]?.match(/^export\s+const\s+RPC_VERBS\s*=\s*(\[[^\]]*\])\s*as\s+const\s*;/m);
  if (!declaration) throw new Error("Cannot inventory RPC_VERBS in " + rpcFile);
  const verbs = JSON.parse(declaration[1]);
  if (!verbs.length || new Set(verbs).size !== verbs.length || verbs.some(v => typeof v !== "string" || !v.trim()))
    throw new Error("Expected unique, nonempty RPC_VERBS in " + rpcFile);
  for (const verb of verbs) add("daemon-rpc", verb, rpcFile, testsMatching(new RegExp("rpc\\([\"']" + esc(verb) + "[\"']")));

  // Count exact dispatch paths, including version aliases sharing one handler.
  // Outbound calls and prefix checks (e.g. the relay's /v2/ check) are not routes.
  for (const [file, kind] of [["src/http.ts", "daemon-http"], ["src/relay.ts", "relay-http"]]) {
    const routes = [...source[file].matchAll(/\burl\.pathname\s*===\s*"(\/[^"]+)"/g)].map(m => m[1]);
    for (const group of source[file].matchAll(/\[([^\[\]]+)\]\.includes\(\s*url\.pathname\s*\)/g))
      for (const path of group[1].matchAll(/"(\/[^"]+)"/g)) routes.push(path[1]);
    for (const p of uniq(routes).sort()) add(kind, p, file, testsMatching(new RegExp(esc(p))));
  }

  // Literal cloud host/auth paths referenced in source. A constant is not proof that a route is served or called.
  for (const f of srcFiles) for (const p of uniq([...source[`src/${f}`].matchAll(/"(\/v1\/(?:host|auth)[a-zA-Z0-9/_-]*)"/g)].map(m => m[1])))
    add("cloud-endpoint", p, `src/${f}`, testsMatching(new RegExp(esc(p))), "literal client path; serving or runtime status is not inferred");

  // Daemon background jobs: the functions the daemon calls on a timer.
  const dStart = cli.indexOf("setInterval(tick, 2000)"), daemon = cli.slice(dStart - 4000, dStart + 12000);
  const jobs = uniq([...daemon.matchAll(/setInterval\(((?:(?!setInterval\()[\s\S])*?), (\d[\d_]*)\)(?:\.unref\(\))?;/g)].flatMap(m => {
    const ms = m[2].replace(/_/g, ""), fns = [...m[1].matchAll(/(?:void |try \{ )?([a-zA-Z]+)\((?:node|\)|fetch)/g)].map(x => x[1]).filter(n => !/^(setTimeout|then|catch|browse|stuckHosts|notifyDesktop|now)$/.test(n));
    return (fns.length ? fns : [m[1].trim()]).map(n => `${n}@${Number(ms) / 1000}s`);
  }));
  for (const j of jobs) {
    const n = j.split("@")[0], name = esc(n);
    const exported = new RegExp(`export (?:async )?function ${name}\\b|export const ${name}\\b`);
    const owner = new RegExp(`node\\.${name}\\(`).test(daemon) ? "src/node.ts"
      : paths.find(f => exported.test(source[f])) ?? "src/cli.ts";
    add("daemon-job", j, owner, testsMatching(new RegExp(`\\b${name}\\s*\\(`)));
  }

  // Index candidate imports once, including URLs used by child processes. Only reviewed links feed reports.
  const imports = new Map();
  // shortcut: literal paths only, extend when tests add new child-process import forms.
  const modulePath = /\b(?:from\s+|import\s*(?:\(\s*)?|require\(\s*|pathToFileURL\((?:resolve|join)\((?:\w+,\s*)?|JSON\.stringify\(new URL\()["'](?:\.\.?\/)?(src\/[\w./-]+)\.(?:ts|js)["']/g;
  for (const [i, text] of testText.entries()) {
    for (const [, base] of text.matchAll(modulePath)) {
      if (!imports.has(base)) imports.set(base, new Set());
      imports.get(base).add(testFiles[i]);
    }
  }
  for (const path of paths) add("module", path, path, [...(imports.get(path.slice(0, -3)) ?? [])]);
  return out;
}

const verdictsPath = join(root, "inventory/verdicts.json");
export const loadVerdicts = () => existsSync(verdictsPath) ? JSON.parse(readFileSync(verdictsPath, "utf8")) : { surfaces: {} };

// The local CLI inventory uses at most two words. Deeper modes (lead inbox
// journal, owner session end, relay grant set) belong to the family's row.
// shortcut: follow cli.ts literal branches, extend here for new dispatch forms.
function localCliDrift(all) {
  const source = read("src/cli.ts");
  const verbs = new Set(), actions = new Set(), problems = [];
  for (const [body, fn] of source.matchAll(/^async function (run|lead|owner|policy|hook|relayServerCommand)\([\s\S]*?^}/gm)) {
    let verb = fn === "relayServerCommand" ? "relay" : fn;
    for (const line of body.split("\n")) {
      if (fn === "run") {
        for (const [, name] of line.matchAll(/(?:\bcmd === |^\s*case )"([a-z][a-z0-9-]*)"/g)) {
          verbs.add(name);
          verb = name;
        }
      }
      for (const [, action] of line.matchAll(/\b(?:pos(?:itionals)?\[0\]|sub|event) [!=]== "([a-z][a-z0-9-]*)"/g))
        actions.add(verb + " " + action);
    }
  }
  const names = new Set(all.filter(s => s.kind === "cli").map(s => s.name));
  const families = new Set([...names].map(name => name.split(" ")[0]));
  for (const verb of verbs) if (!families.has(verb)) problems.push("missing CLI help: " + verb);
  for (const name of actions) if (!names.has(name)) problems.push("missing CLI help: " + name);
  for (const name of names) {
    const [verb, action] = name.split(" ");
    if (!verbs.has(verb) || (action && verb !== "remote" && !actions.has(name)))
      problems.push("missing CLI dispatch: " + name);
  }
  return problems;
}

export function check(all = surfaces({ discoverTests: false }), v = loadVerdicts().surfaces) {
  const ids = new Set(all.map(s => s.id)), problems = localCliDrift(all);
  for (const s of all) if (!v[s.id]) problems.push(`no verdict: ${s.id}`);
  for (const id of Object.keys(v)) if (!ids.has(id)) problems.push(`verdict for a surface the source no longer has: ${id}`);
  for (const [id, x] of Object.entries(v)) {
    if (!["keep", "consolidate", "remove"].includes(x.verdict)) problems.push(`bad verdict for ${id}: ${x.verdict}`);
    if (!x.reason) problems.push(`no reason for ${id}`);
    if (!["source-reviewed", "inventoried"].includes(x.review)) problems.push(`bad review state for ${id}: ${x.review}`);
    if (!Array.isArray(x.tests)) problems.push(`missing reviewed test list for ${id} (use [] when untested)`);
    else for (const t of x.tests) if (!testFiles.includes(t)) problems.push(`${id} names a test file that does not exist: ${t}`);
  }
  return problems;
}

function render(fmt, id) {
  const all = surfaces({ discoverTests: false }), v = loadVerdicts();
  const rows = all.map(s => {
    const x = v.surfaces[s.id] ?? {}, tests = Array.isArray(x.tests) ? x.tests : [];
    return { ...s, ...x, tests, coverage: tests.length ? "historical-test-only" : "untested" };
  });
  if (fmt === "surface" || fmt === "summary") {
    const integrityErrors = check(all, v.surfaces).length;
    if (integrityErrors) process.exitCode = 1;
    const full = "node scripts/capability-inventory.mjs --json";
    if (fmt === "surface") {
      const matches = rows.filter(row => row.id === id);
      if (matches.length !== 1) {
        process.exitCode = 1;
        return JSON.stringify({ error: matches.length ? "ambiguous surface" : "unknown surface", full });
      }
      return JSON.stringify({ surface: matches[0], namedGaps: v.gaps?.length ?? 0, integrityErrors, full });
    }
    return JSON.stringify({
      total: rows.length,
      pendingReview: rows.filter(r => r.review !== "source-reviewed").length,
      withoutTestLinks: rows.filter(r => !r.tests.length).length,
      namedGaps: v.gaps?.length ?? 0,
      verdicts: Object.fromEntries(["keep", "consolidate", "remove"].map(k => [k, rows.filter(r => r.verdict === k).length])),
      integrityErrors,
      evidence: "Reviewed test links only. No tests were executed.",
      lookup: "node scripts/capability-inventory.mjs --surface <kind>:<name>",
      full,
      check: "node scripts/capability-inventory.mjs --check",
    });
  }
  if (fmt === "json") return JSON.stringify({ generated: "scripts/capability-inventory.mjs", gaps: v.gaps ?? [], surfaces: rows }, null, 2);
  const kinds = uniq(rows.map(r => r.kind)), count = (k, f) => rows.filter(r => r.kind === k && f(r)).length;
  const lines = ["# AgentMBX capability inventory (T846)", "",
    "Generated from source by `node scripts/capability-inventory.mjs`; verdicts in `inventory/verdicts.json`; `test/capability-inventory.test.ts` fails when a surface has no verdict.", "",
    "**historical-test-only** means a reviewed test file is linked. **untested** means no test is linked. This report does not run tests. **source-reviewed** means a reviewer read the implementation. **inventoried** means the verdict relies on the description alone.", "",
    "| kind | surfaces | historical-test-only | untested | source-reviewed | keep | consolidate | remove |", "|---|---|---|---|---|---|---|---|",
    ...kinds.map(k => `| ${k} | ${count(k, () => true)} | ${count(k, r => r.coverage === "historical-test-only")} | ${count(k, r => r.coverage === "untested")} | ${count(k, r => r.review === "source-reviewed")} | ${count(k, r => r.verdict === "keep")} | ${count(k, r => r.verdict === "consolidate")} | ${count(k, r => r.verdict === "remove")} |`), ""];
  if (v.gaps?.length) lines.push("## Known gaps (not proven by any current test)", "", ...v.gaps.map(g => `- **${g.id}**: ${g.detail}`), "");
  for (const k of kinds) {
    lines.push(`## ${k}`, "", "| surface | module | coverage | tests | review | verdict | reason |", "|---|---|---|---|---|---|---|");
    for (const r of rows.filter(r => r.kind === k)) lines.push(`| \`${r.name}\` | ${r.module} | ${r.coverage} | ${r.tests.length ? r.tests.slice(0, 3).join(", ") + (r.tests.length > 3 ? ` +${r.tests.length - 3}` : "") : "none"} | ${r.review ?? "—"} | ${r.verdict ?? "—"} | ${(r.reason ?? "").replace(/\|/g, "\\|")} |`);
    lines.push("");
  }
  return lines.join("\n");
}

// A symlinked checkout or macOS /var can leave argv[1] different from the resolved module URL.
if (process.argv[1] && existsSync(process.argv[1]) && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  const args = process.argv.slice(2);
  if (args.includes("--surface")) {
    if (args.length !== 2 || args[0] !== "--surface" || !args[1] || args[1].startsWith("--")) {
      console.error("Use --surface <kind>:<name> alone. Quote IDs containing spaces.");
      process.exit(1);
    }
    console.log(render("surface", args[1]));
  } else if (args.includes("--check")) {
    const all = surfaces({ discoverTests: false }), problems = check(all);
    if (problems.length) { console.error(problems.join("\n")); process.exit(1); }
    console.log(`ok: ${all.length} surfaces, all with verdicts`);
  } else console.log(render(args.includes("--summary") ? "summary" : args.includes("--json") ? "json" : "md"));
}
