#!/usr/bin/env node
// T813: the npm package ships its third-party code inside dist/, so installing agentmbx installs nothing else
// (agentmbx's own zod no longer splits a consumer's zod, and so on). Runs after tsc (npm run build):
//   1. esbuild bundles every third-party package that dist/*.js imports into dist/vendor/ (ESM, code splitting, so a
//      package shared by two others, such as zod inside the MCP SDK, is shipped and instantiated once)
//   2. each such bare import in dist/*.js is rewritten to its ./vendor/<name>.js file
//   3. a scan of dist/*.js fails the build if any bare import is left that is not a node: builtin or an optional host module
// dist/ keeps its one-file-per-module layout, so every import.meta.url-relative lookup (../package.json, ../plugins,
// ../skill, ../bin) resolves as before. The esbuild options follow scripts/build-sea.mjs (platform node, target node24,
// legal comments inline); the SEA bundles src/ whole, while this keeps our own modules unbundled.
import { readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { builtinModules } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const dist = join(root, "dist"), vendor = join(dist, "vendor");
/** Loaded only when the host provides it (OpenCode's sidebar runtime), inside a try/catch: never bundled. */
const OPTIONAL = new Set(["@opentui/solid/jsx-runtime"]);
const builtin = (s) => s.startsWith("node:") || builtinModules.includes(s);
const bare = (s) => !s.startsWith(".") && !s.startsWith("/") && !builtin(s);
const files = readdirSync(dist).filter((f) => f.endsWith(".js")).sort();

/** Every import specifier of every dist/*.js file, read by esbuild's parser (comments and strings never count). */
async function importsOf() {
  const { metafile } = await build({
    entryPoints: files.map((f) => join(dist, f)), absWorkingDir: root, bundle: true, write: false, metafile: true, platform: "node", format: "esm",
    outdir: join(root, "build", "bundle-deps-scan"), logLevel: "silent",
    plugins: [{ name: "all-external", setup(b) { b.onResolve({ filter: /.*/ }, (a) => a.kind === "entry-point" ? undefined : { path: a.path, external: true }); } }],
  });
  const out = new Map();
  for (const [input, { imports }] of Object.entries(metafile.inputs)) out.set(input, imports.map((i) => i.path));
  return out;
}

const specs = [...new Set([...(await importsOf()).values()].flat().filter((s) => bare(s) && !OPTIONAL.has(s)))].sort();
const name = (s) => s.replace(/^@/, "").replace(/\.js$/, "").replaceAll("/", "-");

rmSync(vendor, { recursive: true, force: true });
await build({
  entryPoints: specs.map((s) => ({ in: fileURLToPath(import.meta.resolve(s)), out: name(s) })),
  absWorkingDir: root, bundle: true, splitting: true, platform: "node", target: "node24", format: "esm", outdir: vendor, chunkNames: "chunk-[hash]",
  minify: false, legalComments: "inline", logLevel: "warning",
  // CommonJS packages (multicast-dns, ajv) call require() for node builtins: give the ESM chunks a real require.
  banner: { js: 'import { createRequire as __agentmbxCreateRequire } from "node:module"; const require = __agentmbxCreateRequire(import.meta.url);' },
});

const quoted = new Map(specs.map((s) => [s, `./vendor/${name(s)}.js`]));
const re = /((?<![\w$."'])from\s*|\bimport\s*\(\s*|^\s*import\s*)(["'])([^"'\n]+)\2/gm;
for (const f of files) {
  const path = join(dist, f), src = readFileSync(path, "utf8");
  const next = src.replace(re, (m, pre, q, s) => quoted.has(s) ? `${pre}${q}${quoted.get(s)}${q}` : m);
  if (next !== src) writeFileSync(path, next);
}

const left = [];
for (const [input, imports] of await importsOf()) for (const s of imports) if (bare(s) && !OPTIONAL.has(s)) left.push(`${input}: ${s}`);
if (left.length) throw new Error(`bundle-deps: bare imports left in dist (bundle them or add them to OPTIONAL):\n${left.join("\n")}`);
console.log(`bundle-deps: ${specs.length} package entries into dist/vendor (${specs.join(", ")})`);
