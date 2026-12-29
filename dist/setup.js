// `agentmbx setup`: wire the mbx MCP server, hooks and skill into every coding-agent CLI found on this machine.
// Every function takes a `home` root so tests (and dry runs) never touch the real user's configs. Each change is a
// pure text transform (current file text -> desired text), which makes it idempotent, previewable, reversible, and
// lets `agentmbx doctor` reuse the same code to decide whether a CLI is wired.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { accessSync, constants, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync, } from "node:fs";
import { createRequire } from "node:module";
import { homedir, hostname } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { insertMember, member, parseJsonc, removeMember, replaceValue, valueOf } from "./jsonc.js";
import { parse as parseToml } from "./vendor/smol-toml.js";
import { fingerprint } from "./crypto.js";
import { claudePluginStep, execCli } from "./claude-plugin.js";
import { version } from "./version.js";
import { activeLauncher } from "./launcher.js";
import { opencodeSidebarPackageJson, opencodeSidebarSchemaSource, opencodeSidebarServerSource, opencodeSidebarSource, OPENCODE_SIDEBAR_MARKER } from "./opencode-sidebar.js";
import { authHelperPath, canPrompt, createKeychainOwner, ownerInfo, ownerKeyTrust } from "./owner.js";
import { SETUP_CLIS } from "./harness/registry.js";
export const CLIS = SETUP_CLIS;
// T502: the explicit MCP startup timeout setup writes. Measured cold starts sit close to the harness
// defaults (OpenCode connects in ~2.2s against a 5000ms default; Claude's p99 is ~4.3s), so every
// harness whose config format has a real startup-timeout field gets at least this much, written
// explicitly. Claude's ~/.claude.json and Kimi's mcp.json have no such field and get none.
export const MCP_STARTUP_TIMEOUT_SEC = 30;
/** The bundled skill as {relative path: content}: embedded in the single executable (SEA asset), else read from ../skill. */
export function skillFiles() {
    if (isSea()) {
        const sea = createRequire(__filename_or_url())("node:sea");
        return { "SKILL.md": sea.getAsset("SKILL.md", "utf8") };
    }
    const dir = fileURLToPath(new URL("../skill", import.meta.url));
    return Object.fromEntries(filesIn(dir).map((f) => [f, readFileSync(join(dir, f), "utf8")]));
}
const __filename_or_url = () => (typeof __filename !== "undefined" ? __filename : import.meta.url);
// ---- helpers ---------------------------------------------------------------------------------
const shq = (s) => /^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`;
export const shJoin = (argv) => argv.map(shq).join(" ");
export const hookCommand = (cmd, event, cli) => `${shJoin(cmd)} hook ${event} --cli ${cli}`;
// ---- T526/T532/T533: recognize our own entries by meaning, not by exact bytes ----------------
/** Split a shell command's leading binary part into tokens, resolving '…' and "…" quoting.
 *  Null when quoting is unbalanced — not parseable confidently, so never "ours". */
export function shellTokens(s) {
    const out = [];
    let cur = "", quote = null;
    const push = () => { if (cur) {
        out.push(cur);
        cur = "";
    } };
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (quote === "'") {
            if (c === "'") {
                if (s[i + 1] === "'") {
                    cur += "'";
                    i++;
                }
                else
                    quote = null;
            }
            else
                cur += c;
            continue;
        }
        if (quote === '"') {
            if (c === '"')
                quote = null;
            else
                cur += c;
            continue;
        }
        if (c === "'" || c === '"') {
            quote = c;
            continue;
        }
        if (/\s/.test(c)) {
            push();
            continue;
        }
        cur += c;
    }
    if (quote)
        return null;
    push();
    return out;
}
/** T533: this install's entry script (realpath), or null when there is none on disk (the SEA
 *  single binary has no script; the [node, script] form can never be "current" there). */
export function installedEntry() {
    try {
        return realpathSync(fileURLToPath(new URL("../bin/agentmbx.js", import.meta.url)));
    }
    catch {
        return null;
    }
}
/** T533: an [anyNode, script] MCP/hook pair wired by ANOTHER shell's node still names this install
 *  when the script realpaths to the installed entry. Whether it stays "current" additionally
 *  depends on the node (see callers); the script alone decides what it names. */
export function namesInstalledEntry(script) {
    const entry = installedEntry();
    if (!entry)
        return false;
    try {
        return realpathSync(script) === entry;
    }
    catch {
        return false;
    }
}
/** package.json `engines.node` is `>=24`. A wired interpreter below this is too old. */
export const NODE_ENGINES_FLOOR = 24;
const nodeMajorCache = new Map();
function nodeMajor(bin) {
    const cached = nodeMajorCache.get(bin);
    if (cached !== undefined)
        return cached;
    let major = null;
    try {
        const out = execFileSync(bin, ["-p", "process.versions.node"], {
            encoding: "utf8", timeout: 5000, stdio: ["ignore", "pipe", "pipe"],
        }).trim().replace(/^v/, "");
        const n = Number(out.split(".")[0]);
        major = Number.isInteger(n) && n > 0 ? n : null;
    }
    catch {
        major = null;
    }
    nodeMajorCache.set(bin, major);
    return major;
}
/** T654: the binary exists and its major version meets the engines floor. */
export function nodeMeetsEnginesFloor(bin) {
    if (!bin || !existsSync(bin))
        return false;
    const major = nodeMajor(bin);
    return major !== null && major >= NODE_ENGINES_FLOOR;
}
function packageVersionOf(script) {
    let dir;
    try {
        dir = dirname(realpathSync(script));
    }
    catch {
        return null;
    }
    for (;;) {
        const p = join(dir, "package.json");
        if (existsSync(p)) {
            try {
                const v = JSON.parse(readFileSync(p, "utf8")).version;
                return typeof v === "string" ? v : null;
            }
            catch {
                return null;
            }
        }
        const parent = dirname(dir);
        if (parent === dir)
            return null;
        dir = parent;
    }
}
/** T654: the script realpaths to this install and its package version is this build. */
export function scriptNamesThisInstall(script) {
    if (!namesInstalledEntry(script))
        return false;
    return packageVersionOf(script) === version();
}
/** T526/T532/T533: does `bin` run agentmbx? One token ending in agentmbx (bare, mise/asdf shim,
 *  SEA binary); or two tokens — a node-like runtime plus the agentmbx entry script (T504's
 *  node + script form), in any path spelling. A command composed with anything else is someone
 *  else's and is left alone. */
export function runsAgentmbx(bin) {
    const t = shellTokens(bin);
    if (!t)
        return false;
    if (t.length === 1)
        return /(^|\/)agentmbx(\.exe)?$/.test(t[0]);
    return t.length === 2 && /(^|\/)(node|nodejs|bun|deno)[\w.]*(\.exe)?$/.test(t[0]) && /(^|\/)agentmbx\.js$/.test(t[1]);
}
/** T533/T654: a configured [node, script, "mcp"] entry wired by ANOTHER shell's node is current
 *  when the script is this install (realpath and package version) and the node exists and meets
 *  the engines floor. A missing or too-old node, or a script that resolves elsewhere, stays stale
 *  and is rewritten in place by the writers. */
/** T728: the command setup writes is the agentmbx launcher (one token: <home>/.local/share/agentmbx/bin/agentmbx). */
const launcherCommand = (cmd) => cmd?.length === 1 && /\/\.local\/share\/agentmbx\/bin\/agentmbx$/.test(cmd[0]);
export function mcpNodeScriptCurrent(entry, cmd) {
    if (launcherCommand(cmd))
        return false; // T728: with the launcher, a node + script entry is drift to rewrite
    if (typeof entry.command !== "string" || !Array.isArray(entry.args))
        return false;
    const [script, ...rest] = entry.args;
    return rest.length === 1 && rest[0] === "mcp" && typeof script === "string"
        && nodeMeetsEnginesFloor(entry.command) && scriptNamesThisInstall(script);
}
/** T533/T654: the hooks twin of mcpNodeScriptCurrent. [another node, this install's entry] is
 *  current when that node meets the engines floor, so setup leaves the bytes alone. A missing or
 *  too-old node, or a script that resolves elsewhere, is rewritten. */
export function hookNamesInstalledEntry(command, sub, cli, cmd) {
    if (launcherCommand(cmd))
        return false; // T728: with the launcher, a node + script hook is drift to rewrite
    const tail = ` hook ${sub} --cli ${cli}`;
    if (!command.endsWith(tail))
        return false;
    const t = shellTokens(command.slice(0, -tail.length));
    return !!t && t.length === 2 && nodeMeetsEnginesFloor(t[0]) && scriptNamesThisInstall(t[1]);
}
/** T921: Codex reads $CODEX_HOME (default ~/.codex). Like KIMI_CODE_HOME and GROK_HOME, honored only when `home` is the real homedir. */
export const codexDir = (home) => {
    const env = home === homedir() ? process.env.CODEX_HOME?.trim() : undefined;
    return env && isAbsolute(env) ? env : join(home, ".codex");
};
export const agyMcpConfigPath = (home) => join(home, ".gemini/config/mcp_config.json");
export const agyHooksConfigPath = (home) => join(home, ".gemini/config/hooks.json");
export const agySettingsPath = (home) => join(home, ".gemini/antigravity-cli/settings.json");
// T347: setup wires one status line per CLI — never overwrites a user's existing one. A foreign
// status line is left alone and reported (runSetup adds a manual row with the snippet); uninstall
// removes only what setup wrote. "Ours" is an EXACT match against a command setup itself writes
// (review blocker: the absolute script-path form or the shJoin(cmd) form — nothing else).
export const statuslineCommand = (home, cli, cmd) => {
    // The bundled pure-sh adapter when the skill ships it (SEA bundles SKILL.md only: the node form).
    // Grok uses the same rule (T613): sh plus grok-statusline.sh when present, otherwise the node form.
    const script = join(skillDest(home), "scripts", `${cli}-statusline.sh`);
    return existsSync(script) ? `sh ${shJoin([script])}` : `${shJoin(cmd)} statusline ${cli}`;
};
/** The command forms a CURRENT setup writes and recognizes as up to date (T368: doctor warns on
 *  an older recognized form — isOurStatusline also matches those so they upgrade, never read foreign). */
export const statuslineForms = (home, cli, cmd) => new Set([
    `sh ${shJoin([join(skillDest(home), "scripts", `${cli}-statusline.sh`)])}`,
    `${shJoin(cmd)} statusline ${cli}`,
]);
/** T536: a status line is current when setup would write it, or when it is any existing node
 *  plus this install's entry (the T533 matcher). A mise shim or bare `agentmbx` is ours but not
 *  current, so setup rewrites it and doctor warns — the two never disagree. */
export function statuslineCurrent(home, cli, cmd, command) {
    // T613: once the skill ships the grok adapter, only that exact sh command is current. The node
    // form stays in statuslineForms, so it is still ours (setup upgrades it once; uninstall removes
    // it) and doctor warns until the upgrade. No script (SEA) keeps today's node-form fallback.
    const grokScript = join(skillDest(home), "scripts", "grok-statusline.sh");
    if (cli === "grok" && existsSync(grokScript))
        return command === `sh ${shJoin([grokScript])}`;
    const agyScript = join(skillDest(home), "scripts", "agy-statusline.sh");
    if (cli === "agy" && existsSync(agyScript))
        return command === `sh ${shJoin([agyScript])}`;
    if (statuslineForms(home, cli, cmd).has(command))
        return true;
    const tail = ` statusline ${cli}`;
    if (!command.endsWith(tail))
        return false;
    const tokens = shellTokens(command.slice(0, -tail.length));
    return !!tokens && tokens.length === 2 && existsSync(tokens[0]) && namesInstalledEntry(tokens[1]);
}
const isOurStatusline = (home, cli, cmd, command) => !!command && (statuslineForms(home, cli, cmd).has(command)
    // Re-review minor: also recognise the exact forms older setups wrote — the bare command and any
    // absolute agentmbx path — so those get upgraded and uninstalled rather than left as "foreign".
    || new RegExp(`^(?:agentmbx|\\S+/agentmbx) statusline ${cli}$`).test(command));
/** "absent" = nothing there, "ours" = an exact setup-written command, "foreign" = anything else.
 *  A malformed file is foreign, never a thrown runSetup (review major 2). */
export const statuslineState = (home, cli, cmd) => {
    try {
        if (cli === "claude") {
            const cur = read(join(home, ".claude/settings.json"));
            if (cur === null)
                return "absent";
            const command = parseObj(cur).statusLine?.command;
            return command === undefined ? "absent" : isOurStatusline(home, cli, cmd, command) ? "ours" : "foreign";
        }
        if (cli === "agy") {
            const cur = read(agySettingsPath(home));
            if (cur === null)
                return "absent";
            const command = parseObj(cur).statusLine?.command;
            return command === undefined ? "absent" : isOurStatusline(home, cli, cmd, command) ? "ours" : "foreign";
        }
        if (cli === "grok") {
            const dir = (home === homedir() && process.env.GROK_HOME) || join(home, ".grok"); // re-review: honor GROK_HOME
            const cur = read(join(dir, "config.toml"));
            if (cur === null)
                return "absent";
            const st = grokStatus(cur);
            if (st.form !== "section")
                return st.form;
            return isOurStatusline(home, cli, cmd, grokCommandValue(st.body) ?? undefined) ? "ours" : "foreign";
        }
        const dir = (home === homedir() && process.env.KIMI_CODE_HOME) || join(home, ".kimi-code"); // review: honor KIMI_CODE_HOME
        const cur = read(join(dir, "tui.toml"));
        if (cur === null)
            return "absent";
        const st = kimiStatus(cur);
        if (st.form !== "section")
            return st.form;
        const command = kimiCommandValue(st.body);
        return command !== null && isOurStatusline(home, cli, cmd, command) ? "ours" : "foreign";
    }
    catch {
        return "foreign";
    }
};
const kimiStatus = (cur) => {
    // Parse guard (review E, applied to the Kimi edits too): invalid TOML, or a status_line key in
    // ANY non-section form (quoted key, inline table), is never edited.
    const parsed = tryParseToml(cur);
    if (parsed === null)
        return { form: "foreign" };
    if (tomlKeyExists(parsed, ["status_line"]) && !/(^|\r?\n)[ \t]*\[[ \t]*status_line[ \t]*\]/.test(cur))
        return { form: "foreign" };
    // A top-level status_line key in non-section form: `status_line = {…}` or `status_line.items = …`
    if (/^[ \t]*status_line[ \t]*[=.]/m.test(cur))
        return { form: "foreign" };
    const start = /(^|\n)[ \t]*\[[ \t]*status_line[ \t]*\][ \t]*(?:#[^\n]*)?\r?\n/.exec(cur);
    if (!start)
        return { form: "absent" };
    const headerAt = start.index + (start[0].startsWith("\n") ? 1 : 0);
    const rest = cur.slice(headerAt);
    const next = /\r?\n[ \t]*\[/.exec(rest);
    const body = next ? rest.slice(0, next.index) : rest; // ends with the section's own terminator, never the next separator
    const commandLine = /(?:^|\r?\n)([ \t]*command[ \t]*=[^\n]*\r?\n)/.exec(body)?.[1] ?? null; // capture excludes the leading \n, so a rewrite never eats it
    return { form: "section", body, commandLine };
};
/** A TOML basic-string value for `command = "…"`, unescaped (re-review: a path containing `"` must
 *  round-trip as ours, not read as foreign). T532: a line-ending backslash may fold the string onto
 *  the next line — the fold is unescaped before the value is used, so a folded entry still matches. */
const tomlStringValue = (body, key) => {
    const m = new RegExp(`(?:^|\\r?\\n)[ \\t]*${key}[ \\t]*=[ \\t]*"((?:[^"\\\\]|\\\\[\\s\\S])*)"`).exec(body);
    if (!m)
        return null;
    try {
        return JSON.parse(`"${m[1].replace(/\\\r?\n[ \t]*/g, "")}"`);
    }
    catch {
        return null;
    }
};
const kimiCommandValue = (body) => tomlStringValue(body, "command");
/** The status line command actually configured for a CLI right now (re-review item 2: doctor
 *  checks the configured command, never the one setup would write). Read from the status line
 *  SECTION: grok's config.toml also holds [mcp_servers.mbx] with its own `command = `, and a whole-
 *  file scan would return that one; a status_line key in a non-section form has no command here. */
export const statuslineConfiguredCommand = (home, cli) => {
    try {
        if (cli === "claude")
            return parseObj(read(join(home, ".claude/settings.json"))).statusLine?.command ?? null;
        if (cli === "agy")
            return parseObj(read(agySettingsPath(home))).statusLine?.command ?? null;
        if (cli === "grok") {
            const dir = (home === homedir() && process.env.GROK_HOME) || join(home, ".grok");
            const cur = read(join(dir, "config.toml"));
            if (cur === null)
                return null;
            const st = grokStatus(cur);
            return st.form === "section" ? grokCommandValue(st.body) : null;
        }
        const dir = (home === homedir() && process.env.KIMI_CODE_HOME) || join(home, ".kimi-code");
        const cur = read(join(dir, "tui.toml"));
        if (cur === null)
            return null;
        const st = kimiStatus(cur);
        return st.form === "section" ? kimiCommandValue(st.body) : null;
    }
    catch {
        return null;
    }
};
function agyStatusLine(home, cmd) {
    const want = () => statuslineCommand(home, "agy", cmd);
    return {
        install: (cur) => {
            const obj = parseObj(cur);
            const existing = obj.statusLine;
            if (existing && !isOurStatusline(home, "agy", cmd, existing.command))
                return cur; // foreign: reported, never overwritten
            if (existing?.type === "command" && existing.command === want() && existing.stack_with_default === true)
                return cur;
            obj.statusLine = { ...existing, type: "command", command: want(), stack_with_default: true };
            return jsonOut(obj, cur);
        },
        uninstall: (cur) => {
            if (cur === null)
                return cur;
            const obj = parseObj(cur);
            const existing = obj.statusLine;
            if (!isOurStatusline(home, "agy", cmd, existing?.command))
                return cur;
            delete obj.statusLine;
            return jsonOut(obj, cur);
        },
    };
}
function agyHooks(home, cmd) {
    const want = () => ({
        SessionStart: [{ type: "command", command: shJoin([...cmd, "hook", "session-start", "--cli", "agy"]), timeout: 10 }],
        PreInvocation: [{ type: "command", command: shJoin([...cmd, "hook", "prompt", "--cli", "agy"]), timeout: 10 }],
        PostToolUse: [{ matcher: "*", hooks: [{ type: "command", command: shJoin([...cmd, "hook", "post-tool", "--cli", "agy"]), timeout: 10 }] }],
        Stop: [{ type: "command", command: shJoin([...cmd, "hook", "stop", "--cli", "agy"]), timeout: 10 }],
    });
    return {
        install: (cur) => {
            const obj = parseObj(cur);
            obj.agentmbx = want();
            return jsonOut(obj, cur);
        },
        uninstall: (cur) => {
            if (cur === null)
                return cur;
            const obj = parseObj(cur);
            if (!obj.agentmbx)
                return cur;
            delete obj.agentmbx;
            return jsonOut(obj, cur);
        },
    };
}
function agyHooksStatus(cur, home, cmd) {
    if (cur === null)
        return "absent";
    const obj = parseObj(cur);
    const ambx = obj.agentmbx;
    if (!ambx)
        return "absent";
    const ss = Array.isArray(ambx.SessionStart) && ambx.SessionStart[0]?.command;
    const pi = Array.isArray(ambx.PreInvocation) && ambx.PreInvocation[0]?.command;
    const ptu = Array.isArray(ambx.PostToolUse) && (ambx.PostToolUse[0]?.hooks?.[0])?.command;
    const st = Array.isArray(ambx.Stop) && ambx.Stop[0]?.command;
    const wantSS = shJoin([...cmd, "hook", "session-start", "--cli", "agy"]);
    const wantPI = shJoin([...cmd, "hook", "prompt", "--cli", "agy"]);
    const wantPTU = shJoin([...cmd, "hook", "post-tool", "--cli", "agy"]);
    const wantST = shJoin([...cmd, "hook", "stop", "--cli", "agy"]);
    return ss === wantSS && pi === wantPI && ptu === wantPTU && st === wantST ? "current" : "stale";
}
function claudeStatusLine(home, cmd) {
    const want = () => statuslineCommand(home, "claude", cmd);
    return {
        install: (cur) => {
            const obj = parseObj(cur);
            const existing = obj.statusLine;
            if (existing && !isOurStatusline(home, "claude", cmd, existing.command))
                return cur; // foreign: reported, never overwritten
            if (existing?.type === "command" && existing.command === want())
                return cur;
            obj.statusLine = { ...existing, type: "command", command: want() }; // keep the user's other keys (padding etc.)
            return jsonOut(obj, cur);
        },
        uninstall: (cur) => {
            if (cur === null)
                return cur;
            const obj = parseObj(cur);
            const existing = obj.statusLine;
            if (!isOurStatusline(home, "claude", cmd, existing?.command))
                return cur;
            // Re-review item 3: with our command removed, only non-command keys can remain — and a
            // statusLine without a command may be rejected by Claude. Remove the whole object.
            delete obj.statusLine;
            return jsonOut(obj, cur);
        },
    };
}
function kimiStatusLine(home, cmd) {
    const want = () => statuslineCommand(home, "kimi", cmd);
    const commandLineText = (w) => `command = ${JSON.stringify(w)}\n`; // JSON.stringify: a valid TOML basic string (review: escaping)
    const sectionText = (w) => `[status_line]\n${commandLineText(w)}`;
    return {
        install: (cur) => {
            const st = cur === null ? { form: "absent" } : kimiStatus(cur);
            if (st.form === "foreign")
                return cur; // reported by runSetup, never overwritten — and never appended (no duplicate table)
            const w = want();
            if (st.form === "section") {
                const command = kimiCommandValue(st.body);
                // Re-review major 1: a user's own section with items and NO command is foreign — adding our
                // command to THEIR section is their call, not setup's (manual row prints the snippet).
                if (command === null)
                    return cur;
                if (!isOurStatusline(home, "kimi", cmd, command))
                    return cur; // a foreign command line: leave everything
                if (command === w)
                    return cur;
                const eolOfFile = (cur ?? "").includes("\r\n") ? "\r\n" : "\n"; // minor: match the file's line ending
                // T366: rewrite ONLY our command line. Their other keys stay in the FILE, but Kimi renders
                // only the command — [status_line].command replaces the footer, items never compose with it.
                return guarded(cur, (cur ?? "").replace(st.commandLine, () => `command = ${JSON.stringify(w)}${eolOfFile}`));
            }
            // Exactly one line ending between the prior content and our section — uninstall removes
            // exactly one too, so LF and CRLF files round-trip byte-exactly.
            const eol = (cur ?? "").includes("\r\n") ? "\r\n" : "\n";
            return guarded(cur, (cur ?? "") + (cur ? eol : "") + sectionText(w));
        },
        uninstall: (cur) => {
            if (cur === null)
                return cur;
            const st = kimiStatus(cur);
            if (st.form !== "section")
                return cur;
            const command = kimiCommandValue(st.body);
            if (command === null || !isOurStatusline(home, "kimi", cmd, command))
                return cur; // foreign: never touched
            // remove ONLY our command line, byte-exact — no whitespace collapsing anywhere else (review minor 6)
            const lines = st.body.split("\n").filter((l) => !/^[ \t]*command[ \t]*=/.test(l));
            const meaningful = lines.filter((l) => l.trim() !== "" && !/^[ \t]*\[/.test(l));
            let next;
            if (meaningful.length)
                next = (cur ?? "").replace(st.body, () => lines.join("\n"));
            else {
                // the whole section goes; exactly one separator \n install added before it goes too
                const start = (cur ?? "").indexOf(st.body);
                const removalStart = start > 0 && (cur ?? "")[start - 1] === "\n" ? start - ((cur ?? "")[start - 2] === "\r" ? 2 : 1) : start;
                next = (cur ?? "").slice(0, removalStart) + (cur ?? "").slice(start + st.body.length);
            }
            if (next.trim() === "")
                next = null; // setup created the file: remove it entirely
            return guarded(cur, next); // re-review: uninstall is guarded too — never write invalid TOML
        },
    };
}
// T337: grok is a first-class CLI — its config.toml sections are found with the same robust rules
// as Kimi's (CRLF, trailing comments, inner spacing), "ours" is an exact match, edits keep the
// user's other keys, and uninstall removes exactly the inserted bytes (review items 2, 5, 6, 9, 10).
/** A TOML section (header plus body lines) up to the next section header at line start — tolerant
 *  of CRLF, a trailing comment, inner spacing, and quoted key parts (re-review: `[ui."status_line"]`). */
const tomlSectionAt = (cur, header) => {
    const pattern = header.split(".").map((p) => `"?${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"?`).join("[ \\t]*\\.[ \\t]*");
    const start = new RegExp(`(^|\\r?\\n)[ \\t]*\\[[ \\t]*${pattern}[ \\t]*\\][ \\t]*(?:#[^\\n]*)?\\r?\\n`).exec(cur);
    if (!start)
        return null;
    const headerAt = start.index + (start[0].startsWith("\n") || start[0].startsWith("\r") ? start[0].match(/^(\r?\n)/)[1].length : 0);
    const rest = cur.slice(headerAt);
    const next = /\r?\n[ \t]*\[/.exec(rest);
    // The body ends with the section's own line terminator, never the separator before the next
    // header — the separator belongs to whoever appended that section, and uninstall removes
    // exactly one of those per removed section (re-review regression fix).
    return next ? rest.slice(0, next.index) : rest;
};
/** smol-toml parse guard (re-review E): parse before editing — a key in a form we don't recognise
 *  stays manual — and never write invalid TOML back. Text edits stay, so comments survive. */
const tryParseToml = (cur) => {
    try {
        return parseToml(cur);
    }
    catch {
        return null;
    }
};
const tomlKeyExists = (obj, path) => {
    let cur = obj;
    for (const key of path) {
        if (!cur || typeof cur !== "object" || !(key in cur))
            return false;
        cur = cur[key];
    }
    return true;
};
/** Refuse to write invalid TOML: the edit result must parse, or the file stays untouched. */
const guarded = (cur, next) => next !== cur && next !== null && tryParseToml(next) === null ? cur : next;
const grokStatus = (cur) => {
    // Parse guard (review E): invalid TOML, or a status_line key in ANY form, is never edited.
    const parsed = tryParseToml(cur);
    if (parsed === null)
        return { form: "foreign" }; // invalid TOML: never write into it
    if (tomlKeyExists(parsed, ["status_line"]))
        return { form: "foreign" }; // a root status_line key
    if (tomlKeyExists(parsed, ["ui", "status_line"]) && !tomlSectionAt(cur, "ui.status_line"))
        return { form: "foreign" }; // a form we can't edit (quoted, inline)
    if (/^[ \t]*ui\.status_line[ \t]*[=.]/m.test(cur))
        return { form: "foreign" }; // dotted key
    const ui = tomlSectionAt(cur, "ui");
    if (ui && /^[ \t]*status_line[ \t]*[=.]/m.test(ui))
        return { form: "foreign" }; // embedded in [ui]
    const body = tomlSectionAt(cur, "ui.status_line");
    if (body === null)
        return { form: "absent" };
    const commandLine = /(?:^|\r?\n)([ \t]*command[ \t]*=[^\n]*\r?\n)/.exec(body)?.[1] ?? null; // capture excludes the leading newline, so a rewrite never eats it
    return { form: "section", body, commandLine };
};
const grokCommandValue = (body) => tomlStringValue(body, "command");
function grokStatusLine(home, cmd) {
    const want = () => statuslineCommand(home, "grok", cmd);
    const lineText = (key, w) => `${key} = ${JSON.stringify(w)}\n`; // valid TOML basic string (review: escaping)
    const sectionText = (w) => `[ui.status_line]\n${lineText("type", "command")}${lineText("command", w)}`;
    return {
        install: (cur) => {
            const st = cur === null ? { form: "absent" } : grokStatus(cur);
            if (st.form === "foreign")
                return cur; // reported, never overwritten — and never a duplicate table
            const w = want();
            if (st.form === "section") {
                const command = grokCommandValue(st.body);
                // Re-review medium B: a user section without exactly our command is foreign — a
                // `[ui.status_line] type = "builtin"` or no command at all is never edited, only reported.
                if (command === null || !isOurStatusline(home, "grok", cmd, command))
                    return cur;
                if (statuslineCurrent(home, "grok", cmd, command) && /(?:^|\r?\n)[ \t]*type[ \t]*=[ \t]*"command"/.test(st.body))
                    return cur;
                const eolOfFile = (cur ?? "").includes("\r\n") ? "\r\n" : "\n"; // minor: match the file's line ending
                return guarded(cur, (cur ?? "").replace(st.commandLine, () => `command = ${JSON.stringify(w)}${eolOfFile}`)); // rewrite ONLY our line — type, refresh_interval, padding stay
            }
            // Exactly one line ending between the prior content and our section — uninstall removes
            // exactly one too, so LF and CRLF files round-trip byte-exactly.
            const eol = (cur ?? "").includes("\r\n") ? "\r\n" : "\n";
            return guarded(cur, (cur ?? "") + (cur ? eol : "") + sectionText(w));
        },
        uninstall: (cur) => {
            if (cur === null)
                return cur;
            const st = grokStatus(cur);
            if (st.form !== "section")
                return cur;
            const command = grokCommandValue(st.body);
            if (command === null || !isOurStatusline(home, "grok", cmd, command))
                return cur; // foreign: never touched
            // remove ONLY our command line, byte-exact (review low 9)
            const lines = st.body.split("\n").filter((l) => !/^[ \t]*command[ \t]*=/.test(l));
            const meaningful = lines.filter((l) => l.trim() !== "" && !/^[ \t]*\[/.test(l) && !/^[ \t]*type[ \t]*=/.test(l));
            let next;
            if (meaningful.length)
                next = (cur ?? "").replace(st.body, () => lines.join("\n"));
            else {
                // the whole section goes; exactly one separator \n install added before it goes too
                const start = (cur ?? "").indexOf(st.body);
                const removalStart = start > 0 && (cur ?? "")[start - 1] === "\n" ? start - ((cur ?? "")[start - 2] === "\r" ? 2 : 1) : start;
                next = (cur ?? "").slice(0, removalStart) + (cur ?? "").slice(start + st.body.length);
            }
            if (next.trim() === "")
                next = null;
            return guarded(cur, next);
        },
    };
}
const grokMcpState = (cur) => {
    // Parse guard (review E): invalid TOML, or an mbx key in ANY form we don't recognise, is never edited.
    const parsed = tryParseToml(cur);
    if (parsed === null)
        return { form: "foreign" };
    if (tomlKeyExists(parsed, ["mcp_servers", "mbx"]) && !tomlSectionAt(cur, "mcp_servers.mbx"))
        return { form: "foreign" };
    if (/^[ \t]*mcp_servers\.mbx[ \t]*[=.]/m.test(cur))
        return { form: "foreign" }; // dotted key
    const parent = tomlSectionAt(cur, "mcp_servers");
    if (parent && /^[ \t]*mbx[ \t]*[=.]/m.test(parent))
        return { form: "foreign" }; // embedded in [mcp_servers]
    const body = tomlSectionAt(cur, "mcp_servers.mbx");
    if (body === null)
        return { form: "absent" };
    return { form: "section", body };
};
function grokMcp(cmd) {
    const lineText = (key, w) => `${key} = ${JSON.stringify(w)}\n`;
    const argsText = `[${[...cmd.slice(1), "mcp"].map((a) => JSON.stringify(a)).join(", ")}]`;
    const wantCommand = cmd[0], wantArgs = argsText;
    // T502: grok's own schema has startup_timeout_sec (seconds); `grok mcp add` drops the field, so
    // setup writes and repairs it itself. It goes after `enabled`, the shape `grok mcp add` verifies.
    const timeoutLine = `startup_timeout_sec = ${MCP_STARTUP_TIMEOUT_SEC}\n`;
    const sectionText = () => `[mcp_servers.mbx]\n${lineText("command", wantCommand)}args = ${argsText}\nenabled = true\n${timeoutLine}`;
    const sectionArgs = (body) => {
        const a = /^[ \t]*args[ \t]*=[ \t]*(\[[^\n]*\])/m.exec(body)?.[1];
        if (a) {
            try {
                return JSON.parse(a);
            }
            catch { /* not JSON-shaped: TOML below */ }
        }
        // T728: a multi-line array (as grok itself writes it) is read through the TOML parser.
        const t = tryParseToml(body.replace(/^\[[^\n]*\]\r?\n/, ""));
        return t && Array.isArray(t.args) ? t.args : null;
    };
    // T533: grok keeps command and args in separate fields; [another node, this install's entry] in
    // those fields is ours. `current` additionally requires the node binary to exist.
    const entryNamesInstall = (body) => {
        const args = sectionArgs(body);
        return Array.isArray(args) && typeof args[0] === "string" && args[1] === "mcp" && namesInstalledEntry(args[0]);
    };
    const entryCurrent = (body) => {
        if (launcherCommand(cmd))
            return false; // T728: with the launcher, a node + entry section is drift to rewrite
        const command = grokCommandValue(body);
        return command !== null && existsSync(command) && entryNamesInstall(body);
    };
    /** T728: [any node, any agentmbx install's entry script] running `mcp` is ours, whichever Node or install wrote it. */
    const nodeEntryForm = (body) => {
        const command = grokCommandValue(body), args = sectionArgs(body);
        return command !== null && Array.isArray(args) && args.length === 2 && args[1] === "mcp" && typeof args[0] === "string"
            && runsAgentmbx(shJoin([command, args[0]]));
    };
    const ours = (body) => grokCommandValue(body) === wantCommand && body.includes(`args = ${wantArgs}`); // exact match (review med 5)
    // T532: ours in any older form too — a single-binary command (mise shim, bare, absolute) running
    // `agentmbx mcp`, or [any node, this install's entry] (T533). Uninstall removes those as well;
    // only another tool's mbx (agentmbx-fork, a foreign server) stays.
    const oursAnyForm = (body) => {
        if (ours(body) || entryNamesInstall(body))
            return true;
        const command = grokCommandValue(body);
        const args = sectionArgs(body);
        return command !== null && /(^|\/)agentmbx$/.test(command) && Array.isArray(args) && args.length === 1 && args[0] === "mcp";
    };
    /** The section body with an adequate startup timeout: append ours when absent, raise a too-short one. */
    const withTimeout = (body) => {
        const m = /(^|\r?\n)([ \t]*startup_timeout_sec[ \t]*=[ \t]*)(\d+)/.exec(body);
        if (!m)
            return body.endsWith("\n") ? body + timeoutLine : `${body}\n${timeoutLine}`;
        return Number(m[3]) >= MCP_STARTUP_TIMEOUT_SEC ? body : body.replace(m[0], `${m[1]}${m[2]}${MCP_STARTUP_TIMEOUT_SEC}`);
    };
    return {
        // T502 back-compat: a section an older setup wrote (no startup_timeout_sec) is still wired;
        // doctor warns about the missing timeout and the next setup run repairs the line.
        isWired: (cur) => {
            if (cur === null)
                return false;
            const st = grokMcpState(cur);
            return st.form === "section" && (ours(st.body) || entryCurrent(st.body));
        },
        install: (cur) => {
            const st = cur === null ? { form: "absent" } : grokMcpState(cur);
            if (st.form === "foreign")
                return cur;
            if (st.form === "section") {
                let body = st.body;
                if (!ours(body) && !entryCurrent(body)) {
                    const command = grokCommandValue(body);
                    // Ours in any older form (shim/bare single binary, or [node, this install's entry] with a
                    // missing node — T533): replace in place. Anything else is another tool's mbx — never
                    // overwritten (review med 5: agentmbx-fork is not ours).
                    const oursOlder = command !== null && (/(^|\/)agentmbx$/.test(command) || entryNamesInstall(body) || (launcherCommand(cmd) && nodeEntryForm(body)));
                    if (!oursOlder)
                        return cur;
                    // rewrite ONLY our command/args lines — the user's other keys in the section stay
                    body = body
                        .replace(/(^|\r?\n)[ \t]*command[ \t]*=[^\n]*(\r?\n)/, (_, p1, p2) => `${p1}command = ${JSON.stringify(wantCommand)}${p2}`)
                        .replace(/(^|\r?\n)[ \t]*args[ \t]*=[ \t]*\[[^\]]*\][^\n]*(\r?\n)/, (_, p1, p2) => `${p1}args = ${wantArgs}${p2}`);
                }
                const nextBody = withTimeout(body);
                if (nextBody === st.body)
                    return cur;
                return guarded(cur, (cur ?? "").replace(st.body, () => nextBody));
            }
            const eol = (cur ?? "").includes("\r\n") ? "\r\n" : "\n";
            return guarded(cur, (cur ?? "") + (cur ? eol : "") + sectionText());
        },
        uninstall: (cur) => {
            if (cur === null)
                return cur;
            const st = grokMcpState(cur);
            if (st.form !== "section" || !oursAnyForm(st.body))
                return cur;
            // the whole section goes; exactly one separator \n install added before it goes too
            const start = (cur ?? "").indexOf(st.body);
            const removalStart = start > 0 && (cur ?? "")[start - 1] === "\n" ? start - ((cur ?? "")[start - 2] === "\r" ? 2 : 1) : start;
            let next = (cur ?? "").slice(0, removalStart) + (cur ?? "").slice(start + st.body.length);
            if (next.trim() === "")
                next = null;
            return guarded(cur, next);
        },
    };
}
/** The command configured in `[mcp_servers.mbx]`, not the one setup would write. A missing file,
 *  a non-section form, or invalid TOML has no command to check. */
export function grokMcpConfiguredCommand(home) {
    try {
        const dir = (home === homedir() && process.env.GROK_HOME) || join(home, ".grok");
        const cur = read(join(dir, "config.toml"));
        if (cur === null)
            return null;
        const st = grokMcpState(cur);
        return st.form === "section" ? grokCommandValue(st.body) : null;
    }
    catch {
        return null;
    }
}
// ---- T502/T504: what the harness configs currently hold --------------------------------------
const entryArgv = (e) => {
    if (!e || typeof e !== "object")
        return null;
    const o = e;
    if (typeof o.command !== "string")
        return null;
    return [o.command, ...(Array.isArray(o.args) ? o.args.filter((a) => typeof a === "string") : [])];
};
/** The MCP command argv a CLI's config currently holds for mbx, without the trailing "mcp"
 *  subcommand: [node, script] for what T504's setup writes, [binary] for the older shim/direct
 *  forms (likewise [node, script] through codex/grok's command+args shape). Null when the config
 *  is absent, unparsable, or holds no mbx entry. */
export function mcpConfiguredCmd(home, cli) {
    const raw = (() => {
        try {
            if (cli === "claude")
                return entryArgv(parseObj(read(join(home, ".claude.json"))).mcpServers?.mbx);
            if (cli === "codex") {
                const cur = read(join(codexDir(home), "config.toml"));
                if (cur === null)
                    return null;
                const t = tryParseToml(cur);
                if (!t)
                    return null;
                return entryArgv(t.mcp_servers?.mbx);
            }
            if (cli === "opencode") {
                const cur = read(opencodeConfig(home));
                if (cur === null)
                    return null;
                const { target } = opencodeMcpContainer(parseJsonc(cur));
                const e = target && member(target, "mbx")?.value;
                if (e?.kind !== "object")
                    return null;
                const v = valueOf(cur, e);
                return Array.isArray(v?.command) ? v.command.filter((a) => typeof a === "string") : null;
            }
            if (cli === "kimi") {
                const dir = (home === homedir() && process.env.KIMI_CODE_HOME) || join(home, ".kimi-code");
                const cur = read(join(dir, "mcp.json"));
                if (cur === null)
                    return null;
                let obj;
                try {
                    obj = JSON.parse(cur);
                }
                catch {
                    return null;
                }
                return entryArgv(obj?.mcpServers ? obj.mcpServers.mbx : null);
            }
            if (cli === "grok") {
                const dir = (home === homedir() && process.env.GROK_HOME) || join(home, ".grok");
                const cur = read(join(dir, "config.toml"));
                if (cur === null)
                    return null;
                const st = grokMcpState(cur);
                if (st.form !== "section")
                    return null;
                const command = grokCommandValue(st.body);
                if (command === null)
                    return null;
                const a = /^[ \t]*args[ \t]*=[ \t]*(\[[^\n]*\])/m.exec(st.body)?.[1];
                let list = null;
                if (a) {
                    try {
                        list = JSON.parse(a);
                    }
                    catch {
                        list = null;
                    }
                } // the JSON flow form setup writes
                return [command, ...(Array.isArray(list) ? list.filter((x) => typeof x === "string") : [])];
            }
            if (cli === "hermes") {
                const cur = read(hermesConfigPath(home));
                if (cur === null)
                    return null;
                const e = hermesMcpParse(cur);
                return e && e.command !== null ? [e.command, ...(e.args ?? [])] : null;
            }
            if (cli === "agy") {
                const cur = read(agyMcpConfigPath(home));
                if (cur === null)
                    return null;
                let obj;
                try {
                    obj = JSON.parse(cur);
                }
                catch {
                    return null;
                }
                return entryArgv(obj?.mcpServers ? obj.mcpServers.mbx : null);
            }
        }
        catch {
            return null;
        }
        return null;
    })();
    return raw && raw[raw.length - 1] === "mcp" ? raw.slice(0, -1) : raw;
}
/** The explicit MCP startup timeout (seconds) a CLI's config currently holds for mbx — T502's
 *  doctor check reads exactly this. Null when it is missing or unparseable; claude and kimi have
 *  no such field in their MCP config shape and always read null (they are never checked). */
export function mcpConfiguredTimeout(home, cli) {
    try {
        if (cli === "codex") {
            const cur = read(join(codexDir(home), "config.toml"));
            if (cur === null)
                return null;
            const t = tryParseToml(cur);
            if (!t)
                return null;
            const v = t.mcp_servers?.mbx?.startup_timeout_sec;
            return typeof v === "number" ? v : null;
        }
        if (cli === "opencode") {
            const cur = read(opencodeConfig(home));
            if (cur === null)
                return null;
            const { target } = opencodeMcpContainer(parseJsonc(cur));
            const e = target && member(target, "mbx")?.value;
            if (e?.kind !== "object")
                return null;
            const timeout = valueOf(cur, e).timeout;
            // T541: OpenCode 2.0 rejects a numeric timeout and drops the whole server. Only the object
            // form counts; a number reads as unset so doctor warns and the next setup run rewrites it.
            if (!timeout || typeof timeout !== "object" || Array.isArray(timeout))
                return null;
            const startup = timeout.startup;
            return typeof startup === "number" ? startup / 1000 : null; // startup is milliseconds
        }
        if (cli === "grok") {
            const dir = (home === homedir() && process.env.GROK_HOME) || join(home, ".grok");
            const cur = read(join(dir, "config.toml"));
            if (cur === null)
                return null;
            const st = grokMcpState(cur);
            if (st.form !== "section")
                return null;
            const m = /^[ \t]*startup_timeout_sec[ \t]*=[ \t]*(\d+)/m.exec(st.body);
            return m ? Number(m[1]) : null;
        }
        if (cli === "hermes") {
            const cur = read(hermesConfigPath(home));
            if (cur === null)
                return null;
            return hermesMcpParse(cur)?.connectTimeout ?? null;
        }
    }
    catch {
        return null;
    }
    return null;
}
/** Grok events the harness runs. PostToolUse is the one whose additionalContext is delivered.
 *  Stop continues a turn that is ending (T385, user-guide 10-hooks.md). PermissionRequest stays out. */
const GROK_HOOK_EVENTS = [["SessionStart", "session-start"], ["UserPromptSubmit", "prompt"], ["PostToolUse", "post-tool"], ["Stop", "stop"]];
const grokHookSub = (event) => GROK_HOOK_EVENTS.find((e) => e[0] === event)?.[1] ?? null;
/** Ours is exactly `…/agentmbx hook <sub> --cli <cli>` (bare or quoted path). A composed command
 *  is someone else's hook and is left alone. */
function isOurGrokHookCommand(command, sub) {
    const tail = ` hook ${sub} --cli grok`;
    if (!command.endsWith(tail))
        return false;
    return runsAgentmbx(command.slice(0, -tail.length));
}
function inlineHookCommand(body) {
    // T532: `\\[\s\S]` so a line-ending-backslash fold does not truncate the value; the fold unescapes to nothing.
    const m = /command[ \t]*=[ \t]*"((?:[^"\\]|\\[\s\S])*)"/.exec(body);
    if (!m)
        return null;
    try {
        return JSON.parse(`"${m[1].replace(/\\\r?\n[ \t]*/g, "")}"`);
    }
    catch {
        return null;
    }
}
/** One `[[hooks.<Event>]]` table, including the newline that ends its last line. Contiguous
 *  tables meet exactly (end === next start), so a block uninstall removes only the bytes it added.
 *  T532: grok's own `grok hooks add` writes the hook as a nested `[[hooks.<Event>.hooks]]` table
 *  under the (often empty) event header — those nested headers continue the span; only a header
 *  that is not our nested table ends it. Without this the nested form's `command =` line sits
 *  outside the span, the entry is not recognised as ours, and setup appends a duplicate. */
function grokHookSpans(cur) {
    const re = /[ \t]*\[\[[ \t]*hooks[ \t]*\.[ \t]*([A-Za-z]+)[ \t]*\]\][ \t]*(?:#[^\r\n]*)?\r?\n/g;
    const spans = [];
    for (const m of cur.matchAll(re)) {
        const start = m.index ?? 0, event = m[1];
        let after = start + m[0].length, end = cur.length;
        for (;;) {
            const next = /\r?\n[ \t]*\[/.exec(cur.slice(after));
            if (!next)
                break;
            const at = after + next.index + next[0].length - 1; // the '[' itself
            const head = /^(\[\[[^\]\r\n]*\]\]|\[[^\]\r\n]*\])/.exec(cur.slice(at))?.[1] ?? "";
            const nested = new RegExp(`^\\[\\[[ \\t]*hooks[ \\t]*\\.[ \\t]*${event}[ \\t]*\\.[ \\t]*hooks[ \\t]*\\]\\]$`).test(head);
            if (!nested) {
                end = at;
                break;
            }
            after = at + head.length;
        }
        const text = cur.slice(start, end);
        const command = inlineHookCommand(text);
        // T526 review rule: something that looks like ours but cannot be parsed confidently is
        // reported (a `manual` row), never duplicated and never rewritten.
        const suspect = command === null && /agentmbx|hook[ \t]+[a-z-]+[ \t]+--cli/.test(text);
        spans.push({ start, end, event, command, suspect });
    }
    return spans;
}
/** `[hooks]` / `[hooks.Name]` is one table. `[[hooks.Name]]` is an array of tables. smol-toml
 *  accepts both in one document; Grok's config must not. A file that already uses the table form
 *  is left untouched. */
function grokPlainHooksTable(cur) {
    return /^[ \t]*\[hooks(?:\.[A-Za-z0-9_-]+)?\][ \t]*(?:#[^\r\n]*)?\r?$/m.test(cur);
}
function grokHooks(cmd) {
    const tableText = (event, command) => `[[hooks.${event}]]\nhooks = [{ type = "command", command = ${JSON.stringify(command)}, timeout = 10 }]\n`;
    const oursIn = (cur, event, sub) => grokHookSpans(cur)
        .filter((s) => s.event === event && s.command !== null && isOurGrokHookCommand(s.command, sub));
    return {
        // T526 review rule: a hook entry that looks like ours but cannot be parsed confidently blocks
        // the edit — setup reports a `manual` row and touches nothing, never appends next to it.
        blocked: (cur) => {
            if (cur === null)
                return null;
            const suspect = grokHookSpans(cur).find((s) => s.suspect);
            return suspect ? `hooks.${suspect.event} mentions agentmbx but its command is not a plain TOML string; edit it by hand` : null;
        },
        install: (cur) => {
            if (cur !== null && (tryParseToml(cur) === null || grokPlainHooksTable(cur)))
                return cur;
            let next = cur ?? "";
            const missing = [];
            for (const [event, sub] of GROK_HOOK_EVENTS) {
                const want = hookCommand(cmd, sub, "grok");
                const ours = oursIn(next, event, sub);
                if (!ours.length) {
                    missing.push(tableText(event, want));
                    continue;
                }
                if (ours[0].command !== want && ours[0].command !== null && !hookNamesInstalledEntry(ours[0].command, sub, "grok", cmd)) {
                    // T532: `\\[\s\S]` so a line-ending-backslash-folded command is replaced whole — the
                    // canonical single line in, the folded continuation bytes gone.
                    const body = next.slice(ours[0].start, ours[0].end)
                        .replace(/(command[ \t]*=[ \t]*)"(?:[^"\\]|\\[\s\S])*"/, `$1${JSON.stringify(want)}`);
                    next = next.slice(0, ours[0].start) + body + next.slice(ours[0].end);
                }
                const extra = oursIn(next, event, sub).slice(1);
                for (const s of extra.reverse())
                    next = next.slice(0, s.start) + next.slice(s.end);
            }
            if (missing.length) {
                const block = missing.join("");
                next = next === "" ? block : next + (next.includes("\r\n") ? "\r\n" : "\n") + block;
            }
            return guarded(cur, next === "" ? null : next);
        },
        uninstall: (cur) => {
            if (cur === null || tryParseToml(cur) === null)
                return cur;
            const spans = grokHookSpans(cur).filter((s) => {
                const sub = grokHookSub(s.event);
                return !!sub && s.command !== null && isOurGrokHookCommand(s.command, sub);
            });
            if (!spans.length)
                return cur;
            const groups = [];
            for (const s of spans) {
                const g = groups.at(-1);
                if (g && g.end === s.start)
                    g.end = s.end;
                else
                    groups.push({ start: s.start, end: s.end });
            }
            let next = cur;
            for (const g of groups.reverse()) {
                // One separator newline per group — the same byte install added before an appended block.
                let start = g.start;
                if (start > 0 && next[start - 1] === "\n")
                    start -= next[start - 2] === "\r" ? 2 : 1;
                next = next.slice(0, start) + next.slice(g.end);
            }
            if (next.trim() === "")
                next = "";
            return guarded(cur, next === "" ? null : next);
        },
    };
}
const isOurHook = (command, event, cli, cmd) => (command.includes(` hook ${event} --cli ${cli}`) && (command.includes("agentmbx") || command.startsWith(shJoin(cmd))))
    // T342: the bundled sh fast path is ours too, so setup upgrades an old direct command to it (and back)
    || (event === "post-tool" && cli === "claude" && command.includes("claude-posttool.sh"));
/** T342: when the bundled skill ships the post-tool wrapper, PostToolUse runs it (zero node starts
 *  in steady state); otherwise the event keeps the direct `agentmbx hook` command (SEA bundles
 *  SKILL.md only). The wrapper alone decides nothing — it always falls through to the full hook
 *  on any doubt, so hook decisions stay identical. It gets the setup's own resolved command: a
 *  desktop-started Claude has a minimal PATH (review high — never rely on PATH agentmbx). */
const posttoolFastPath = (home, cmd) => (sub) => {
    if (sub !== "post-tool")
        return null;
    const script = join(skillDest(home), "scripts", "claude-posttool.sh");
    return existsSync(script) ? `sh ${shJoin([script])} ${shJoin(cmd)}` : null;
};
/** T654: `sh <this home's claude-posttool.sh> <node> <entry>` stays current when that node meets
 *  the engines floor and the entry is this install. The wrapper does not end in `hook post-tool`,
 *  so hookNamesInstalledEntry cannot see it; without this, a different node is rewritten. */
function posttoolFastPathCurrent(command, home) {
    const tokens = shellTokens(command);
    if (!tokens || tokens.length !== 4 || !/(^|\/)sh$/.test(tokens[0]))
        return false;
    const script = join(skillDest(home), "scripts", "claude-posttool.sh");
    try {
        if (!existsSync(script) || realpathSync(tokens[1]) !== realpathSync(script))
            return false;
    }
    catch {
        return false;
    }
    return nodeMeetsEnginesFloor(tokens[2]) && scriptNamesThisInstall(tokens[3]);
}
const HOOK_SUBS = ["session-start", "session-end", "prompt", "permission", "post-tool", "stop"];
/** T654: the node binary of a hook command that is current for this install, else null. */
export function currentHookNode(command, cli, home) {
    for (const sub of HOOK_SUBS) {
        if (!hookNamesInstalledEntry(command, sub, cli))
            continue;
        const tail = ` hook ${sub} --cli ${cli}`;
        const tokens = shellTokens(command.slice(0, -tail.length));
        return tokens?.[0] ?? null;
    }
    if (cli === "claude" && posttoolFastPathCurrent(command, home)) {
        const tokens = shellTokens(command);
        return tokens?.[2] ?? null;
    }
    return null;
}
function hookCommandCurrent(command, sub, cli, home, cmd) {
    if (launcherCommand(cmd))
        return false;
    if (hookNamesInstalledEntry(command, sub, cli))
        return true;
    return sub === "post-tool" && cli === "claude" && !!home && posttoolFastPathCurrent(command, home);
}
const read = (p) => existsSync(p) ? readFileSync(p, "utf8") : null;
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
export function defaultWhich(bin) {
    for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
        const p = join(dir, bin);
        try {
            accessSync(p, constants.X_OK);
            return p;
        }
        catch { /* next */ }
    }
    return null;
}
export function isSea() {
    try {
        return createRequire(import.meta.url)("node:sea").isSea();
    }
    catch {
        return false;
    }
}
/** The argv agents should run (T504): the SEA binary alone, else the absolute node binary running this
 *  process plus the absolute, symlink-resolved agentmbx entry script. The mise/asdf shim is deliberately
 *  not used: a mise upgrade or node pin rewrites or removes the shim and breaks every harness at once,
 *  while node + script stays valid as long as the install directory does. */
export function resolveCommand(home = homedir(), which = defaultWhich) {
    const launcher = activeLauncher(home); // T728: setup installs it first; every config then runs it
    if (launcher)
        return [launcher];
    if (isSea())
        return [process.execPath];
    return [process.execPath, realpathSync(fileURLToPath(new URL("../bin/agentmbx.js", import.meta.url)))];
}
/** macOS: `scutil --get LocalHostName`; elsewhere the short hostname. Lowercased, a-z0-9-. */
export function defaultHostName() {
    let n = "";
    if (process.platform === "darwin") {
        try {
            n = execFileSync("scutil", ["--get", "LocalHostName"], { encoding: "utf8" }).trim();
        }
        catch { /* fall back */ }
    }
    if (!n)
        n = hostname().split(".")[0];
    return n.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40) || "host";
}
// ---- JSON (plain) helpers --------------------------------------------------------------------
const jsonIndent = (t) => (t && /^\{\s*\n([ \t]+)"/.exec(t)?.[1]) || "  ";
const jsonOut = (obj, cur) => JSON.stringify(obj, null, jsonIndent(cur)) + (cur === null || cur.endsWith("\n") ? "\n" : "");
const parseObj = (cur) => {
    if (cur === null || !cur.trim())
        return {};
    const v = JSON.parse(cur);
    if (!v || typeof v !== "object" || Array.isArray(v))
        throw new Error("expected a JSON object");
    return v;
};
/** [CLI event, `agentmbx hook` subcommand]. PermissionRequest is YOLO (docs/POLICY.md §5): it answers only under an active policy. */
const HOOK_EVENTS = [["SessionStart", "session-start"], ["UserPromptSubmit", "prompt"], ["PermissionRequest", "permission"]];
/** Claude and Codex also take a Stop hook that can keep the turn going ({"decision":"block"}) when mail arrived mid-turn. */
export const STOP_EVENTS = [...HOOK_EVENTS, ["Stop", "stop"]];
export const SETUP_HOOK_TIMEOUT_SEC = 10;
/** Hooks in the Claude/Codex shape: { hooks: { Event: [ { hooks: [ {type, command} ] } ] } }. Appends groups; never edits others.
 *  `commandFor` overrides the command for an event (T342: PostToolUse runs the bundled sh fast
 *  path when the skill script is installed; absent, the event keeps the direct `agentmbx hook`. */
function jsonHooks(events, cli, cmd, commandFor, home) {
    const install = (cur) => {
        const obj = parseObj(cur);
        let changed = false;
        const hooks = (obj.hooks ??= {});
        for (const [ev, sub] of events) {
            const want = commandFor?.(sub) ?? hookCommand(cmd, sub, cli);
            const groups = (hooks[ev] ??= []);
            const ours = groups.flatMap((g) => (g.hooks ?? []).filter((h) => isOurHook(h.command ?? "", sub, cli, cmd)));
            if (!ours.length) {
                groups.push({ hooks: [{ type: "command", command: want, timeout: SETUP_HOOK_TIMEOUT_SEC }] });
                changed = true;
                continue;
            }
            // T533/T654: [another node that meets the engines floor, this install's entry] is current,
            // including Claude's post-tool sh wrapper. Never rewritten to this shell's node path.
            if (ours[0].command !== want && !hookCommandCurrent(ours[0].command ?? "", sub, cli, home, cmd)) {
                ours[0].command = want;
                changed = true;
            }
            if (ours.length > 1) { // duplicates from earlier runs: keep the first
                for (const g of groups)
                    g.hooks = (g.hooks ?? []).filter((h) => h === ours[0] || !isOurHook(h.command ?? "", sub, cli, cmd));
                hooks[ev] = groups.filter((g) => (g.hooks ?? []).length);
                changed = true;
            }
        }
        return changed ? jsonOut(obj, cur) : cur;
    };
    const uninstall = (cur) => {
        if (cur === null)
            return null;
        const obj = parseObj(cur);
        let changed = false;
        const hooks = obj.hooks;
        if (!hooks)
            return cur;
        for (const [ev, sub] of events) {
            const groups = hooks[ev];
            if (!Array.isArray(groups))
                continue;
            const kept = [];
            for (const g of groups) {
                const before = g.hooks ?? [];
                const after = before.filter((h) => !isOurHook(h.command ?? "", sub, cli, cmd));
                if (after.length !== before.length) {
                    changed = true;
                    if (after.length)
                        kept.push({ ...g, hooks: after });
                }
                else
                    kept.push(g);
            }
            if (kept.length)
                hooks[ev] = kept;
            else if (changed)
                delete hooks[ev];
        }
        if (changed && !Object.keys(hooks).length)
            delete obj.hooks;
        return changed ? jsonOut(obj, cur) : cur;
    };
    return { install, uninstall };
}
/** { <key>: { mbx: <entry> } } in a plain JSON file (Claude's ~/.claude.json, Kimi's mcp.json). */
function jsonServer(key, entry, matches, deleteWhenEmpty = false) {
    return {
        install: (cur) => {
            const obj = parseObj(cur);
            const servers = (obj[key] ??= {});
            if (servers.mbx && matches(servers.mbx))
                return cur;
            servers.mbx = entry;
            return jsonOut(obj, cur);
        },
        uninstall: (cur) => {
            if (cur === null)
                return null;
            const obj = parseObj(cur);
            const servers = obj[key];
            if (!servers?.mbx)
                return cur;
            delete servers.mbx;
            if (deleteWhenEmpty && !Object.keys(servers).length && Object.keys(obj).length === 1)
                return null;
            return jsonOut(obj, cur);
        },
    };
}
// ---- TOML (text) helpers ---------------------------------------------------------------------
/** Line range [start, end) of `[header]` and its sub-tables `[header.*]`. */
function tomlTable(lines, header) {
    const start = lines.findIndex((l) => l.trim() === `[${header}]`);
    if (start < 0)
        return null;
    let end = start + 1;
    while (end < lines.length) {
        const t = lines[end].trim();
        if (t.startsWith("[") && !t.startsWith(`[${header}.`))
            break;
        end++;
    }
    while (end > start + 1 && lines[end - 1].trim() === "")
        end--; // keep the blank separator outside
    return [start, end];
}
const appendBlock = (cur, block) => {
    const t = cur ?? "";
    return t === "" ? `${block}\n` : `${t.endsWith("\n") ? t : `${t}\n`}\n${block}\n`;
};
const removeBlock = (text, start, end) => {
    const lines = text.split("\n");
    let s = start, e = end;
    if (s > 0 && lines[s - 1].trim() === "")
        s--; // the blank line appendBlock added before it
    else if (e < lines.length && lines[e].trim() === "")
        e++;
    lines.splice(s, e - s);
    return lines.join("\n");
};
function codexServer(cmd) {
    const mcpArgs = [...cmd.slice(1), "mcp"];
    // T502: codex aborts an MCP whose startup exceeds startup_timeout_sec (seconds); write 30 explicitly.
    const block = [`[mcp_servers.mbx]`, `command = ${JSON.stringify(cmd[0])}`, `args = ${JSON.stringify(mcpArgs).replace(/","/g, `", "`)}`,
        `default_tools_approval_mode = "approve"`, `startup_timeout_sec = ${MCP_STARTUP_TIMEOUT_SEC}`, 'env_vars = ["CODEX_HOME"]'];
    return {
        // T502 back-compat: an entry an older setup wrote (no startup_timeout_sec) is still wired; doctor
        // warns about the missing timeout and the next setup run repairs the line.
        isWired: (cur) => {
            if (cur === null)
                return false;
            const t = tryParseToml(cur);
            if (!t)
                return false;
            const e = t.mcp_servers?.mbx;
            return !!e && (e.command === cmd[0] && JSON.stringify(e.args ?? []) === JSON.stringify(mcpArgs) || mcpNodeScriptCurrent(e, cmd));
        },
        install: (cur) => {
            const lines = (cur ?? "").split("\n");
            const r = tomlTable(lines, "mcp_servers.mbx");
            if (!r)
                return appendBlock(cur, block.join("\n"));
            // T533: wired by another shell's node + this install's entry, node still there: leave the bytes alone.
            const t = tryParseToml(cur ?? "");
            const e = t ? t.mcp_servers?.mbx : undefined;
            if (!t || (e && mcpNodeScriptCurrent(e, cmd)))
                return cur;
            // A pinned profile or structured env_vars only rules out editing env_vars, not repairing the launcher.
            const names = e?.env_vars ?? [];
            const forward = e?.env?.CODEX_HOME === undefined && Array.isArray(names)
                && names.every(s => typeof s === "string") && !names.includes("CODEX_HOME");
            const next = block.slice(0, -1);
            if (forward)
                next.push("env_vars = " + JSON.stringify([...names, "CODEX_HOME"]));
            // Keep user assignments byte-for-byte, including multiline arrays and inline tables.
            const managed = new Set(next.slice(1).map(line => line.split(" ")[0]));
            let end = r[0] + 1;
            while (end < r[1] && !lines[end].trim().startsWith("[")) {
                const start = end;
                let entry = tryParseToml(lines[end++]);
                while (!entry && end < r[1])
                    entry = tryParseToml(lines.slice(start, ++end).join("\n"));
                if (!entry)
                    return cur;
                if (!managed.has(Object.keys(entry)[0]))
                    next.push(...lines.slice(start, end));
            }
            lines.splice(r[0], end - r[0], ...next);
            return lines.join("\n");
        },
        uninstall: (cur) => {
            if (cur === null)
                return null;
            const r = tomlTable(cur.split("\n"), "mcp_servers.mbx");
            return r ? removeBlock(cur, r[0], r[1]) : cur;
        },
    };
}
const KIMI_BEGIN = "# >>> agentmbx (managed by agentmbx setup; remove with: agentmbx setup --uninstall) >>>";
const KIMI_END = "# <<< agentmbx <<<";
function kimiHooks(cmd) {
    const blockFor = (events) => [KIMI_BEGIN,
        ...events.flatMap(([ev, sub]) => ["[[hooks]]", `event = "${ev}"`, `command = ${JSON.stringify(hookCommand(cmd, sub, "kimi"))}`, "timeout = 10"]),
        KIMI_END];
    const present = (cur, ev, sub) => {
        const hooks = tryParseToml(cur)?.hooks;
        return Array.isArray(hooks) && hooks.some(h => h && typeof h === "object" && h.event === ev
            && typeof h.command === "string" && isOurHookCommand(h.command, sub, "kimi", hookCommand(cmd, sub, "kimi")));
    };
    const find = (lines) => {
        const s = lines.indexOf(KIMI_BEGIN), e = lines.indexOf(KIMI_END, s);
        return s >= 0 && e > s ? [s, e + 1] : null;
    };
    return {
        blocked: (cur) => cur !== null && tryParseToml(cur) === null ? "config.toml is not valid TOML" : null,
        isWired: (cur) => cur !== null && STOP_EVENTS.every(([ev, sub]) => present(cur, ev, sub)),
        install: (cur) => {
            if (cur !== null && tryParseToml(cur) === null)
                return cur;
            const lines = (cur ?? "").split("\n");
            const r = find(lines);
            // Kimi can rewrite TOML and discard comments. Existing command/event pairs remain hooks
            // without markers; preserve their bytes and add only pairs that are actually missing.
            const outside = r ? [...lines.slice(0, r[0]), ...lines.slice(r[1])].join("\n") : cur ?? "";
            const missing = STOP_EVENTS.filter(([ev, sub]) => !present(outside, ev, sub));
            if (!r)
                return missing.length ? guarded(cur, appendBlock(cur, blockFor(missing).join("\n"))) : cur;
            const block = missing.length ? blockFor(missing) : [];
            if (same(lines.slice(r[0], r[1]), block))
                return cur;
            lines.splice(r[0], r[1] - r[0], ...block);
            return guarded(cur, lines.join("\n"));
        },
        uninstall: (cur) => {
            if (cur === null)
                return null;
            const r = find(cur.split("\n"));
            if (!r)
                return cur;
            const out = removeBlock(cur, r[0], r[1]);
            return out.trim() === "" ? null : out;
        },
    };
}
// ---- OpenCode hooks plugin (T391) -------------------------------------------------------------
// OpenCode has no settings-file hooks: its first-party mechanism is a plugin module that the TUI
// auto-loads from ~/.config/opencode/plugins/. The plugin below translates OpenCode events onto the
// same `agentmbx hook <event> --cli opencode` contract every other CLI uses:
//   session.created -> session-start (bind + inbox note)   tool.execute.after -> post-tool
//   session.idle    -> stop (Stop continuation)
// Ours-detection is a first-line marker; a file without it is foreign and is never touched (T347
// bar: byte-exact install, byte-exact uninstall, local edits reported instead of overwritten).
export const opencodePluginPath = (home) => join(home, ".config/opencode/plugins/agentmbx.ts");
const OPENCODE_PLUGIN_MARKER = "// agentmbx-plugin v1 (T391) — managed by `agentmbx setup --only opencode`";
/** True when the file's first line starts with our marker: ours-current or ours-stale, never a user's edit. */
const isOpencodePluginOurs = (cur) => cur !== null && cur.split("\n", 1)[0].trim().startsWith(OPENCODE_PLUGIN_MARKER);
/** The exact plugin source setup writes. `cmd` is embedded as a JSON string[] and executed with
 *  node:child_process execFile (each element a literal argv entry — B3); AGENTMBX_DEV is stripped
 *  from the child env because the npm-installed launcher runs src/*.ts under it and Node refuses
 *  type-stripping under node_modules (an env leak into an OpenCode server process silently killed
 *  every hook call on 2026-10-06). */
export function opencodePluginSource(cmd, ver) {
    const bin = JSON.stringify(cmd);
    return `${OPENCODE_PLUGIN_MARKER} (agentmbx ${ver})
// Local edits make this file foreign: setup stops managing it and doctor reports it.
// Uninstall with: agentmbx setup --uninstall --only opencode
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** Only text we produced ourselves is ever injected: a Stop {"decision":"block"} reason, or a
 *  run of [mbx]/probe-ok lines (a session-start note is several of our lines joined by newline).
 *  Anything else on hook stdout is ignored (B1b/B2). */
const hookReason = (out: string): string | null => {
  const lines = out.split("\\n");
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].trim();
    if (!t) continue;
    try {
      const j = JSON.parse(t) as { decision?: unknown; reason?: unknown };
      if (j && j.decision === "block" && typeof j.reason === "string" && j.reason) return j.reason;
    } catch { /* not JSON */ }
    if (t.startsWith("[mbx]") || t.startsWith("probe ok")) {
      const run = [t]; // B2b: capture the whole consecutive run of ours, never a partial note
      for (let k = i + 1; k < lines.length; k++) {
        const u = lines[k].trim();
        if (!u.startsWith("[mbx]") && !u.startsWith("probe ok")) break;
        run.push(u);
      }
      return run.join("\\n");
    }
  }
  return null;
};

/** The spawn seam: tests replace globalThis.__mbxSpawn (read per call); production runs the real
 *  CLI. AGENTMBX_DEV is stripped from the child env: the npm-installed launcher runs src/*.ts
 *  under it and Node refuses type-stripping under node_modules (the 2026-10-06 env leak silently
 *  killed every hook). */
type Spawn = (bin: string[], args: string[], input: string, cb: (out: string) => void) => void;
const realSpawn: Spawn = (bin, args, input, cb) => {
  try {
    const env = { ...process.env };
    delete env.AGENTMBX_DEV;
    const child = execFile(bin[0], [...bin.slice(1), ...args], { encoding: "utf8", timeout: 20_000, env }, (e, out) => cb(e ? "" : String(out ?? "")));
    child.stdin?.end(input);
  } catch { cb(""); }
};
const spawnCli: Spawn = (bin, args, input, cb) => ((globalThis as { __mbxSpawn?: Spawn }).__mbxSpawn ?? realSpawn)(bin, args, input, cb);

/** T518: the plugin is already inside the serve that hosts this session, so a note is admitted
 *  in-process. A POST to the shared service with resume:true made that service start a second
 *  agent loop on a standalone session (T524). resume:false admits without a wake; delivery
 *  "queue" waits for idle instead of steering the current turn. The id is a hash of session,
 *  hook and text, so a retry is the same admission and a different note is a different one. */
type NoteCtx = { session?: { synthetic?: (body: Record<string, unknown>) => Promise<unknown>; prompt?: (body: Record<string, unknown>) => Promise<unknown> } };
const noteId = (sid: string, hook: string, text: string, nonce = ""): string =>
  "msg_" + createHash("sha256").update(sid + "\\0" + hook + "\\0" + text + (nonce ? "\\0" + nonce : "")).digest("hex").slice(0, 32);
// T642: a post-tool note repeats its text whenever the unread count repeats ("[mbx] 7 unread ..."), and the host keeps one message
// per id, so a text-only id silently dropped every repeat for the session's lifetime. The post-tool fallback passes a nonce (the
// marker of the delivery it reports); a T187 retry of one occurrence still reuses its id.
const inject = async (ctx: NoteCtx, sid: string, hook: string, text: string, nonce = ""): Promise<boolean> => {
  if (!sid || !text) return false;
  const body = { sessionID: sid, id: noteId(sid, hook, text, nonce), text, resume: false, delivery: "queue" };
  const session = ctx?.session;
  try {
    if (typeof session?.synthetic === "function") {
      const result = await session.synthetic(body);
      if (hook !== "resume-entry" || nativeMsgId(result)) return true;
    }
  } catch { /* this host has no synthetic: try prompt with the same admission */ }
  try {
    if (typeof session?.prompt === "function") {
      const result = await session.prompt(body);
      if (hook !== "resume-entry" || nativeMsgId(result)) return true;
    }
  } catch { return false; }
  return false;
};

/** T519: the daemon's loopback queue is how a standalone serve receives a wake. null disables the
 *  poll (unit tests set it so they never touch a daemon). A string is that port. Otherwise the
 *  daemon port the sidebar already uses. */
const wakePort = (): string | null => {
  const seam = (globalThis as { __mbxWakePort?: string | null }).__mbxWakePort;
  if (seam === null) return null;
  if (typeof seam === "string" && seam.length > 0) return seam;
  const env = process.env.MBX_PORT;
  return env && env.length > 0 ? env : "7373";
};
/** The receipt is the id the host returned, not the id we offered. A direct id and a data.id both count. */
const nativeMsgId = (result: unknown): string | null => {
  if (!result || typeof result !== "object") return null;
  const r = result as { id?: unknown; data?: { id?: unknown } };
  const id = typeof r.id === "string" ? r.id : r.data && typeof r.data.id === "string" ? r.data.id : "";
  return id.startsWith("msg_") ? id : null;
};
/** T544: hook notes stay resume:false (T518). A daemon wake is the same in-process call with
 *  resume:true. Live on an idle standalone TUI, resume:false returned a msg_ receipt and wrote
 *  no session_message, so the turn never started; resume:true wrote one synthetic row, one
 *  assistant row, and then idle. This still does not POST to the shared service (T524). */
const admitWake = async (ctx: NoteCtx, sid: string, text: string): Promise<string | null> => {
  if (!sid || !text) return null;
  const body = { sessionID: sid, id: noteId(sid, "wake", text), text, resume: true, delivery: "queue" };
  const session = ctx?.session;
  try {
    if (typeof session?.synthetic === "function") return nativeMsgId(await session.synthetic(body));
  } catch { /* this host has no synthetic: try prompt with the same admission */ }
  try {
    if (typeof session?.prompt === "function") return nativeMsgId(await session.prompt(body));
  } catch { return null; }
  return null;
};
/** A service-hosted plugin must not evaluate: that races the daemon's HTTP reply. Standalone is
 *  --stdio, or any argv that is not the shared service. */
const standaloneServe = (): boolean => {
  const argv = process.argv;
  const service = argv.some((a) => a === "--service" || String(a).startsWith("--service="));
  const stdio = argv.includes("--stdio");
  return stdio || !service;
};
const permissionWatching = { on: false };
/** Ask this machine's daemon, then set effect on the in-process evaluate hook. A skip, a down
 *  daemon, or a missing hook leaves the prompt. This never posts to the shared OpenCode service
 *  and does not use the T519 wake queue. */
const watchPermission = (ctx: NoteCtx & { permission?: { hook?: (name: string, fn: (req: { sessionID?: string; effect?: string }) => Promise<void> | void) => void } }): void => {
  if (permissionWatching.on || !standaloneServe() || wakePort() === null) return;
  const hook = ctx?.permission?.hook;
  if (typeof hook !== "function") return;
  permissionWatching.on = true;
  try {
    hook("evaluate", async (req) => {
      const sid = req && typeof req.sessionID === "string" ? req.sessionID : "";
      const port = wakePort();
      if (!sid || !port) return;
      try {
        const res = await fetch("http://127.0.0.1:" + port + "/v1/opencode-permission?session=" + encodeURIComponent(sid) + "&pid=" + String(process.pid));
        if (!res.ok) return;
        const body = await res.json() as { decision?: unknown };
        if (body && body.decision === "allow" && req && typeof req === "object") req.effect = "allow";
      } catch { /* leave the prompt */ }
    });
  } catch { permissionWatching.on = false; }
};
const wakeWatching = new Set<string>();
/** T681: a wake HTTP call that failed (a lost receipt leaves the daemon's attempt unknown) is written to
 *  MBX_HOME/logs/opencode-plugin.log, never to the TUI: at most one line per kind every 10 s, the file kept under 64 KB. */
const WAKE_LOG_EVERY_MS = 10_000, WAKE_LOG_MAX = 64 * 1024;
const wakeLogged = new Map<string, number>();
const logWake = (kind: string, sid: string, detail: string): void => {
  const now = Date.now(), last = wakeLogged.get(kind);
  if (last !== undefined && now - last < WAKE_LOG_EVERY_MS) return;
  wakeLogged.set(kind, now);
  try {
    const dir = join(process.env.MBX_HOME || join(homedir(), ".local", "share", "agentmbx"), "logs");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = join(dir, "opencode-plugin.log");
    try { if (statSync(file).size > WAKE_LOG_MAX) writeFileSync(file, ""); } catch { /* not there yet */ }
    appendFileSync(file, new Date(now).toISOString() + " " + kind + " session=" + sid + " pid=" + process.pid + " " + detail.slice(0, 300) + "\\n", { mode: 0o600 });
  } catch { /* logging never surfaces in the host */ }
};
const failure = (e: unknown): string => e instanceof Error ? e.name + ": " + e.message : String(e);
const pause = (ms: number) => new Promise<void>((r) => { const t = setTimeout(r, ms); t.unref(); });
/** One long-poll per session, started once the session id is known, so both plugin generations share it.
 *  The poll admits through the serve we are already inside. It never posts to the shared service. */
const watchWake = (ctx: NoteCtx, sid: string): void => {
  // T646: the shared service is woken by the daemon's direct POST; its poll only competed with a tab's poll for the same session.
  if (!sid || wakeWatching.has(sid) || wakePort() === null || !standaloneServe()) return;
  wakeWatching.add(sid);
  void (async () => {
    while (wakeWatching.has(sid)) {
      const port = wakePort();
      if (!port) { wakeWatching.delete(sid); return; }
      const base = "http://127.0.0.1:" + port + "/v1/opencode-wake";
      let text: string | null = null;
      try {
        const res = await fetch(base + "?session=" + encodeURIComponent(sid) + "&pid=" + String(process.pid));
        if (res.status === 204) { await pause(200); continue; }
        if (!res.ok) { logWake("poll", sid, "status " + res.status); await pause(1000); continue; }
        const j = await res.json() as { text?: unknown };
        text = typeof j.text === "string" && j.text ? j.text : null;
      } catch (e) {
        if (wakePort() === null) { wakeWatching.delete(sid); return; }
        logWake("poll", sid, failure(e)); // an offer whose response never arrived ends as an unknown attempt
        await pause(1000);
        continue;
      }
      if (!text) continue;
      // T647: mid-turn, a wake would queue until the turn ends and then alert for mail the turn may already have handled (the
      // post-tool notice shows new mail mid-turn). Decline it: the daemon keeps the mail delivered and offers again afterwards.
      // A turn older than TURN_STALE_MS is not trusted (a missed end event must not hold wakes back for good).
      const since = turnSince.get(sid);
      if (since !== undefined && Date.now() - since < TURN_STALE_MS) {
        try {
          const res = await fetch(base, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ sessionID: sid, id: "busy", pid: process.pid }) });
          if (!res.ok) logWake("busy", sid, "status " + res.status);
        } catch (e) { logWake("busy", sid, failure(e)); /* the daemon's receipt wait ends as unknown */ }
        continue;
      }
      const id = await admitWake(ctx, sid, text);
      if (!id) { logWake("admit", sid, "the session API returned no msg_ id; no receipt is posted"); continue; }
      try {
        // T642: say whether the wake landed behind a turn in progress, so the sender's receipt can tell it waits for that turn.
        // T672: name this serve so the receipt settles its own offer, not a sibling serve's for the same session.
        const since = turnSince.get(sid);
        const res = await fetch(base, { method: "POST", headers: { "content-type": "application/json" },
          body: JSON.stringify({ sessionID: sid, id, pid: process.pid, ...(since ? { turn_since: new Date(since).toISOString() } : {}) }) });
        if (!res.ok) logWake("receipt", sid, "status " + res.status);
      } catch (e) { logWake("receipt", sid, failure(e)); /* the receipt wait ends; nothing is sent to the shared service */ }
    }
  })();
};

/** T642: a session is mid-turn from its first tool call (or execution start) until its turn ends (idle / execution succeeded).
 *  Delivery "queue" holds a note or a wake until that end, so the post-tool notice rides the tool result instead. */
const turnSince = new Map<string, number>();
/** T700: tools this turn has already run. The first tool of a turn may place a resume note even on the v2 path,
 *  where session.execution.started marks the turn before any tool runs; later tools in that same turn are mid-turn. */
const turnTools = new Map<string, number>();
const TURN_STALE_MS = 30 * 60_000;
const markTurn = (sid: string): void => { if (!turnSince.has(sid)) { turnSince.set(sid, Date.now()); turnTools.set(sid, 0); } };
const endTurn = (sid: string): void => { turnSince.delete(sid); turnTools.delete(sid); };
/** T675: the turn ended. Tell the daemon (receipt id "idle"), so its next normal pass may wake this session for mail still
 *  unhandled instead of waiting out the busy backoff. It admits nothing. True only when the daemon took it, which means the
 *  wake path owns the post-turn alert for this session; false keeps the stop hook as the fallback. */
const turnEnded = async (sid: string): Promise<boolean> => {
  endTurn(sid);
  const port = wakePort();
  if (!port || !wakeWatching.has(sid)) return false;
  try {
    const res = await fetch("http://127.0.0.1:" + port + "/v1/opencode-wake", { method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ sessionID: sid, id: "idle", pid: process.pid }) });
    if (!res.ok) logWake("idle", sid, "status " + res.status);
    return res.ok;
  } catch (e) { logWake("idle", sid, failure(e)); return false; }
};
/** This session's post-tool marker, or null. bindSession bumps it on every bind and the daemon sweep deletes it once the session is
 *  unbound, so a new session has none until it binds (T643). */
const readMarker = (sid: string): string | null => {
  try {
    const dir = join(process.env.MBX_HOME || join(homedir(), ".local", "share", "agentmbx"), "posttool");
    return readFileSync(join(dir, "opencode-" + sid + ".marker"), "utf8").trim() || null;
  } catch { return null; }
};
/** The occurrence a post-tool note reports: the marker the daemon bumped for the delivery, else the time. */
const postToolNonce = (sid: string): string => readMarker(sid) ?? "t" + Date.now();
/** T643: session.created fires with the first prompt, so a queued session-start note always lands after the first turn, and an
 *  unbound one ("no mailbox identity yet") is false by then if that turn claimed or registered. The unbound note is held with the
 *  marker seen at hold time: the session's next tool result carries it if the marker is unchanged (still unbound), and a changed
 *  marker (a bind) drops it. A turn that ends with it still held and unbound queues it, so it lands as the next turn starts. */
const startHeld = new Map<string, { text: string; marker: string | null }>();
const releaseStartNote = async (ctx: NoteCtx, sid: string, event: string, place?: (text: string) => boolean): Promise<void> => {
  const held = startHeld.get(sid);
  if (!held) return;
  if (readMarker(sid) !== held.marker) { startHeld.delete(sid); return; } // bound since: the note is no longer true
  if (event === "post-tool") {
    if (place && place(held.text)) startHeld.delete(sid);
    return; // an error or non-text result keeps it for the next tool result or the turn's end
  }
  startHeld.delete(sid);
  await inject(ctx, sid, "session-start", held.text);
};
/** v1 tool.execute.after(input, output): the model reads output.output as the tool result. */
const appendV1 = (output: unknown, text: string): boolean => {
  const o = output as { output?: unknown } | undefined;
  if (!o || typeof o !== "object" || typeof o.output !== "string") return false;
  o.output = o.output + "\\n\\n" + text;
  return true;
};
/** v2 execute.after: a completed result's content is what the model reads; string or Content[] only (T642 D1a). An error
 *  result, or one with no text content, is left alone and the note falls back to the queue. */
const appendV2 = (event: unknown, text: string): boolean => {
  const e = event as { status?: unknown; result?: { content?: unknown } & Record<string, unknown> } | undefined;
  if (!e || e.status !== "completed" || !e.result || typeof e.result !== "object") return false;
  const content = e.result.content;
  if (typeof content === "string") { e.result = { ...e.result, content: content + "\\n\\n" + text }; return true; }
  if (Array.isArray(content)) { e.result = { ...e.result, content: [...content, { type: "text", text }] }; return true; }
  return false;
};

/** T341: the post-tool fast path, the same rule as Claude's sh wrapper (T342). OpenCode runs the
 *  post-tool hook on every tool call; steady state is "nothing new". The daemon bumps
 *  posttool/opencode-<sid>.marker whenever the hook's decision could change (a delivery, a bind) and
 *  the full hook records the marker it processed in .last. marker == last (non-empty) means the
 *  decision is provably unchanged, so no node process starts. Any doubt runs the full hook. */
const postToolSteady = (sid: string): boolean => {
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sid)) return false;
  try {
    const dir = join(process.env.MBX_HOME || join(homedir(), ".local", "share", "agentmbx"), "posttool");
    const marker = readFileSync(join(dir, "opencode-" + sid + ".marker"), "utf8");
    return marker.length > 0 && marker === readFileSync(join(dir, "opencode-" + sid + ".last"), "utf8");
  } catch { return false; }
};

/** One hook call: the JSON payload goes in on stdin; stdout is captured; a reason we recognize is
 *  admitted through the hosting serve's session API. A failure never surfaces. The same call starts
 *  the standalone wake poll once the session id is known. */
const call = async (ctx: NoteCtx, bin: string[], event: string, payload: Record<string, unknown>, pending: Map<string, string>,
  resumeTold: Set<string>, place?: (text: string) => boolean): Promise<void> => {
  try {
    const sid = typeof payload.session_id === "string" ? payload.session_id : null;
    // Captured before this hook marks or ends the turn. T700: the v2 event loop marks the turn at
    // session.execution.started, before its first tool, so "turn open" is not the same as "a tool already ran".
    const since = sid ? turnSince.get(sid) : undefined;
    const turnOpen = since !== undefined && Date.now() - since < TURN_STALE_MS;
    const firstTool = event === "post-tool" && (turnTools.get(sid ?? "") ?? 0) === 0;
    if (sid) watchWake(ctx, sid);
    if (sid && event === "post-tool") { markTurn(sid); turnTools.set(sid, (turnTools.get(sid) ?? 0) + 1); }
    if (sid && event === "stop") endTurn(sid);
    if (sid && (event === "post-tool" || event === "stop")) await releaseStartNote(ctx, sid, event, place);
    // T187: retry an unadmitted notice on an existing hook, without bypassing the zero-spawn fast path.
    // A turn already running, or a host with no session note API, keeps the note and says so once.
    const sayResumeFallback = (session: string, text: string) => {
      const key = session + "\\0" + text;
      if (resumeTold.has(key)) return;
      resumeTold.add(key);
      const line = "[mbx] Resume note was not admitted. Call mbx_whoami, then mbx_inbox. Mail is unchanged.";
      if (!(place && place(line))) logWake("resume", session, "not admitted; mail unchanged");
    };
    let placed: string | null = null;
    const deliver = async () => {
      if (!sid) return;
      const text = pending.get(sid);
      if (!text) return;
      // T700: the first tool of a turn is where a resume notice belongs, even when the v2 path marked the turn
      // at execution.started. A successful placement is the only proof that the note reached the model, so only
      // then is the pending copy dropped.
      if (text === placed) { pending.delete(sid); return; }
      if (event === "post-tool" && firstTool && place && place(text)) { placed = text; if (pending.get(sid) === text) pending.delete(sid); return; }
      if (turnOpen && event !== "stop") { sayResumeFallback(sid, text); return; }
      // T700: a note kept across a turn is never acknowledged-and-dropped on a receipt. resume:false can return a
      // msg_ id without writing a session_message (T544), and resume:true would start a turn on an idle TUI, so the
      // next turn's first tool places it. A fresh conversation's start note keeps its queued admission, which the
      // host materialises as the conversation begins; only that event may admit without a tool result.
      if (event !== "session-start") return;
      const api = typeof ctx?.session?.synthetic === "function" || typeof ctx?.session?.prompt === "function";
      if (!api) { sayResumeFallback(sid, text); return; }
      if (await inject(ctx, sid, "resume-entry", text) && pending.get(sid) === text) pending.delete(sid);
    };
    await deliver();
    // T675: with this session's wake poll live, the daemon's wake is the one post-turn alert: it starts a turn and offers only
    // mail still unhandled. The stop note is resume:false (T518), so it only queued behind that wake and showed after it.
    if (event === "stop" && sid && await turnEnded(sid)) return;
    if (event === "post-tool" && sid && postToolSteady(sid)) return;
    const nonce = event === "post-tool" && sid ? postToolNonce(sid) : "";
    const out = await new Promise<string>((resolve) => spawnCli(bin, ["hook", event, "--cli", "opencode"], JSON.stringify(payload), resolve));
    for (const line of out.split("\\n")) {
      try {
        const notice = JSON.parse(line).mbx_resume;
        if (sid && notice?.session_id === sid && typeof notice.text === "string" && notice.text.length <= 1200
          && notice.text.split("\\n").length <= 8 && notice.text.split("\\n").every((l: string) => l.startsWith("[mbx]"))) pending.set(sid, notice.text);
      } catch { /* only our bounded, exact-session resume envelope counts */ }
    }
    await deliver();
    const reason = hookReason(out);
    // T642: a post-tool notice goes into the tool result, which the model reads within the turn; the queue only as a fallback.
    if (reason && sid && event === "session-start" && readMarker(sid) === null) startHeld.set(sid, { text: reason, marker: null }); // T643
    else if (reason && sid && !(event === "post-tool" && place && place(reason))) await inject(ctx, sid, event, reason, nonce);
  } catch { /* hook failures must never surface in the host TUI */ }
};

const runFor = (ctx: NoteCtx, bin: string[], cwd: string | undefined) => {
  const pending = new Map<string, string>(), resumeTold = new Set<string>();
  return (event: string, payload: Record<string, unknown>, place?: (text: string) => boolean) => call(ctx, bin, event, { cwd, ...payload }, pending, resumeTold, place);
};

const sidOf = (v: unknown): string | undefined => {
  const o = v as { sessionID?: unknown; session_id?: unknown; id?: unknown; info?: unknown; session?: unknown; properties?: unknown } | undefined;
  const info = (o?.info ?? o?.session ?? o?.properties) as { id?: unknown; directory?: unknown } | undefined;
  return typeof o?.sessionID === "string" ? o.sessionID : typeof o?.session_id === "string" ? o.session_id
    : typeof o?.id === "string" && o.id.startsWith("ses_") ? o.id : typeof info?.id === "string" ? info.id : undefined;
};

/** Use native event/Session.Info location metadata, never a directory to discover a conversation. */
const directoryOf = (v: unknown): string | undefined => {
  const data = v as { info?: unknown; session?: unknown } | undefined;
  const info = (data?.info ?? data?.session ?? v) as { location?: { directory?: unknown }; directory?: unknown } | undefined;
  const directory = info?.location?.directory ?? info?.directory;
  return typeof directory === "string" && directory ? directory : undefined;
};

/** OpenCode v1 generation: the loader calls this factory with { $, client, directory } and runs the
 *  returned hooks object (v1 names: session.created/session.idle/tool.execute.after). */
export const AgentMBXHooks = async (ctx: NoteCtx & { $?: unknown; client?: unknown; directory?: string }) => {
  watchPermission(ctx);
  const directory = ctx?.directory;
  const run = runFor(ctx, ${bin}, directory);
  return {
    event: async ({ event }: { event?: { type?: string; properties?: Record<string, unknown> } }) => {
      const sid = sidOf(event?.properties);
      if (!sid) return;
      if (event?.type === "session.created") return run("session-start", { session_id: sid, cwd: directoryOf(event.properties) ?? directory, mbx_entry: "created" });
      if (event?.type === "session.idle") return run("stop", { session_id: sid });
    },
    "tool.execute.after": async (input: { sessionID?: unknown; session_id?: unknown }, output?: { output?: unknown }) => {
      const sid = sidOf(input);
      if (sid) return run("post-tool", { session_id: sid }, (text) => appendV1(output, text));
    },
  };
};

// OpenCode v2 validates a DEFAULT plugin object ({ id, ... effect/setup }) and dispatches through
// the CONTEXT API — the v1 returned-hooks object is never consumed (verified against the
// v2-native opencode-goal server: ctx.event.subscribe() as an async iterable, filtered by
// event.location.directory, and ctx.tool.hook("execute.after", fn)). v1's session.idle is v2's
// session.execution.succeeded; both map to the same stop contract, bounded by the stopseen marker.
export default {
  id: "agentmbx-hooks",
  server: AgentMBXHooks,
  async setup(ctx: NoteCtx & {
    location?: { directory?: string };
    event?: { subscribe?: (o?: unknown) => AsyncIterable<{ type?: string; location?: { directory?: string }; data?: unknown }> };
    tool?: { hook?: (name: "execute.after", fn: (input: unknown) => unknown) => unknown };
    permission?: { hook?: (name: string, fn: (req: { sessionID?: string; effect?: string }) => Promise<void> | void) => void };
  }) {
    watchPermission(ctx);
    const dir = ctx?.location?.directory;
    const run = runFor(ctx, ${bin}, dir);
    const here = (ev: { location?: { directory?: string }; data?: unknown }) => {
      const directory = ev.location?.directory ?? directoryOf(ev.data);
      return !directory || !dir || directory === dir;
    };
    const ctl = new AbortController();
    void (async () => {
      try {
        const stream = ctx?.event?.subscribe?.({ signal: ctl.signal });
        if (!stream) return;
        for await (const ev of stream) {
          const sid = sidOf(ev?.data);
          if (!sid || !here(ev)) continue;
          if (ev.type === "session.created") void run("session-start", { session_id: sid, cwd: ev.location?.directory ?? directoryOf(ev.data) ?? dir, mbx_entry: "created" });
          else if (ev.type === "session.idle" || ev.type === "session.execution.succeeded") void run("stop", { session_id: sid });
          else if (ev.type === "session.tool.called" && !ctx?.tool?.hook) void run("post-tool", { session_id: sid });
          else if (ev.type === "session.execution.started") markTurn(sid);
          // T647: Esc ends a turn with interrupted, an error with failed; neither emits succeeded or idle, so end the turn here
          // too, or a mid-turn wake decline would hold every wake back for this session until TURN_STALE_MS.
          else if (ev.type === "session.execution.interrupted" || ev.type === "session.execution.failed") void turnEnded(sid);
        }
      } catch { /* aborted or the stream ended: never surface in the host */ }
    })();
    // T642: awaited, so a notice can be placed in this tool's result before OpenCode hands it to the model.
    try { ctx?.tool?.hook?.("execute.after", async (input: unknown) => { const sid = sidOf(input); if (sid) await run("post-tool", { session_id: sid }, (text) => appendV2(input, text)); }); } catch { /* optional */ }
    return () => ctl.abort();
  },
};
`;
}
/** The managed version header (T486): every file we generate for OpenCode carries the agentmbx
 *  release it was written by — the ` (agentmbx <ver>)` suffix on a managed marker line, or the
 *  "version" field of a package.json we own. A file that differs from the current template only
 *  there is still ours and still functional: doctor calls it wired, and setup neither rewrites it
 *  nor restarts the OpenCode service for it (a running service only reads config at start, and a
 *  restart mid-session is exactly the disruption T486 removes). */
const MANAGED_VERSION_LINE = / \(agentmbx [^)\n]*\)$/;
const stripManagedVersion = (src) => src.split("\n").map((l, i) => (i === 0 && l.startsWith("// agentmbx-") ? l.replace(MANAGED_VERSION_LINE, "") : l)).join("\n");
/** True when `cur` differs from the current template `content` only in the managed version header
 *  (first marker line's ` (agentmbx x.y.z)` suffix). Both must be OUR files with the same marker. */
export const headerOnlyDiff = (cur, content) => cur !== null && stripManagedVersion(cur) === stripManagedVersion(content) && cur !== content;
/** True when two package.json texts we generated differ only in the "version" field. */
export const versionOnlyPackageDiff = (cur, content) => {
    if (cur === null || cur === content)
        return false;
    try {
        const a = JSON.parse(cur), b = JSON.parse(content);
        if (a.name !== b.name || !String(a.name ?? "").startsWith("agentmbx-"))
            return false;
        return JSON.stringify({ ...a, version: 0 }) === JSON.stringify({ ...b, version: 0 });
    }
    catch {
        return false;
    }
};
/** The argv embedded by opencodePluginSource: `runFor(ctx, <json string[]>, ...)`, twice. Both
 *  copies must agree. The template text is not a `const bin =` assignment. */
function embeddedPluginCommand(cur) {
    const found = [];
    for (const m of cur.matchAll(/runFor\(ctx, (\[[^\n]*\]),/g)) {
        try {
            const v = JSON.parse(m[1]);
            if (!Array.isArray(v) || !v.every((x) => typeof x === "string"))
                return null;
            found.push(v);
        }
        catch {
            return null;
        }
    }
    if (!found.length)
        return null;
    const first = JSON.stringify(found[0]);
    return found.every((v) => JSON.stringify(v) === first) ? found[0] : null;
}
/** T654: the node embedded in an OpenCode plugin that is current for this install, else null.
 *  The template text is unchanged; only the comparison treats another good node as the same file. */
export function opencodeWiredNode(cur, ver) {
    if (cur === null || !isOpencodePluginOurs(cur))
        return null;
    const embedded = embeddedPluginCommand(cur);
    if (!embedded || embedded.length < 2 || !nodeMeetsEnginesFloor(embedded[0]) || !scriptNamesThisInstall(embedded[1]))
        return null;
    const alt = opencodePluginSource(embedded, ver);
    if (cur !== alt && !headerOnlyDiff(cur, alt))
        return null;
    return embedded[0];
}
/** The OpenCode hooks edit: one whole file we own. Foreign content is left alone and reported.
 *  T486: a header-only (release-version) difference is ours and wired — install leaves the file
 *  byte-for-byte alone, so no backup row, no rewrite, and no OpenCode service restart.
 *  T654: a plugin whose only difference is a node that meets the engines floor is also current. */
export function opencodeHooks(cmd, ver) {
    const content = opencodePluginSource(cmd, ver);
    const current = (cur) => cur === content || headerOnlyDiff(cur, content) || opencodeWiredNode(cur, ver) !== null;
    return {
        install: (cur) => {
            if (current(cur))
                return cur;
            return (cur === null || isOpencodePluginOurs(cur)) && cur !== content ? content : cur;
        },
        uninstall: (cur) => (cur === null || isOpencodePluginOurs(cur)) ? null : cur,
        isWired: (cur) => current(cur),
    };
}
// ---- OpenCode sidebar plugin (T411) ------------------------------------------------------------
// The T409 spike proved the packaged-plugin shape: a directory whose package.json declares
// "opencode" entrypoints is loaded in BOTH host runtimes, and only the tui entrypoint's context
// carries the slot tree. Setup installs the three generated files under
// ~/.config/opencode/plugins/agentmbx-sidebar/ and registers that directory in tui.json's
// "plugin" array — the list the TUI reads. The hooks plugin (agentmbx.ts) is a separate edit and
// stays byte-for-byte untouched by this one; so does every other entry in tui.json.
export const opencodeSidebarDir = (home) => join(home, ".config/opencode/plugins/agentmbx-sidebar");
export const opencodeTuiConfig = (home) => join(home, ".config/opencode/tui.json");
/** True when the file's first line starts with the sidebar marker: ours-current or ours-stale. */
const isOpencodeSidebarOurs = (cur) => cur !== null && cur.split("\n", 1)[0].trim().startsWith(OPENCODE_SIDEBAR_MARKER);
/** A whole-file edit we own (tui.ts / server.ts): write when absent or ours-stale, never when
 *  foreign; header-only differences are left byte-for-byte alone (T486). */
function opencodeSidebarFile(content, versioned) {
    return {
        install: (cur) => {
            if (versioned && headerOnlyDiff(cur, content))
                return cur;
            return (cur === null || isOpencodeSidebarOurs(cur)) && cur !== content ? content : cur;
        },
        uninstall: (cur) => (cur === null || isOpencodeSidebarOurs(cur)) ? null : cur,
        isWired: (cur) => cur === content || (versioned && headerOnlyDiff(cur, content)),
        blocked: (cur) => cur !== null && !isOpencodeSidebarOurs(cur) ? "file exists and is not ours (first line is not the agentmbx-sidebar marker)" : null,
    };
}
/** T671: how many of AgentMBX's own pre-edit images to keep per file. */
export const BACKUP_KEEP = 2;
/**
 * T671: `<file>.bak-agentmbx-<stamp>` images accumulate one per release, because each setup run writes a new one and
 * nothing ever removes the old ones. Keep the newest `keep` for this exact file and remove the rest. Only names we
 * wrote are considered (`<basename>.bak-agentmbx-`, whose stamp sorts as time), so a user's own file or their own
 * backup name is never touched. Returns the removed paths; a backup that cannot be removed is not a setup failure.
 */
export function pruneAgentmbxBackups(path, keep = BACKUP_KEEP) {
    const dir = dirname(path), prefix = `${basename(path)}.bak-agentmbx-`;
    let names;
    try {
        names = readdirSync(dir);
    }
    catch {
        return [];
    }
    const ours = names.filter((n) => n.startsWith(prefix)).sort().reverse();
    const removed = [];
    for (const n of ours.slice(keep)) {
        const p = join(dir, n);
        try {
            rmSync(p, { force: true });
            removed.push(p);
        }
        catch { /* keep going: the next run tries again */ }
    }
    return removed;
}
/** T671: the OpenCode sidebar package's pre-edit images, per managed file. The package is rewritten on every release,
 *  which is where its accumulation comes from; only our own backup names inside that directory are considered. */
export function pruneSidebarBackups(home, keep = BACKUP_KEEP) {
    const dir = opencodeSidebarDir(home);
    let names;
    try {
        names = readdirSync(dir);
    }
    catch {
        return [];
    }
    const bases = new Set();
    for (const n of names) {
        const at = n.indexOf(".bak-agentmbx-");
        if (at > 0)
            bases.add(n.slice(0, at));
    }
    return [...bases].flatMap((base) => pruneAgentmbxBackups(join(dir, base), keep));
}
/** T671: the write-time prune, gated to the sidebar package directory. The images AgentMBX keeps of other managed
 *  files (the owner's claude settings, codex hooks, …) are recovery points of files we edit, so they are never
 *  dropped here — only the OpenCode sidebar package is bounded. */
export function pruneSidebarFileBackups(home, path, keep = BACKUP_KEEP) {
    const dir = opencodeSidebarDir(home);
    return path !== dir && path.startsWith(`${dir}${sep}`) ? pruneAgentmbxBackups(path, keep) : [];
}
/** The package.json edit: same ownership rule through the package name, with the version field as
 *  its managed version header (T486). */
function opencodeSidebarPackage(content) {
    const isOurs = (cur) => {
        if (cur === null)
            return false;
        try {
            return JSON.parse(cur).name === "agentmbx-sidebar";
        }
        catch {
            return false;
        }
    };
    return {
        install: (cur) => {
            if (versionOnlyPackageDiff(cur, content))
                return cur;
            return (cur === null || isOurs(cur)) && cur !== content ? content : cur;
        },
        uninstall: (cur) => (cur === null || isOurs(cur)) ? null : cur,
        isWired: (cur) => cur === content || versionOnlyPackageDiff(cur, content),
        blocked: (cur) => cur !== null && !isOurs(cur) ? "file exists and is not the agentmbx-sidebar package" : null,
    };
}
/** Insert `valueSrc` (a JSON string) as the last element of array `arr`, preserving the rest of
 *  the text byte-for-byte (the jsonc.ts helpers are object-shaped; arrays parse to members keyed
 *  by index string, so removal can reuse removeMember). */
const indentAt = (text, pos) => /^[ \t]*/.exec(text.slice(text.lastIndexOf("\n", pos - 1) + 1))[0];
function insertArrayItem(text, arr, valueSrc) {
    if (!arr.members.length)
        return text.slice(0, arr.start + 1) + valueSrc + text.slice(arr.start + 1);
    // Splice right after the last element so a matching removeMember (which drops the comma after
    // the previous member when removing the last element) restores the original bytes exactly.
    const last = arr.members[arr.members.length - 1].value;
    const ind = indentAt(text, arr.members[0].value.start);
    return text.slice(0, last.end) + `,\n${ind}${valueSrc}` + text.slice(last.end);
}
/** The tui.json registration edit: adds ONLY our directory to the "plugin" array — the TUI's
 *  plugin list — leaving every other entry, key, comment and formatting byte-for-byte intact.
 *  Uninstall removes only our entry. */
export function opencodeTuiPlugins(entry) {
    const src = JSON.stringify(entry);
    const plugins = (text) => {
        const root = parseJsonc(text);
        if (root.kind !== "object")
            throw new Error("expected a JSON object");
        return member(root, "plugin")?.value;
    };
    return {
        install: (cur) => {
            const text = cur ?? `{\n  "plugin": [${src}]\n}\n`;
            const arr = plugins(text);
            let out;
            if (arr === undefined)
                out = insertMember(text, parseJsonc(text), "plugin", `[${src}]`);
            else if (arr.kind !== "array")
                return cur ?? text; // blocked() reports it; never guess
            else if (arr.members.some((m) => valueOf(text, m.value) === entry))
                return cur ?? text;
            else
                out = insertArrayItem(text, arr, src);
            parseJsonc(out); // never write something we cannot read back
            return out;
        },
        uninstall: (cur) => {
            if (cur === null)
                return null;
            const arr = plugins(cur);
            if (arr?.kind !== "array")
                return cur;
            const idx = arr.members.findIndex((m) => valueOf(cur, m.value) === entry);
            if (idx < 0)
                return cur;
            const out = removeMember(cur, arr, String(idx));
            parseJsonc(out);
            // When the file is exactly what we would have created — our entry and nothing else — it
            // goes away entirely; anything else the user added (other entries, other keys, comments
            // outside our line) keeps the file.
            const root = parseJsonc(out);
            return root.kind === "object" && root.members.length === 1 && root.members[0].key === "plugin" && root.members[0].value.members.length === 0
                ? null : out;
        },
        isWired: (cur) => {
            if (cur === null)
                return false;
            const arr = plugins(cur);
            return arr?.kind === "array" && arr.members.some((m) => valueOf(cur, m.value) === entry);
        },
        blocked: (cur) => {
            if (cur === null)
                return null;
            try {
                const root = parseJsonc(cur);
                const p = root.kind === "object" ? member(root, "plugin") : undefined;
                if (root.kind !== "object")
                    return "tui.json is not a JSON object";
                if (p && p.value.kind !== "array")
                    return `"plugin" is not an array`;
                return null;
            }
            catch {
                return "tui.json does not parse as JSONC";
            }
        },
    };
}
// ---- OpenCode (JSONC) ------------------------------------------------------------------------
/** The object that holds servers: mcp.servers (OpenCode 2), or mcp itself when it already holds servers directly (1.x). */
const opencodeMcpContainer = (root) => {
    const mcp = member(root, "mcp")?.value;
    if (!mcp || mcp.kind !== "object")
        return { mcp, target: undefined };
    const servers = member(mcp, "servers")?.value;
    if (servers?.kind === "object")
        return { mcp, target: servers };
    const v1 = mcp.members.some((m) => m.value.kind === "object" && member(m.value, "type"));
    return { mcp, target: v1 ? mcp : undefined };
};
function opencodeServer(cmd) {
    // T502 / T541: OpenCode 2.0's timeout is milliseconds in {startup, catalog}. A number (what T502
    // wrote) makes 2.0 drop the whole mcp.servers.mbx entry. startup and catalog both get 30000:
    // the measured ~2.2s connect used to sit against a 5000ms default.
    const ms = MCP_STARTUP_TIMEOUT_SEC * 1000;
    const timeoutSrc = `{ "startup": ${ms}, "catalog": ${ms} }`;
    const desired = { type: "local", command: [...cmd, "mcp"], timeout: { startup: ms, catalog: ms } };
    const src = `{ "type": "local", "command": [${desired.command.map((s) => JSON.stringify(s)).join(", ")}], "timeout": ${timeoutSrc} }`;
    const timeoutCurrent = (timeout) => {
        if (!timeout || typeof timeout !== "object" || Array.isArray(timeout))
            return false;
        const t = timeout;
        return typeof t.startup === "number" && t.startup >= ms && typeof t.catalog === "number" && t.catalog >= ms;
    };
    const commandCurrent = (command) => Array.isArray(command) && (JSON.stringify(command) === JSON.stringify(desired.command) ||
        mcpNodeScriptCurrent({ command: command[0], args: command.slice(1) }, cmd));
    return {
        // T502 back-compat: an entry an older setup wrote (no timeout, or a numeric one) is still
        // wired; doctor warns and the next setup run repairs the field.
        isWired: (cur) => {
            if (cur === null)
                return false;
            try {
                const { target } = opencodeMcpContainer(parseJsonc(cur));
                const e = target && member(target, "mbx")?.value;
                if (e?.kind !== "object")
                    return false;
                const v = valueOf(cur, e);
                if (!v || typeof v !== "object")
                    return false;
                if (v.type === "local" && JSON.stringify(v.command ?? null) === JSON.stringify(desired.command))
                    return true;
                // T533: [another node, this install's entry, "mcp"] under any spelling of the node path.
                return Array.isArray(v.command) && mcpNodeScriptCurrent({ command: v.command[0], args: v.command.slice(1) }, cmd);
            }
            catch {
                return false;
            }
        },
        install: (cur) => {
            const text = cur ?? `{\n  "$schema": "https://opencode.ai/config.json"\n}\n`;
            const root = parseJsonc(text);
            if (root.kind !== "object")
                throw new Error("expected a JSON object");
            const { mcp, target } = opencodeMcpContainer(root);
            let out;
            if (!mcp)
                out = insertMember(text, root, "mcp", `{ "servers": { "mbx": ${src} } }`);
            else if (mcp.kind !== "object")
                throw new Error(`"mcp" is not an object`);
            else if (!target)
                out = insertMember(text, mcp, "servers", `{ "mbx": ${src} }`);
            else {
                const m = member(target, "mbx");
                if (m && m.value.kind === "object") {
                    const v = valueOf(text, m.value);
                    // T533: another shell's node + this install's entry stays. T541: only the timeout
                    // value is rewritten, so other mbx keys and other servers stay byte-identical.
                    if (commandCurrent(v?.command) && timeoutCurrent(v?.timeout))
                        return cur;
                    if (commandCurrent(v?.command)) {
                        const t = member(m.value, "timeout");
                        out = t ? replaceValue(text, t, timeoutSrc) : insertMember(text, m.value, "timeout", timeoutSrc);
                    }
                    else
                        out = replaceValue(text, m, src);
                }
                else
                    out = m ? replaceValue(text, m, src) : insertMember(text, target, "mbx", src);
            }
            parseJsonc(out); // never write something we cannot read back
            return out;
        },
        uninstall: (cur) => {
            if (cur === null)
                return null;
            const root = parseJsonc(cur);
            const { target } = opencodeMcpContainer(root);
            if (!target || !member(target, "mbx"))
                return cur;
            const out = removeMember(cur, target, "mbx");
            parseJsonc(out);
            return out;
        },
    };
}
// ---- Hermes (YAML, minimal text edit) --------------------------------------------------------
const hermesIndentOf = (l) => /^ */.exec(l)[0].length;
const hermesTopLevel = (l) => /^[^\s#]/.test(l);
const hermesMcpLocate = (lines) => {
    const h = lines.findIndex((l) => /^mcp_servers:\s*(#.*)?$/.test(l) || /^mcp_servers:\s*(\{\s*\}|null|~)\s*$/.test(l));
    if (h < 0)
        return null;
    let end = h + 1;
    while (end < lines.length && !hermesTopLevel(lines[end]))
        end++;
    const firstChild = lines.slice(h + 1, end).find((l) => l.trim() && !l.trim().startsWith("#"));
    const ind = firstChild ? " ".repeat(hermesIndentOf(firstChild)) : "  ";
    const mbx = lines.findIndex((l, i) => i > h && i < end && l === `${ind}mbx:`);
    let mbxEnd = mbx + 1;
    if (mbx >= 0)
        while (mbxEnd < end && (!lines[mbxEnd].trim() || hermesIndentOf(lines[mbxEnd]) > ind.length))
            mbxEnd++;
    while (mbx >= 0 && mbxEnd > mbx + 1 && !lines[mbxEnd - 1].trim())
        mbxEnd--;
    return { h, end, ind, mbx, mbxEnd, hasChildren: !!firstChild };
};
/** The mcp_servers.mbx entry of a Hermes config text as written values (T502/T504 read what is
 *  configured; a missing block or unparseable lines read as nulls, never guesses). */
const hermesMcpParse = (cur) => {
    const lines = cur.split("\n");
    const r = hermesMcpLocate(lines);
    if (!r || r.mbx < 0)
        return null;
    let command = null, args = null, connectTimeout = null;
    for (let i = r.mbx + 1; i < r.mbxEnd; i++) {
        const t = linesTrim(lines[i]);
        const c = /^command:[ \t]*(.*)$/.exec(t);
        if (c) {
            command = yamlString(c[1]);
            continue;
        }
        const a = /^args:[ \t]*(\[.*\])[ \t]*(#.*)?$/.exec(t);
        if (a) {
            try {
                const v = JSON.parse(a[1]);
                args = Array.isArray(v) ? v.filter((x) => typeof x === "string") : null;
            }
            catch {
                args = null;
            }
            continue;
        }
        const ct = /^connect_timeout:[ \t]*(\d+)[ \t]*(#.*)?$/.exec(t);
        if (ct)
            connectTimeout = Number(ct[1]);
    }
    return { command, args, connectTimeout };
};
const linesTrim = (l) => l.replace(/\r$/, "").trimStart();
function hermesServer(cmd) {
    const mcpArgs = [...cmd.slice(1), "mcp"];
    // T502: hermes' per-server connect_timeout (seconds) is the initial-connection/startup knob
    // (default 60); write it explicitly so a tightened value is visible and doctor-checked.
    const body = (ind) => [`${ind}mbx:`, `${ind}  command: ${JSON.stringify(cmd[0])}`, `${ind}  args: ${JSON.stringify(mcpArgs).replace(/","/g, `", "`)}`, `${ind}  connect_timeout: 60`];
    return {
        // T502 back-compat: an entry an older setup wrote (no connect_timeout) is still wired; doctor
        // warns about the missing timeout and the next setup run repairs the line.
        isWired: (cur) => {
            if (cur === null)
                return false;
            const e = hermesMcpParse(cur);
            return !!e && (e.command === cmd[0] && JSON.stringify(e.args ?? []) === JSON.stringify(mcpArgs) || mcpNodeScriptCurrent({ command: e.command, args: e.args }, cmd));
        },
        install: (cur) => {
            if (cur === null)
                return null;
            const lines = cur.split("\n");
            const r = hermesMcpLocate(lines);
            if (!r)
                return appendBlock(cur, ["mcp_servers:", ...body("  ")].join("\n"));
            // T533: wired by another shell's node + this install's entry, node still there: leave the bytes alone.
            if (r.mbx >= 0) {
                const e = hermesMcpParse(cur);
                if (e && mcpNodeScriptCurrent({ command: e.command, args: e.args }, cmd))
                    return cur;
            }
            const want = body(r.ind);
            if (r.mbx >= 0) {
                if (same(lines.slice(r.mbx, r.mbxEnd), want))
                    return cur;
                lines.splice(r.mbx, r.mbxEnd - r.mbx, ...want);
            }
            else {
                lines[r.h] = "mcp_servers:";
                lines.splice(r.h + 1, 0, ...want);
            }
            return lines.join("\n");
        },
        uninstall: (cur) => {
            if (cur === null)
                return null;
            const lines = cur.split("\n");
            const r = hermesMcpLocate(lines);
            if (!r || r.mbx < 0)
                return cur;
            lines.splice(r.mbx, r.mbxEnd - r.mbx);
            const after = hermesMcpLocate(lines);
            if (!after.hasChildren)
                return removeBlock(lines.join("\n"), after.h, after.h + 1);
            return lines.join("\n");
        },
    };
}
// ---- Hermes hooks (T460) ---------------------------------------------------------------------
// Hermes shell hooks live in a top-level `hooks:` mapping of ~/.hermes/config.yaml: `<event>:` -> a list of {command, timeout}.
// There is no UserPromptSubmit event; pre_llm_call fires once per turn at the same place and injects {"context": "..."} into the
// user message. on_session_start is an observer whose output Hermes drops, so it only carries the real session id for the binding.
// The file is hand-edited YAML, so this is a minimal line edit like hermesServer: only lines of ours are added or removed and every
// other byte stays. A layout that cannot be edited with certainty (flow style, duplicate keys, tabs, anchors, mixed line endings)
// is refused and reported, never rewritten. Hermes runs a new (event, command) pair only after it was approved: see hermesApprovals.
// T526: Hermes itself rewrites this file and folds long scalars onto continuation lines — a folded `command:` is reconstructed
// semantically (and repaired to the canonical single line); a `command:` that visibly looks like ours but cannot be parsed is
// reported for a manual fix, never appended next to.
export const HERMES_HOOK_EVENTS = [["on_session_start", "session-start"], ["pre_llm_call", "prompt"]];
const HERMES_MARK = "# managed by agentmbx setup";
/** Ours is `…/agentmbx hook <sub> --cli <cli>` (bare or quoted path), or exactly the command this setup would write. A command
 *  composed with anything else is someone else's hook and is left alone. The agentmbx part may be any form of ours — shim, bare,
 *  SEA binary, or the node + entry-script pair (T504) under any node path (T533) — see runsAgentmbx. */
function isOurHookCommand(command, sub, cli, exact) {
    if (exact !== undefined && command === exact)
        return true;
    const tail = ` hook ${sub} --cli ${cli}`;
    if (!command.endsWith(tail))
        return false;
    return runsAgentmbx(command.slice(0, -tail.length));
}
/** The string a YAML scalar spells, for the forms a hand-written `command:` takes; null for anything else (block scalar, anchor, flow). */
function yamlString(raw) {
    const t = raw.trim();
    if (t.startsWith("\"")) {
        const m = /^"((?:[^"\\]|\\.)*)"[ \t]*(?:#.*)?$/.exec(t);
        if (!m)
            return null;
        try {
            return JSON.parse(`"${m[1]}"`);
        }
        catch {
            return null;
        }
    }
    if (t.startsWith("'")) {
        const m = /^'((?:[^']|'')*)'[ \t]*(?:#.*)?$/.exec(t);
        return m ? m[1].replace(/''/g, "'") : null;
    }
    if (t === "" || /^[|>&*!\[{#]/.test(t))
        return null;
    return t.replace(/[ \t]+#.*$/, "");
}
// T526: Hermes rewrites ~/.hermes/config.yaml itself and folds long scalars onto indented continuation
// lines, so a `command:` value may span lines. A plain scalar consumes the item's following lines that
// are indented deeper than the key column (a sibling key like `timeout:` sits AT the key column and
// terminates the scalar); each segment gets yamlString's trailing-comment handling. A quoted scalar
// accepts its closing quote on a continuation line (double-quoted with JSON escapes, single-quoted with
// '' doubling), the folded break spelling one space. Block scalars (| >, with chomping/indent indicators)
// read their deeper-indented content lines (> folds to one space, | keeps line breaks). A plain segment
// ending in `\` is Hermes's line-continuation fold: the backslash drops out and the join takes no extra
// space. Anchors, aliases and flow stay null — the conservative posture yamlString already had — and are
// reported (never appended next to) when their visible text looks like one of ours: see hermesHooks.blocked.
function yamlCommandScalar(lines, line, keyCol, stop, raw) {
    const t = raw.trim();
    if (t.startsWith("\"") || t.startsWith("'")) {
        const quote = t[0];
        let body = "", endLine = line, src = t.slice(1);
        for (;;) {
            for (let i = 0; i < src.length; i++) {
                const c = src[i];
                if (quote === "\"" && c === "\\") {
                    body += src.slice(i, i + 2);
                    i++;
                    continue;
                }
                if (quote === "'" && c === "'" && src[i + 1] === "'") {
                    body += "''";
                    i++;
                    continue;
                }
                if (c === quote) {
                    if (quote === "\"") {
                        try {
                            return { value: JSON.parse(`"${body}"`), endLine };
                        }
                        catch {
                            return { value: null, endLine: line };
                        }
                    }
                    return { value: body.replace(/''/g, "'"), endLine };
                }
                body += c;
            }
            endLine++;
            if (endLine >= stop || endLine >= lines.length)
                return { value: null, endLine: line };
            const l = lines[endLine].replace(/\r$/, "");
            if (yamlBlank(l) || yamlIndent(l) <= keyCol || l.trimStart().startsWith("#"))
                return { value: null, endLine: line };
            body += " "; // one folded line break is one space
            src = l.trim();
        }
    }
    const block = /^([|>])([+-]?)([1-9]?)[ \t]*(?:#.*)?$/.exec(t);
    if (block) {
        // Block scalar: content lines sit deeper than the key column; folded (>) joins with one
        // space, literal (|) with line breaks (trailing breaks chomped for the command comparison).
        const segs = [];
        let endLine = line;
        while (endLine + 1 < stop && endLine + 1 < lines.length) {
            const l = lines[endLine + 1].replace(/\r$/, "");
            if (yamlBlank(l) || yamlIndent(l) <= keyCol || l.trimStart().startsWith("#"))
                break;
            endLine++;
            segs.push(l.trim());
        }
        if (!segs.length)
            return { value: null, endLine: line };
        const value = (block[1] === ">" ? segs.join(" ") : segs.join("\n")).replace(/\n+$/, "");
        return { value: value === "" ? null : value, endLine };
    }
    if (t === "" || /^[>&*!\[{#]/.test(t))
        return { value: null, endLine: line };
    const segs = [t.replace(/[ \t]+#.*$/, "").trim()];
    let endLine = line;
    while (endLine + 1 < stop && endLine + 1 < lines.length) {
        const l = lines[endLine + 1].replace(/\r$/, "");
        if (yamlBlank(l) || yamlIndent(l) <= keyCol || l.trimStart().startsWith("#"))
            break;
        endLine++;
        segs.push(l.trim().replace(/[ \t]+#.*$/, "").trim());
    }
    // Fold the segments: a plain break is one space; a segment ending in `\` is a line-continuation
    // marker (Hermes's fold) — the backslash drops out and the join takes no extra space.
    let value = "";
    for (const seg of segs.filter((s) => s !== "")) {
        if (seg.endsWith("\\"))
            value += seg.slice(0, -1);
        else
            value += (value && !value.endsWith(" ") ? " " : "") + seg;
    }
    return { value: value === "" ? null : value, endLine };
}
/** T526: the visible (unparsed) start of a `command:` value that cannot be reconstructed confidently
 *  but plausibly IS one of ours — `agentmbx` with ` hook ` in it, or ending at the agentmbx binary.
 *  Setup never appends next to a possible copy of its own entry: it refuses the file and reports. */
const looksLikeOursHook = (raw) => {
    const v = raw.trim();
    return (/ hook /.test(v) && /agentmbx/.test(v)) || /agentmbx$/.test(v);
};
const yamlBlank = (l) => /^\s*(#.*)?$/.test(l);
const yamlIndent = (l) => /^ */.exec(l)[0].length;
function hermesLayout(lines) {
    const heads = lines.flatMap((l, i) => /^["']?hooks["']?[ \t]*:/.test(l) ? [i] : []);
    if (!heads.length)
        return { kind: "absent" };
    if (heads.length > 1)
        return { kind: "unsafe", reason: "hooks: is defined more than once" };
    const h = heads[0];
    const plain = /^hooks:[ \t]*(#.*)?$/.exec(lines[h].replace(/\r$/, ""));
    const emptyForm = /^hooks: (\{\}|null|~)$/.exec(lines[h].replace(/\r$/, ""));
    if (!plain && !emptyForm)
        return { kind: "unsafe", reason: "hooks: is written inline or quoted, which setup does not edit" };
    let end = h + 1;
    while (end < lines.length && !/^[^\s#]/.test(lines[end]))
        end++;
    const marked = !!plain?.[1]?.startsWith(HERMES_MARK);
    const was = /; was: (\{\}|null|~)$/.exec(plain?.[1] ?? "")?.[1] ?? null;
    const body = [];
    for (let i = h + 1; i < end; i++)
        if (!yamlBlank(lines[i]))
            body.push(i);
    if (emptyForm && body.length)
        return { kind: "unsafe", reason: "hooks: has an inline value and indented lines" };
    if (!body.length)
        return { kind: "empty", h, end, marked: marked || !!emptyForm, was: emptyForm ? emptyForm[1] : was };
    if (body.some((i) => /^ *\t/.test(lines[i])))
        return { kind: "unsafe", reason: "hooks: is indented with tabs" };
    const ind = yamlIndent(lines[body[0]]);
    const keyRe = new RegExp(`^ {${ind}}([A-Za-z_][A-Za-z0-9_-]*):(.*)$`);
    const keys = new Map();
    let current = null;
    for (const i of body) {
        const l = lines[i].replace(/\r$/, "");
        if (yamlIndent(l) < ind)
            return { kind: "unsafe", reason: "hooks: has inconsistent indentation" };
        if (yamlIndent(l) === ind && !/^ *-(\s|$)/.test(l)) {
            const m = keyRe.exec(l);
            if (!m)
                return { kind: "unsafe", reason: `hooks: has a key that is not a plain event name (${l.trim().slice(0, 40)})` };
            if (keys.has(m[1]))
                return { kind: "unsafe", reason: `hooks.${m[1]} is defined more than once` };
            current = { key: i, rest: m[2], last: i };
            keys.set(m[1], current);
        }
        else if (!current)
            return { kind: "unsafe", reason: "hooks: starts with a list item" };
        else
            current.last = i;
    }
    return { kind: "block", h, end, ind, last: body[body.length - 1], marked, keys };
}
/** The list under one event key. `rest` of the key line must be empty (or a comment): an inline value is not edited. */
function hermesEvent(lines, lay, event) {
    const k = lay.keys.get(event);
    if (!k)
        return null;
    if (!/^\s*(#.*)?$/.test(k.rest))
        return { reason: `hooks.${event} is written inline, which setup does not edit` };
    const body = [];
    for (let i = k.key + 1; i <= k.last; i++)
        if (!yamlBlank(lines[i]))
            body.push(i);
    if (!body.length)
        return { key: k.key, last: k.last, itemInd: lay.ind + 2, items: [] };
    const itemInd = yamlIndent(lines[body[0]]);
    const starts = [];
    for (const i of body) {
        const l = lines[i].replace(/\r$/, ""), ci = yamlIndent(l);
        if (ci < itemInd)
            return { reason: `hooks.${event} has inconsistent indentation` };
        if (ci === itemInd) {
            if (!/^ *-(\s|$)/.test(l))
                return { reason: `hooks.${event} is not a plain list` };
            starts.push(i);
        }
    }
    const items = starts.map((start, n) => {
        const stop = n + 1 < starts.length ? starts[n + 1] : k.last + 1;
        const mine = body.filter((i) => i >= start && i < stop);
        const first = /^( *)-( *)(.*)$/.exec(lines[start].replace(/\r$/, ""));
        const keyCol = first[3] ? first[1].length + 1 + first[2].length : yamlIndent(lines[mine[1]] ?? "");
        let command = null, commandLine = -1, commandEndLine = -1, suspect = false;
        for (const i of mine) {
            const text = (i === start ? first[3] : lines[i].replace(/\r$/, "").slice(keyCol)), col = i === start ? keyCol : yamlIndent(lines[i]);
            const m = col === keyCol ? /^command:[ \t]*(.*)$/.exec(text) : null;
            if (!m)
                continue;
            commandLine = i;
            // T526: the value may be folded onto deeper-indented continuation lines (Hermes rewrites this
            // file); reconstruct the semantic scalar and remember the whole span a rewrite must replace.
            const rec = yamlCommandScalar(lines, i, keyCol, stop, m[1]);
            command = rec.value;
            commandEndLine = rec.endLine;
            if (command === null && looksLikeOursHook(m[1]))
                suspect = true;
            break;
        }
        return { start, end: mine[mine.length - 1] + 1, command, commandLine, commandEndLine, ...(suspect ? { suspect } : {}) };
    });
    return { key: k.key, last: k.last, itemInd, items };
}
/** Lines split on \n only: a CRLF file keeps its \r inside each line, so every line we do not touch is returned byte-for-byte and a
 *  file that already mixes endings (hermesServer appends with \n) is edited line by line instead of refused. New lines take the
 *  file's dominant ending. */
const hermesSplit = (cur) => ({ cr: cur.includes("\r\n") ? "\r" : "", lines: cur.split("\n") });
const endCr = (l) => (l.endsWith("\r") ? "\r" : "");
function hermesHooks(cmd) {
    const want = (sub) => hookCommand(cmd, sub, "hermes");
    const sp = (n) => " ".repeat(n);
    const item = (n, command) => [`${sp(n)}- command: ${JSON.stringify(command)}`, `${sp(n + 2)}timeout: 10`];
    const ours = (command, sub) => command !== null && isOurHookCommand(command, sub, "hermes", want(sub));
    const fresh = (ind) => HERMES_HOOK_EVENTS.flatMap(([ev, sub]) => [`${sp(ind)}${ev}:  ${HERMES_MARK}`, ...item(ind + 2, want(sub))]);
    const blocked = (cur) => {
        if (cur === null)
            return null;
        const { lines } = hermesSplit(cur), lay = hermesLayout(lines);
        if (lay.kind === "unsafe")
            return lay.reason;
        if (lay.kind === "block")
            for (const [event] of HERMES_HOOK_EVENTS) {
                const e = hermesEvent(lines, lay, event);
                if (e && "reason" in e)
                    return e.reason;
                // T526 amendment: a `command:` scalar that cannot be reconstructed confidently but visibly looks
                // like one of ours is never appended next to — the file is left untouched for a human fix.
                if (e && e.items.some((it) => it.suspect))
                    return `hooks.${event}: agentmbx hook entry could not be parsed; fix by hand`;
            }
        return null;
    };
    return {
        blocked,
        isWired: (cur) => {
            if (cur === null || blocked(cur) !== null)
                return false;
            const { lines } = hermesSplit(cur), lay = hermesLayout(lines);
            return lay.kind === "block" && HERMES_HOOK_EVENTS.every(([event, sub]) => {
                const e = hermesEvent(lines, lay, event);
                return e !== null && !("reason" in e) && e.items.some(it => ours(it.command, sub));
            });
        },
        install: (cur) => {
            if (cur === null || blocked(cur) !== null)
                return cur;
            const { cr, lines } = hermesSplit(cur), lay = hermesLayout(lines);
            const nl = (ls) => ls.map((l) => l + cr);
            if (lay.kind === "absent") {
                const block = nl(["hooks:  " + HERMES_MARK, ...fresh(2)]).join("\n");
                // a file that ends without a newline gets none at the end either: uninstall then returns it byte-for-byte
                return cur === "" ? block + "\n" : cur.endsWith("\n") ? `${cur}${cr}\n${block}\n` : `${cur}\n${cr}\n${block.slice(0, block.length - cr.length)}`;
            }
            if (lay.kind === "empty") {
                const head = lay.was ? `hooks:  ${HERMES_MARK}; was: ${lay.was}${endCr(lines[lay.h])}` : lines[lay.h];
                return [...lines.slice(0, lay.h), head, ...nl(fresh(2)), ...lines.slice(lay.h + 1)].join("\n");
            }
            let out = lines.slice();
            for (const [event, sub] of HERMES_HOOK_EVENTS) {
                const l = hermesLayout(out), e = hermesEvent(out, l, event);
                const wanted = want(sub);
                if (!e) {
                    out.splice(l.last + 1, 0, ...nl([`${sp(l.ind)}${event}:  ${HERMES_MARK}`, ...item(l.ind + 2, wanted)]));
                    continue;
                }
                const mine = e.items.filter((it) => ours(it.command, sub));
                if (!mine.length) {
                    out.splice(e.items.length ? e.last + 1 : e.key + 1, 0, ...nl(item(e.items.length ? e.itemInd : l.ind + 2, wanted)));
                    continue;
                }
                // a function replacer: a path containing $& or $' must not be read as a replacement pattern.
                // T526: a folded scalar is replaced across its whole line span — the canonical single line in,
                // the continuation lines gone — never leaving a truncated sibling of ours.
                // T533: [another existing node, this install's entry] is current — never rewritten to this shell's node path.
                if (mine[0].command !== wanted && !hookNamesInstalledEntry(mine[0].command, sub, "hermes", cmd)) {
                    const it = mine[0];
                    const line = out[it.commandLine].replace(/(command:[ \t]*).*/, (_m, p1) => p1 + JSON.stringify(wanted));
                    out.splice(it.commandLine, it.commandEndLine - it.commandLine + 1, line);
                }
                for (const extra of mine.slice(1).reverse())
                    out.splice(extra.start, extra.end - extra.start);
            }
            return out.join("\n");
        },
        uninstall: (cur) => {
            if (cur === null || blocked(cur) !== null)
                return cur;
            const { lines } = hermesSplit(cur);
            let out = lines.slice();
            for (const [event, sub] of HERMES_HOOK_EVENTS) {
                const l = hermesLayout(out);
                if (l.kind !== "block")
                    break;
                const e = hermesEvent(out, l, event);
                const mine = e?.items.filter((it) => ours(it.command, sub)) ?? [];
                if (!e || !mine.length)
                    continue;
                for (const it of [...mine].reverse())
                    out.splice(it.start, it.end - it.start);
                const after = hermesLayout(out);
                const left = after.kind === "block" ? hermesEvent(out, after, event) : null;
                if (left && !left.items.length && out[left.key].replace(/\r$/, "").endsWith(HERMES_MARK))
                    out.splice(left.key, left.last - left.key + 1);
            }
            const l = hermesLayout(out);
            if (l.kind === "empty" && l.marked) {
                if (l.was)
                    out[l.h] = `hooks: ${l.was}${endCr(out[l.h])}`;
                else
                    return removeBlock(out.join("\n"), l.h, l.h + 1);
            }
            return out.join("\n");
        },
    };
}
/** Hermes asks for each unseen (event, command) pair before it runs a shell hook, and in the TUI (no tty) it silently skips an
 *  unapproved one. The owner chose that setup writes our pairs into ~/.hermes/shell-hooks-allowlist.json (the documented manual
 *  allowlist format): a guarded JSON edit that adds and removes only entries of ours and leaves every other entry byte-for-byte. */
export const hermesAllowlistPath = (home) => join(home, ".hermes/shell-hooks-allowlist.json");
export const hermesConfigPath = (home) => join(home, ".hermes/config.yaml");
function hermesApprovals(cmd) {
    const wanted = HERMES_HOOK_EVENTS.map(([event, sub]) => ({ event, command: hookCommand(cmd, sub, "hermes") }));
    const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
    const ours = (e) => isObj(e) && typeof e.event === "string" && typeof e.command === "string"
        && HERMES_HOOK_EVENTS.some(([ev, sub]) => ev === e.event && isOurHookCommand(e.command, sub, "hermes"));
    const parse = (cur) => {
        if (cur === null || !cur.trim())
            return { obj: {}, approvals: [] };
        let v;
        try {
            v = JSON.parse(cur);
        }
        catch {
            return "shell-hooks-allowlist.json is not valid JSON";
        }
        if (!isObj(v))
            return "shell-hooks-allowlist.json is not a JSON object";
        if (v.approvals !== undefined && !Array.isArray(v.approvals))
            return "shell-hooks-allowlist.json has an approvals value that is not a list";
        return { obj: v, approvals: v.approvals ?? [] };
    };
    const has = (approvals, w) => approvals.some((e) => isObj(e) && e.event === w.event && e.command === w.command);
    return {
        blocked: (cur) => { const p = parse(cur); return typeof p === "string" ? p : null; },
        install: (cur) => {
            const p = parse(cur);
            if (typeof p === "string")
                return cur;
            // an approval of an older command of ours (the binary moved) can never match again: replace it, never accumulate
            const kept = p.approvals.filter((e) => !ours(e) || wanted.some((w) => has([e], w)));
            const add = wanted.filter((w) => !has(kept, w)).map((w) => ({ approved_at: new Date().toISOString(), command: w.command, event: w.event, script_mtime_at_approval: null }));
            if (!add.length && kept.length === p.approvals.length)
                return cur;
            return jsonOut({ ...p.obj, approvals: [...kept, ...add] }, cur);
        },
        uninstall: (cur) => {
            if (cur === null)
                return null;
            const p = parse(cur);
            if (typeof p === "string")
                return cur;
            const kept = p.approvals.filter((e) => !ours(e));
            if (kept.length === p.approvals.length)
                return cur;
            if (!kept.length && Object.keys(p.obj).every((k) => k === "approvals"))
                return null; // a file setup created holds nothing else
            return jsonOut({ ...p.obj, approvals: kept }, cur);
        },
    };
}
/** Are the hooks setup wrote approved to run? `auto` when hooks_auto_accept is on in config.yaml; HERMES_ACCEPT_HOOKS / --accept-hooks
 *  are per-process and cannot be seen from here. Read-only: doctor reports it, setup writes it.
 *  T547: an allowlist entry matches by this install's entry script and the hook arguments, under any
 *  node binary that still exists (hookNamesInstalledEntry, the same rule as mcpNodeScriptCurrent).
 *  The node path inside ctx.cmd is not part of that match, so doctor run from a different node than
 *  the one that wrote the allowlist still reports approved. An exact command match stays, for the
 *  single-binary form that has no entry script. A foreign script does not match. */
export function hermesConsent(ctx) {
    const wanted = HERMES_HOOK_EVENTS.map(([event, sub]) => ({ event, sub, command: hookCommand(ctx.cmd, sub, "hermes") }));
    if (/^hooks_auto_accept:[ \t]*true[ \t]*(#.*)?\r?$/m.test(read(hermesConfigPath(ctx.home)) ?? ""))
        return { state: "auto", missing: [] };
    const text = read(hermesAllowlistPath(ctx.home));
    if (text === null)
        return { state: "missing", missing: wanted.map((w) => w.event) };
    let approvals;
    try {
        const parsed = JSON.parse(text);
        // the same shapes hermesApprovals refuses: setup cannot repair them, so doctor must not call them merely "missing"
        if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
            return { state: "unreadable", missing: wanted.map((w) => w.event) };
        approvals = parsed.approvals ?? [];
    }
    catch {
        return { state: "unreadable", missing: wanted.map((w) => w.event) };
    }
    if (!Array.isArray(approvals))
        return { state: "unreadable", missing: wanted.map((w) => w.event) };
    const matches = (entry, w) => {
        if (!entry || typeof entry !== "object")
            return false;
        const command = entry.command;
        return entry.event === w.event && typeof command === "string"
            && (command === w.command || hookNamesInstalledEntry(command, w.sub, "hermes", ctx.cmd));
    };
    const missing = wanted.filter((w) => !approvals.some((entry) => matches(entry, w))).map((w) => w.event);
    return { state: missing.length ? "missing" : "approved", missing };
}
export function detect(ctx) {
    const h = ctx.home;
    const d = (cli, bin, dir) => {
        const onPath = ctx.which(bin), path = cli === "codex" ? codexDir(h) : join(h, dir);
        const shown = path === join(h, dir) ? `~/${dir}` : path;
        return { cli, found: !!onPath || existsSync(path), why: onPath ? `${bin} on PATH` : existsSync(path) ? `${shown} exists` : "not found" };
    };
    const hermesCfg = existsSync(join(h, ".hermes/config.yaml"));
    const agyOnPath = ctx.which("agy");
    // ~/.gemini alone is Gemini CLI's; only Antigravity's own data directories mean agy is installed.
    const agyDir = existsSync(join(h, ".gemini/antigravity-cli")) || existsSync(join(h, ".gemini/antigravity"));
    return [d("claude", "claude", ".claude"), d("codex", "codex", ".codex"), d("opencode", "opencode", ".config/opencode"), d("kimi", "kimi", ".kimi-code"), d("grok", "grok", ".grok"),
        { cli: "hermes", found: hermesCfg, why: hermesCfg ? "~/.hermes/config.yaml exists" : ctx.which("hermes") || existsSync(join(h, ".hermes")) ? "no ~/.hermes/config.yaml yet" : "not found" },
        { cli: "agy", found: !!agyOnPath || agyDir, why: agyOnPath ? "agy on PATH" : agyDir ? "~/.gemini/antigravity data exists" : "not found" }];
}
export const opencodeConfig = (home) => {
    const dir = join(home, ".config/opencode");
    return [join(dir, "opencode.jsonc"), join(dir, "opencode.json")].find((p) => existsSync(p)) ?? join(dir, "opencode.jsonc");
};
export function edits(ctx, cli) {
    const { home, cmd } = ctx;
    const mcpArgs = [...cmd.slice(1), "mcp"];
    switch (cli) {
        case "claude": {
            const entry = { type: "stdio", command: cmd[0], args: mcpArgs, env: {} };
            const srv = jsonServer("mcpServers", entry, (e) => (e.command === cmd[0] && same(e.args ?? [], mcpArgs)) || mcpNodeScriptCurrent(e, cmd));
            return [
                { cli, kind: "mcp", item: "MCP server mbx (user scope)", path: join(home, ".claude.json"), ...srv,
                    viaCli: (c, mode, cur) => {
                        if (!c.useClis || !c.which("claude"))
                            return false;
                        const has = !!cur && !!parseObj(cur).mcpServers?.mbx;
                        try {
                            if (has)
                                execFileSync("claude", ["mcp", "remove", "--scope", "user", "mbx"], { stdio: "ignore" });
                            if (mode === "install")
                                execFileSync("claude", ["mcp", "add", "--scope", "user", "mbx", "--", ...cmd, "mcp"], { stdio: "ignore" });
                            return true;
                        }
                        catch {
                            return false;
                        }
                    } },
                { cli, kind: "hooks", item: "hooks SessionStart + SessionEnd + UserPromptSubmit + PostToolUse + PermissionRequest + Stop", path: join(home, ".claude/settings.json"),
                    ...jsonHooks([...STOP_EVENTS, ["PostToolUse", "post-tool"], ["SessionEnd", "session-end"]], "claude", cmd, posttoolFastPath(home, cmd), home),
                    isWired: (cur) => {
                        try {
                            const hooks = (JSON.parse(cur ?? "null")?.hooks ?? {});
                            const directPostTool = (hooks.PostToolUse ?? []).some((g) => (g.hooks ?? []).some((h) => (h.command ?? "").includes(" hook post-tool --cli claude")));
                            if (!directPostTool)
                                return false;
                            // Review medium 4: an old-style wiring counts only if EVERY event is wired in the
                            // old style too — a file holding just PostToolUse must not read as fully wired.
                            const plain = jsonHooks([...STOP_EVENTS, ["PostToolUse", "post-tool"], ["SessionEnd", "session-end"]], "claude", cmd);
                            return plain.install(cur) === cur;
                        }
                        catch {
                            return false;
                        }
                    } },
                { cli, kind: "statusline", item: "statusLine (MBX segment)", path: join(home, ".claude/settings.json"), ...claudeStatusLine(home, cmd),
                    isWired: (cur) => {
                        // Either exact render command is ours and functional (script form when the skill ships
                        // it, direct form otherwise); install() normalizes to the script form on the next run.
                        try {
                            return isOurStatusline(home, "claude", cmd, JSON.parse(cur ?? "null")?.statusLine?.command);
                        }
                        catch {
                            return false;
                        }
                    } },
            ];
        }
        case "codex":
            return [
                { cli, kind: "mcp", item: "[mcp_servers.mbx]", path: join(codexDir(home), "config.toml"), ...codexServer(cmd) },
                { cli, kind: "hooks", item: "hooks SessionStart + UserPromptSubmit + PermissionRequest + Stop", path: join(codexDir(home), "hooks.json"),
                    ...jsonHooks(STOP_EVENTS, "codex", cmd) },
            ];
        case "opencode":
            // T391: OpenCode has no settings-file hooks — the first-party mechanism is the plugin module
            // auto-loaded from ~/.config/opencode/plugins/, translating OpenCode events onto the shared
            // `agentmbx hook ... --cli opencode` contract (session-start / post-tool / stop continuation).
            // T411: the sidebar package (T409's proven shape) is installed beside it under
            // plugins/agentmbx-sidebar/ and registered in tui.json — registration first, so a running
            // TUI never sees a registered-but-missing package mid-edit; uninstall drops the registration
            // before the files. The hooks plugin and every other tui.json entry are never touched.
            return [
                { cli, kind: "mcp", item: "mcp.servers.mbx", path: opencodeConfig(home), ...opencodeServer(cmd) },
                { cli, kind: "hooks", item: "plugin session.created + tool.execute.after + session.idle", path: opencodePluginPath(home), ...opencodeHooks(cmd, version()) },
                { cli, kind: "sidebar", item: "tui.json plugin registration", path: opencodeTuiConfig(home), ...opencodeTuiPlugins(opencodeSidebarDir(home)) },
                { cli, kind: "sidebar", item: "packaged plugin package.json", path: join(opencodeSidebarDir(home), "package.json"), ...opencodeSidebarPackage(opencodeSidebarPackageJson()) },
                { cli, kind: "sidebar", item: "packaged plugin server.ts", path: join(opencodeSidebarDir(home), "server.ts"), ...opencodeSidebarFile(opencodeSidebarServerSource(), false) },
                { cli, kind: "sidebar", item: "packaged plugin status-schema.ts", path: join(opencodeSidebarDir(home), "status-schema.ts"), ...opencodeSidebarFile(opencodeSidebarSchemaSource(), false) },
                { cli, kind: "sidebar", item: "packaged plugin tui.ts", path: join(opencodeSidebarDir(home), "tui.ts"), ...opencodeSidebarFile(opencodeSidebarSource(version()), true) },
            ];
        case "kimi": {
            const kimi = (home === homedir() && process.env.KIMI_CODE_HOME) || join(home, ".kimi-code");
            const srv = jsonServer("mcpServers", { command: cmd[0], args: mcpArgs }, (e) => (e.command === cmd[0] && same(e.args ?? [], mcpArgs)) || mcpNodeScriptCurrent(e, cmd), true);
            return [
                { cli, kind: "mcp", item: "mcpServers.mbx", path: join(kimi, "mcp.json"), ...srv },
                { cli, kind: "hooks", item: "[[hooks]] SessionStart + UserPromptSubmit + PermissionRequest + Stop", path: join(kimi, "config.toml"), ...kimiHooks(cmd) },
                { cli, kind: "statusline", item: "[status_line] (MBX segment)", path: join(kimi, "tui.toml"), ...kimiStatusLine(home, cmd) },
            ];
        }
        case "grok": {
            // T337: setup edits grok's config.toml with the verified text edit ALWAYS (re-review high A:
            // `grok mcp add/remove` rewrites the whole file and drops the user's comments, env and
            // startup_timeout_sec — the CLI's own writer is not byte-preserving). GROK_HOME is honored.
            const dir = (home === homedir() && process.env.GROK_HOME) || join(home, ".grok");
            const config = join(dir, "config.toml");
            return [
                { cli, kind: "mcp", item: "[mcp_servers.mbx] (user scope)", path: config, ...grokMcp(cmd) },
                { cli, kind: "statusline", item: "[ui.status_line] (MBX segment)", path: config, ...grokStatusLine(home, cmd),
                    isWired: (cur) => { try {
                        const st = grokStatus(cur ?? "");
                        return st.form === "section" && isOurStatusline(home, "grok", cmd, grokCommandValue(st.body) ?? undefined);
                    }
                    catch {
                        return false;
                    } } },
                // T384: same file, same parse-guard and byte-exact uninstall as the MCP and status line edits.
                { cli, kind: "hooks", item: "hooks SessionStart + UserPromptSubmit + PostToolUse + Stop", path: config, ...grokHooks(cmd) },
            ];
        }
        case "hermes": {
            // T460: hooks live in the same config.yaml as the MCP server; the allowlist is Hermes's own consent store for them.
            const hh = hermesHooks(cmd), ap = hermesApprovals(cmd);
            return [
                { cli, kind: "mcp", item: "mcp_servers.mbx", path: join(home, ".hermes/config.yaml"), ...hermesServer(cmd) },
                { cli, kind: "hooks", item: "hooks on_session_start + pre_llm_call", path: hermesConfigPath(home), ...hh },
                { cli, kind: "consent", item: "shell-hooks-allowlist.json approvals", path: hermesAllowlistPath(home), mode: 0o600, ...ap },
            ];
        }
        case "agy": {
            const entry = { command: cmd[0], args: mcpArgs };
            const srv = jsonServer("mcpServers", entry, (e) => (e.command === cmd[0] && same(e.args ?? [], mcpArgs)) || mcpNodeScriptCurrent(e), true);
            return [
                { cli, kind: "mcp", item: "mcpServers.mbx", path: agyMcpConfigPath(home), ...srv },
                { cli, kind: "hooks", item: "lifecycle hooks", path: agyHooksConfigPath(home), ...agyHooks(home, cmd),
                    isWired: (cur) => agyHooksStatus(cur, home, cmd) === "current" },
                { cli, kind: "statusline", item: "statusLine (MBX segment)", path: agySettingsPath(home), ...agyStatusLine(home, cmd) },
            ];
        }
    }
}
/** Is this edit already in its installed state? (Used by doctor.) */
export function wired(e) {
    const cur = read(e.path);
    try {
        return cur !== null && !e.blocked?.(cur) && (e.isWired?.(cur) || e.install(cur) === cur);
    }
    catch {
        return false;
    }
}
// ---- skill -----------------------------------------------------------------------------------
export const skillDest = (home) => join(home, ".agents/skills/agentmbx");
// T448: link the bundled skill into every installed CLI that reads a skills directory, when that
// directory already exists. The parent is never created. A symlink whose readlink is already
// skillDest is left unchanged, so a hand-made absolute link (Hermes) is reported "unchanged".
// A relative link does not match that string and is skipped, same as any other occupant.
//
// Hermes: ~/.hermes/skills/ — https://hermes-agent.nousresearch.com/docs/guides/work-with-skills
// OpenCode: ~/.config/opencode/skills/<name>/SKILL.md — https://opencode.ai/docs/skills/
// Kimi Code CLI (this repo's `kimi`): $KIMI_CODE_HOME/skills or ~/.kimi-code/skills, and it also
//   reads ~/.agents/skills/ — https://www.kimi.com/code/docs/en/kimi-code-cli/customization/skills.html
//   ~/.kimi/skills is Moonshot kimi-cli's brand directory and is mutually exclusive with
//   ~/.claude/skills and ~/.codex/skills
//   (https://github.com/moonshotai/kimi-cli/blob/main/docs/en/customization/skills.md). Not linked.
// Grok: ~/.grok/skills/ (user-guide 08-skills.md). Grok also scans ~/.agents/skills and
//   ~/.claude/skills, so a missing ~/.grok/skills is not created.
// KIMI_CODE_HOME and GROK_HOME match edits(): honored only when `home` is the real homedir.
const skillLinks = (home) => {
    const fromEnv = (envName, fallback) => join((home === homedir() && process.env[envName]) || join(home, fallback), "skills");
    const candidates = [
        { cli: "claude", dir: join(home, ".claude/skills") },
        { cli: "codex", dir: join(codexDir(home), "skills") },
        { cli: "hermes", dir: join(home, ".hermes/skills") },
        { cli: "opencode", dir: join(home, ".config/opencode/skills") },
        { cli: "kimi", dir: fromEnv("KIMI_CODE_HOME", ".kimi-code") },
        { cli: "grok", dir: fromEnv("GROK_HOME", ".grok") },
        { cli: "agy", dir: join(home, ".gemini/config/skills") },
    ];
    return candidates.filter((c) => existsSync(c.dir)).map((c) => ({ cli: c.cli, path: join(c.dir, "agentmbx") }));
};
function filesIn(dir, rel = "") {
    return readdirSync(join(dir, rel), { withFileTypes: true }).flatMap((e) => e.isDirectory() ? filesIn(dir, join(rel, e.name)) : [join(rel, e.name)]);
}
// Self-healing skill (S1, owner decision 2026-10-02): the skill always matches the running AgentMBX without anyone
// managing it. A copy AgentMBX wrote carries a marker with the hash of what it wrote; an unchanged copy is refreshed on
// every session start and daemon start, a copy someone edited is left alone, and a copy installed with `npx skills`
// (an agentmbx entry in ~/.agents/.skill-lock.json) is that tool's to update. The skills CLI already lists our copy as a
// local skill; no lock entry is written, so `npx skills update` never replaces it with a different version from GitHub.
const SKILL_MARKER = ".agentmbx-skill.json";
const skillHash = (files) => createHash("sha256").update(JSON.stringify(Object.keys(files).sort().map((f) => [f, files[f]]))).digest("hex");
const installedFiles = (dest, names) => Object.fromEntries(names.map((f) => [f, read(join(dest, f)) ?? ""]));
const skillsCliOwns = (home) => { try {
    return !!JSON.parse(read(join(home, ".agents/.skill-lock.json")) ?? "{}")?.skills?.agentmbx;
}
catch {
    return false;
} };
export function skillState(home) {
    const dest = skillDest(home), src = skillFiles(), names = Object.keys(src);
    if (!existsSync(join(dest, "SKILL.md")))
        return { state: "missing", detail: "not installed" };
    const current = names.every((f) => read(join(dest, f)) === src[f]);
    if (skillsCliOwns(home))
        return { state: "skills-cli", detail: current ? "installed with npx skills, current" : "installed with npx skills and older than this AgentMBX: npx skills update agentmbx" };
    if (current)
        return { state: "current", detail: `installed, current (${version()})` };
    let marker = null;
    try {
        marker = JSON.parse(read(join(dest, SKILL_MARKER)) ?? "null");
    }
    catch { /* unreadable marker: treat as edited */
        marker = { hash: "" };
    }
    // the hash covers exactly the files that copy was written with, so a newer bundle with more files still matches
    const written = Array.isArray(marker?.files) && marker.files.every((f) => typeof f === "string") ? marker.files : ["SKILL.md"];
    if (marker && marker.hash !== skillHash(installedFiles(dest, written)))
        return { state: "modified", detail: "installed, edited locally; left as is (agentmbx setup --only skill replaces it)" };
    // our unchanged copy, or one an older AgentMBX wrote before markers existed (its frontmatter names it)
    if (marker || /^name:\s*agentmbx\s*$/m.test(read(join(dest, "SKILL.md")) ?? ""))
        return { state: "outdated", detail: "installed, older than this AgentMBX (refreshed automatically at the next session or daemon start)" };
    return { state: "modified", detail: "installed, not written by AgentMBX; left as is (agentmbx setup --only skill replaces it)" };
}
/** Write the bundled skill and its marker. A pre-marker copy keeps a .bak of what it replaced. */
/** Write one file so a concurrent reader sees the old or the new content, never a partial one: a unique temp file in the
 *  same directory, then an atomic rename over the target. */
function writeAtomic(path, content) {
    mkdirSync(dirname(path), { recursive: true });
    const tmp = `${path}.${process.pid}.${Date.now().toString(36)}.tmp`;
    try {
        writeFileSync(tmp, content);
        renameSync(tmp, path);
    }
    finally {
        if (existsSync(tmp))
            rmSync(tmp, { force: true });
    }
}
function writeSkill(home) {
    const dest = skillDest(home), src = skillFiles();
    if (!existsSync(join(dest, SKILL_MARKER)) && existsSync(join(dest, "SKILL.md")))
        writeAtomic(join(dest, "SKILL.md.bak"), read(join(dest, "SKILL.md")) ?? "");
    // two sessions starting together may both refresh: each file is replaced atomically, and the marker is written last
    for (const [f, c] of Object.entries(src))
        writeAtomic(join(dest, f), c);
    writeAtomic(join(dest, SKILL_MARKER), JSON.stringify({ version: version(), files: Object.keys(src).sort(), hash: skillHash(src), written_at: new Date().toISOString() }, null, 2) + "\n");
}
/** Refresh our own outdated copy; never install a removed skill, touch an edited one, or one `npx skills` manages. */
export function selfHealSkill(home, env = process.env) {
    // test and dev runs use throwaway mailbox homes but the real home folder: never rewrite the developer's own skill
    if (env.AGENTMBX_DEV === "1" && env.AGENTMBX_SKILL_SELFHEAL !== "1")
        return "current";
    try {
        const s = skillState(home).state;
        if (s !== "outdated")
            return s;
        writeSkill(home);
        return "current";
    }
    catch {
        return "outdated";
    } // read-only home or a race with another session: the next start tries again
}
export function skillStatus(home) {
    const dest = skillDest(home);
    const st = skillState(home);
    return { installed: st.state === "current" || st.state === "skills-cli", ...st,
        links: skillLinks(home).map((l) => { let ok = false; try {
            ok = readlinkSync(l.path) === dest;
        }
        catch { /* missing */ } return { cli: l.cli, path: l.path, ok }; }) };
}
function skill(ctx, mode, dryRun) {
    const rows = [];
    const dest = skillDest(ctx.home);
    if (mode === "install") {
        const src = skillFiles();
        const diff = Object.keys(src).filter((f) => read(join(dest, f)) !== src[f]);
        if (!dryRun && (diff.length || !existsSync(join(dest, SKILL_MARKER))))
            writeSkill(ctx.home); // also stamps the marker
        rows.push({ cli: "skill", item: "agentmbx skill", path: dest, action: !diff.length ? "unchanged" : existsSync(join(dest, "SKILL.md")) || dryRun && existsSync(dest) ? "updated" : "added" });
    }
    for (const link of skillLinks(ctx.home)) {
        let st = null;
        try {
            st = lstatSync(link.path);
        }
        catch { /* missing */ }
        const ours = !!st?.isSymbolicLink() && readlinkSync(link.path) === dest;
        if (mode === "install") {
            if (ours)
                rows.push({ cli: "skill", item: "symlink", path: link.path, action: "unchanged" });
            else if (st)
                rows.push({ cli: "skill", item: "symlink", path: link.path, action: "skipped", note: "something else already exists there" });
            else {
                if (!dryRun)
                    symlinkSync(dest, link.path);
                rows.push({ cli: "skill", item: "symlink", path: link.path, action: "added" });
            }
        }
        else if (ours) {
            if (!dryRun)
                unlinkSync(link.path);
            rows.push({ cli: "skill", item: "symlink", path: link.path, action: "removed" });
        }
    }
    if (mode === "uninstall") {
        const ours = /^name:\s*agentmbx\s*$/m.test(read(join(dest, "SKILL.md")) ?? "");
        if (ours && !dryRun)
            rmSync(dest, { recursive: true, force: true });
        rows.push({ cli: "skill", item: "agentmbx skill", path: dest, action: ours ? "removed" : "unchanged" });
    }
    return rows;
}
export const timestamp = (d = new Date()) => d.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);
export function runSetup(ctx, o) {
    const rows = [];
    const stamp = o.stamp ?? timestamp();
    // Review major 5: the skill ships the statusline/post-tool adapters the CLI edits reference —
    // install it FIRST so a single `agentmbx setup` reaches the final wiring state (no second run
    // to upgrade a node-adapter command to the bundled sh adapter).
    const skillRows = o.only && !o.only.includes("skill") ? null : skill(ctx, o.mode, !!o.dryRun);
    for (const d of detect(ctx)) {
        if (o.only && !o.only.includes(d.cli))
            continue;
        if (!d.found) {
            rows.push({ cli: d.cli, item: "-", path: "-", action: "skipped", note: d.why });
            continue;
        }
        const refused = new Set(); // T460: a cli whose hooks edit was refused: its consent edit has nothing to approve
        for (const e of edits(ctx, d.cli)) {
            const row = { cli: e.cli, item: e.item, path: e.path, action: "unchanged" };
            try {
                const cur = read(e.path);
                // T460: a layout we cannot edit without risking the user's content is reported, never rewritten (and never half-wired).
                const why = cur !== null ? e.blocked?.(cur) ?? null : null;
                if (why && (o.mode === "install" || (cur !== null && cur.includes(`--cli ${e.cli}`)))) {
                    refused.add(`${e.cli}:${e.kind}`);
                    const what = e.kind === "consent" ? "approve the agentmbx hooks yourself (hermes hooks list, or hooks_auto_accept: true)"
                        : o.mode === "install" ? `add the agentmbx hooks by hand: ${(e.cli === "grok" ? GROK_HOOK_EVENTS : HERMES_HOOK_EVENTS).map(([ev, sub]) => `${ev} -> ${hookCommand(ctx.cmd, sub, e.cli)}`).join("; ")}`
                            : "remove the agentmbx hooks by hand";
                    rows.push({ ...row, action: "manual", note: `${why}; left untouched. ${what}` });
                    continue;
                }
                if (o.mode === "install" && e.kind === "consent" && refused.has(`${e.cli}:hooks`)) {
                    rows.push(row);
                    continue;
                }
                const next = o.mode === "install" ? e.install(cur) : e.uninstall(cur);
                if (next === cur) {
                    rows.push(row);
                    continue;
                }
                row.action = o.mode === "uninstall" ? "removed" : cur !== null && e.uninstall(cur) !== cur ? "updated" : "added";
                if (!o.dryRun) {
                    if (cur !== null) {
                        row.backup = `${e.path}.bak-agentmbx-${stamp}`;
                        if (!existsSync(row.backup))
                            writeFileSync(row.backup, cur, { mode: 0o600 });
                        pruneSidebarFileBackups(ctx.home, e.path);
                    }
                    if (!e.viaCli?.(ctx, o.mode, cur)) {
                        if (next === null)
                            rmSync(e.path, { force: true });
                        else {
                            mkdirSync(dirname(e.path), { recursive: true });
                            writeFileSync(e.path, next, e.mode !== undefined ? { mode: e.mode } : undefined);
                        }
                    }
                    else
                        row.note = `via ${e.cli} CLI`;
                }
            }
            catch (err) {
                row.action = "error";
                row.note = err.message;
            }
            rows.push(row);
        }
        if (d.cli === "codex" && o.mode === "install" && rows.some((r) => r.cli === "codex" && r.item.startsWith("hooks") && r.action !== "unchanged")) {
            rows.push({ cli: "codex", item: "note", path: "-", action: "manual", note: "Review and trust hooks in Codex or use agentmbx codex-hooks inspect followed by explicit enrollment" });
            // T1046: Codex has no custom status line to install, so setup offers the nearest substitute instead.
            rows.push({ cli: "codex", item: "display", path: "-", action: "manual", note: "Codex has no custom status line (openai/codex#17827): the SessionStart hook names the mailbox in the session, and a pane or tmux status can read it from $MBX_HOME/hud/codex-<thread id>.name; inside Orca the pane title shows the name and unread count (docs/persona-display.md)" });
        }
        // T460: Hermes registers shell hooks when it builds a session's agent, so a session that is already running keeps what it had.
        if (d.cli === "hermes" && o.mode === "install" && rows.some((r) => r.cli === "hermes" && r.item.startsWith("hooks") && (r.action === "added" || r.action === "updated")))
            rows.push({ cli: "hermes", item: "note", path: "-", action: "manual", note: "Hermes reads hooks when a session starts: they apply to sessions started after this" });
        // T347: a user's own status line is never overwritten — report it and print the snippet instead.
        if (o.mode === "install" && (d.cli === "claude" || d.cli === "kimi" || d.cli === "grok" || d.cli === "agy") && statuslineState(ctx.home, d.cli, ctx.cmd) === "foreign")
            rows.push({ cli: d.cli, item: "statusLine", path: "-", action: "manual",
                note: `an existing status line was left alone; add the MBX segment yourself: ${d.cli === "claude"
                    ? `"statusLine": { "type": "command", "command": ${JSON.stringify(statuslineCommand(ctx.home, "claude", ctx.cmd))} }`
                    : d.cli === "agy"
                        ? `"statusLine": { "type": "command", "command": ${JSON.stringify(statuslineCommand(ctx.home, "agy", ctx.cmd))}, "stack_with_default": true }`
                        : d.cli === "grok"
                            ? `[ui.status_line]\ntype = "command"\ncommand = ${JSON.stringify(statuslineCommand(ctx.home, "grok", ctx.cmd))}`
                            : `[status_line]\ncommand = ${JSON.stringify(statuslineCommand(ctx.home, "kimi", ctx.cmd))}`}` });
    }
    if (skillRows)
        rows.push(...skillRows);
    // T416: the Claude mod is a marketplace plugin. The CLI runner is injected; foreign plugin bytes are restored from the pre-image.
    const claudeFound = detect(ctx).some((d) => d.cli === "claude" && d.found);
    if ((o.only === undefined || o.only.includes("claude")) && (ctx.runCli !== undefined || (ctx.useClis && claudeFound))) {
        const step = claudePluginStep(ctx.home, o.mode, o.dryRun === true, ctx.runCli ?? execCli);
        rows.push({ cli: "claude", item: "plugin agentmbx@agentmbx", path: step.path, action: step.action, note: step.note });
    }
    // A running OpenCode service only reads its config at start.
    const oc = rows.find((r) => r.cli === "opencode" && (r.action === "added" || r.action === "updated" || r.action === "removed"));
    if (oc && !o.dryRun && ctx.useClis && ctx.which("opencode")) {
        try {
            const status = execFileSync("opencode", ["service", "status"], { encoding: "utf8", timeout: 10_000 });
            if (/https?:\/\//.test(status)) {
                execFileSync("opencode", ["service", "restart"], { stdio: "ignore", timeout: 30_000 });
                oc.note = "opencode service restarted";
            }
        }
        catch { /* not running */ }
    }
    // T671: the OpenCode sidebar package is rebuilt on every release, so its pre-edit images are pruned per file here,
    // including any that an older install left behind.
    if (!o.dryRun && o.mode === "install" && (o.only === undefined || o.only.includes("opencode")))
        pruneSidebarBackups(ctx.home);
    return rows;
}
export function formatRows(rows, home = homedir()) {
    const tilde = (p) => p.startsWith(home) ? `~${p.slice(home.length)}` : p;
    const cells = rows.map((r) => [r.cli, r.action, r.item, tilde(r.path), [r.note, r.backup ? `backup ${tilde(r.backup)}` : ""].filter(Boolean).join("; ")]);
    const head = ["CLI", "RESULT", "WHAT", "FILE", "NOTES"];
    const w = head.map((h, i) => Math.max(h.length, ...cells.map((c) => c[i].length)));
    return [head, ...cells].map((c) => c.map((x, i) => i === c.length - 1 ? x : x.padEnd(w[i])).join("  ").trimEnd()).join("\n");
}
export const MANUAL_HINTS = {
    claude: "claude mcp add --scope user mbx -- agentmbx mcp",
    codex: "add [mcp_servers.mbx] command = \"agentmbx\", args = [\"mcp\"] to $CODEX_HOME/config.toml (default ~/.codex/config.toml)",
    opencode: "add \"mbx\": {\"type\":\"local\",\"command\":[\"agentmbx\",\"mcp\"]} under mcp.servers in ~/.config/opencode/opencode.jsonc",
    kimi: "add {\"mcpServers\":{\"mbx\":{\"command\":\"agentmbx\",\"args\":[\"mcp\"]}}} to ~/.kimi-code/mcp.json",
    grok: "grok mcp add mbx --scope user -- agentmbx mcp",
    hermes: "add mcp_servers: { mbx: { command: agentmbx, args: [mcp] } } to ~/.hermes/config.yaml",
    agy: "add {\"mcpServers\":{\"mbx\":{\"command\":\"agentmbx\",\"args\":[\"mcp\"]}}} to ~/.gemini/config/mcp_config.json",
};
/**
 * The owner step of `agentmbx setup`. An agent may run it: with the macOS Keychain helper, creating the key only needs the
 * human to approve a Touch ID / password prompt. Without the helper (Linux, SSH, no AgentMBX.app) the passphrase must be
 * typed on a terminal, so it prints the exact command for the human instead. Never fails setup.
 */
export async function ownerStep(o) {
    const log = o.log ?? ((l) => console.log(l));
    const info = ownerInfo(o.mbxHome), helper = o.helper === undefined ? authHelperPath() : o.helper;
    if (info) {
        log(`owner: key ${fingerprint(info.public_key)} (${info.backend === "keychain" ? "macOS Keychain, Touch ID" : "passphrase file"})`);
        // T1134: an update that changed the helper loses macOS's "Always Allow"; say so now, not at the next signature.
        if (info.backend === "keychain" && helper && await ownerKeyTrust("check", helper) === false)
            log(`owner: macOS would ask before AgentMBX signs as you, so signing is stopped. At the Mac, run once: ${shJoin(o.cmd)} owner trust`);
        return "present";
    }
    const cmd = `${shJoin(o.cmd)} owner init`;
    if (!helper) {
        log(`owner: no owner key yet. It is how you (not an agent) approve grants and policies. Run this yourself in a terminal;\n  it asks for a new passphrase (an agent can't type it for you):\n    ${cmd}`);
        return "manual";
    }
    if (o.dryRun) {
        log("owner: would create your owner key in the macOS Keychain (a Touch ID / password prompt appears)");
        return "dry-run";
    }
    // never wait on a prompt that can't appear (SSH, no GUI login): print the commands instead
    const can = await (o.canPrompt ?? canPrompt)(helper);
    if (!can.ok) {
        log(`owner: no owner key yet, and ${can.reason.replace(/[.;].*$/s, "")}.\n  At the Mac, run: ${cmd}    (Touch ID)\n  Or here, with a passphrase: ${cmd} --backend file`);
        return "manual";
    }
    log(`owner: creating your owner key in the macOS Keychain.\n  A Touch ID / password prompt will appear: approve it. (Not at the Mac? Cancel it and run later: ${cmd})`);
    try {
        const r = await (o.create ?? ((h, hp) => createKeychainOwner(h, hp, 120_000)))(o.mbxHome, helper);
        log(`owner: key ${fingerprint(r.publicKey)} ${r.adopted ? "(already in the Keychain; now used here)" : "created"} (macOS Keychain, Touch ID)`);
        return "created";
    }
    catch (e) {
        log(`owner: not created (${e.message}).\n  Run later: ${cmd}`);
        return "failed";
    }
}
