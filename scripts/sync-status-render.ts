// T1051: inline the shared status renderer (src/status-render.ts) into the two surfaces that cannot import it: the
// Claude mod (its sandbox imports nothing), as JavaScript, and the OpenCode sidebar's generated source, as TypeScript
// (src/status-render-source.ts, which setup writes into tui.ts). Run `node scripts/sync-status-render.ts` after editing src/status-render.ts;
// test/status-render.test.ts fails while either copy differs from what this script produces.
import { readFileSync, writeFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { fileURLToPath } from "node:url";

export const BEGIN = "// <status-render>";
export const END = "// </status-render>";
const root = new URL("..", import.meta.url);
export const SOURCE_PATH = fileURLToPath(new URL("src/status-render.ts", root));
export const MOD_PATH = fileURLToPath(new URL("plugins/claude/hooks/register.js", root));
export const SIDEBAR_PATH = fileURLToPath(new URL("src/status-render-source.ts", root));

/** The text between the marker lines, and where it sits. Throws when the markers are missing or repeated. */
export function between(text: string, file: string): { start: number; end: number; body: string } {
  const open = text.indexOf(`${BEGIN}\n`), close = text.indexOf(END);
  if (open < 0 || close < open || text.indexOf(BEGIN, open + 1) >= 0) throw new Error(`${file}: expected one ${BEGIN} ... ${END} block`);
  const start = open + BEGIN.length + 1;
  return { start, end: close, body: text.slice(start, close) };
}

/** The renderer as TypeScript: the marked block of src/status-render.ts. */
export function statusRenderTs(source = readFileSync(SOURCE_PATH, "utf8")): string {
  return between(source, SOURCE_PATH).body;
}

/** The renderer as plain JavaScript: types stripped, and the blanks stripping leaves collapsed. */
export function statusRenderJs(source = readFileSync(SOURCE_PATH, "utf8")): string {
  return stripTypeScriptTypes(statusRenderTs(source)).split("\n")
    .map((line) => line.replace(/(\S) {2,}/g, "$1 ").replace(/ +([),;])/g, "$1").trimEnd()).join("\n").replace(/^\n+/, "");
}

export function sidebarModule(ts: string): string {
  return `// Generated from src/status-render.ts by \`node scripts/sync-status-render.ts\`; do not edit (T1051).\n`
    + `// The OpenCode sidebar's copy of the shared status renderer, which setup writes into tui.ts.\n`
    + `export const STATUS_RENDER_TS = ${JSON.stringify(ts)};\n`;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const js = statusRenderJs();
  const mod = readFileSync(MOD_PATH, "utf8"), at = between(mod, MOD_PATH);
  writeFileSync(MOD_PATH, mod.slice(0, at.start) + js + mod.slice(at.end));
  writeFileSync(SIDEBAR_PATH, sidebarModule(statusRenderTs()));
}
