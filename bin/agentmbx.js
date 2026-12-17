#!/usr/bin/env node
// AgentMBX launcher. Installed packages run the compiled dist/; a git checkout runs src/*.ts directly
// (Node >= 24 strips types), so development needs no build step.
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { sep } from "node:path";
process.removeAllListeners("warning");
process.on("warning", (w) => { if (w.name !== "ExperimentalWarning") console.warn(w); });
const dist = fileURLToPath(new URL("../dist/cli.js", import.meta.url));
const src = fileURLToPath(new URL("../src/cli.ts", import.meta.url));
// A dev checkout runs src/*.ts directly (Node >= 24 strips types), so development needs no build step —
// but only when the checkout actually ships src/ and is not an installed package: the npm tarball ships
// src/ too, and Node refuses to strip types under node_modules (ERR_UNSUPPORTED_NODE_MODULES_TYPE_STRIPPING).
const installed = fileURLToPath(import.meta.url).split(sep).includes("node_modules");
const devSrc = !!process.env.AGENTMBX_DEV && !installed && existsSync(src);
const useDist = existsSync(dist) && !devSrc;
const command = process.argv[2];
if (command === "daemon" && !["install", "uninstall"].includes(process.argv[3]) && !process.argv.includes("--help") && !process.argv.includes("-h")) {
  try {
    const { timestampDaemonOutput } = await import(useDist ? "../dist/logs.js" : "../src/logs.ts");
    timestampDaemonOutput();
  } catch { /* Advisory logging cannot block the entrypoint. */ }
}
// `agentmbx remote …` talks to a hub over HTTPS and needs no daemon or store: it loads only its own module (never
// node:sqlite, never the CLI below), so it also runs on Node 20 and 22. Below Node 24 it always runs the compiled dist/.
if (command === "remote") {
  const { remoteMain } = await import(useDist || Number(process.versions.node.split(".")[0]) < 24 ? "../dist/remote.js" : "../src/remote.ts");
  process.exitCode = await remoteMain(process.argv.slice(3));
} else await cli();

async function cli() {
  // Hooks run on the provider's critical path: supervise them (hard deadline, short store wait, fail open) before loading the CLI.
  if (command === "hook") {
    try {
      const { hookEntry } = await import(useDist ? "../dist/hook-entry.js" : "../src/hook-entry.ts");
      if (await hookEntry(process.argv.slice(2)) === "done") process.exit(process.exitCode ?? 0);
    } catch { /* the supervisor itself failed: run the hook directly, as before */ }
  }
  try {
    const { main } = await import(useDist ? "../dist/cli.js" : "../src/cli.ts");
    await main();
  } catch (error) {
    if (command === "mcp") {
      try {
        const { recordMcpStartupError } = await import(useDist ? "../dist/logs.js" : "../src/logs.ts");
        const { homedir } = await import("node:os");
        const { join } = await import("node:path");
        recordMcpStartupError(process.env.MBX_HOME || join(homedir(), ".local/share/agentmbx"), process.env.MBX_CLI || "unknown", error);
      } catch { /* Preserve the original entry failure. */ }
    }
    console.error(error);
    process.exitCode = 1;
  }
}
