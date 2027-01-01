// `agentmbx doctor`: one checklist that says what works, what doesn't, and the one command that fixes it.
import { rotationLog } from "./key-rotation.js";
import { copiedIdentity, FRESH_IDENTITY_FIX, KEEP_SHARED_KEY } from "./host-copy.js";
import { LSOF, procStartEpochMs, recordedStartEpochMs, recordedStartMatches } from "./proc.js";
import { accessSync, closeSync, constants, existsSync, fstatSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { projectLabel, projectMailboxBySlot } from "./project-mailbox.js";
import { escalatedCount, phantomMailboxes, returnDays } from "./stranded.js";
import { projectLeadSignal } from "./lead-escalation.js";
import { delimiter, dirname, join } from "node:path";
import { homedir } from "node:os";
import { parse as parseToml } from "./vendor/smol-toml.js";
import { fingerprint } from "./crypto.js";
import { signHop } from "./http.js";
import { v1Retry } from "./relay-client.js";
import { RELAY_AFTER_ATTEMPTS, relayState, ROLLBACK_REASON } from "./relay-v2.js";
import { resolveRelayGrant } from "./relay-grant.js";
import { kimiHostedServer, kimiInstances } from "./kimi-web.js";
import { expiringDevices, storedPolicies, policySummary } from "./policy.js";
import { opencodeService } from "./wake.js";
import { opencodeHostClassifier } from "./opencode-provider.js";
import { kimiDesktop, readDesktopPlugin } from "./kimi-desktop.js";
import { entryPath, installKind, version } from "./version.js";
import { activeLauncher, launcherPath, readLauncherTarget } from "./launcher.js";
import { GROK_NO_PUSH, MbxNode, RETRY_HOURS, staleMcpKvCensus } from "./node.js";
import { ARCHIVED_DELIVERY_SQL, isStoreBusy, withStoreBusyTimeout } from "./store.js";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { ENVELOPE_VERSION } from "./envelope.js";
import { loadavg } from "node:os";
import { isIP } from "node:net";
import { authHelperPath, keychainOwnerStatus, ownerInfo } from "./owner.js";
import { appVersionWarning, listensLocally, listenText } from "./service.js";
import { claudePluginChecks, installedClaudePluginVersion } from "./claude-plugin.js";
import { codexDir, currentHookNode, detect, edits, grokMcpConfiguredCommand, hermesAllowlistPath, hermesConfigPath, hermesConsent, mcpConfiguredCmd, mcpConfiguredTimeout, NODE_ENGINES_FLOOR, opencodeWiredNode, skillDest, skillStatus, statuslineConfiguredCommand, statuslineCurrent, statuslineState, wired } from "./setup.js";
import { MCP_TIMEOUT_CLIS } from "./harness/registry.js";
import { mailboxLiveness } from "./receipts.js";
import { CODEX_VERSIONS } from "./codex-hook-trust.js";
import { liveWatcher } from "./wake.js";
import { findIdentityControl, listIdentityControls } from "./identity-control.js";
import { pruneCandidates } from "./identity-cleanup.js";
import { COMPACT_DEFAULTS, storeSpace } from "./housekeeping.js";
import { projectOf, staleProjectBindings } from "./registry.js";
import { resolveProject } from "./project-key.js";
import { deadHolderLeases, inspectLeaseProcess } from "./identity-leases.js";
import { providerLabel, sameLiveProvider } from "./identity-takeover.js";
import { conversationLoopLabel, detectConversationLoops } from "./loop-detector.js";
import { opencodeDuplicateLoopChecks } from "./opencode-duplicate-loop.js";
import { connectorKey } from "./diagnostics.js";
import { mbxProcessInventory, mcpOrphanCheck, mcpRelayCheck } from "./mcp-lifecycle.js";
import { HUD_ALIVE_MAX_MS, hudAlivePath, hudSessionV2Path } from "./hud.js";
import { recentMcpStartupErrors } from "./logs.js";
import { connectorSkewChecks } from "./connector-skew.js";
import { peerDirectory } from "./peer-directory.js";
import { nexusPresenceCheck } from "./nexus-presence.js";
/** How long doctor waits for the store before it reports "store busy" instead (the normal wait is 5 s per statement). */
export const DOCTOR_STORE_WAIT_MS = 1500;
const BUSY_TEXT = /database is locked|database table is locked|SQLITE_BUSY|SQLITE_LOCKED/i;
export const looksBusy = (error) => isStoreBusy(error) || BUSY_TEXT.test(String(error?.message ?? error));
/**
 * What doctor can still say when the store is locked: that it is busy, who might hold it, and how loaded the machine is.
 * Reads nothing from the database (it is what is locked); every probe is bounded and best effort.
 */
export function storeBusyChecks(home, error) {
    const out = [{ id: "store-busy", level: "fail", label: `store busy: ${join(home, "mbx.db")} is locked by another process${error ? ` (${error.message})` : ""}; the checks that need the store were skipped`,
            fix: "retry in a few seconds. If it persists: look for a stuck holder below, then restart the sessions that use it" }];
    const size = (f) => { try {
        return statSync(f).size;
    }
    catch {
        return null;
    } };
    const mb = (n) => n === null ? "none" : `${(n / 1048576).toFixed(1)} MiB`;
    out.push({ id: "store-files", level: "info", label: `store files: mbx.db ${mb(size(join(home, "mbx.db")))}, mbx.db-wal ${mb(size(join(home, "mbx.db-wal")))} (a large WAL means a long reader or writer is blocking checkpoints)` });
    try {
        out.push({ id: "load-average", level: "info", label: `load average ${loadavg().map(n => n.toFixed(1)).join(" ")}` });
    }
    catch { /* unavailable */ }
    try {
        const ps = spawnSync("ps", ["-A", "-o", "pid=,etime=,args="], { encoding: "utf8", timeout: 1500, env: { ...process.env, LC_ALL: "C" } });
        const counts = new Map(), oldest = new Map();
        for (const line of (ps.stdout ?? "").split("\n")) {
            const m = /^\s*(\d+)\s+(\S+)\s+.*\bagentmbx(?:\.js)?\s+(mcp|watch|hook|daemon|send|doctor)\b/.exec(line);
            if (!m || Number(m[1]) === process.pid)
                continue;
            counts.set(m[3], (counts.get(m[3]) ?? 0) + 1);
            if (!oldest.has(m[3]))
                oldest.set(m[3], `pid ${m[1]} up ${m[2]}`);
        }
        const total = [...counts.values()].reduce((a, b) => a + b, 0);
        out.push({ id: "store-busy-processes", level: total ? "info" : "warn", label: total ? `${total} other agentmbx process(es): ${[...counts].map(([k, v]) => `${v} ${k}`).join(", ")}` : "no other agentmbx process found by ps (the holder may be a non-agentmbx tool, e.g. sqlite3 or a backup)" });
        const hooks = counts.get("hook") ?? 0;
        if (hooks > 2)
            out.push({ id: "store-busy-hooks", level: "warn", label: `${hooks} hook processes are running right now (oldest ${oldest.get("hook")}): hooks pile up when the store is held` });
    }
    catch {
        out.push({ id: "store-busy-processes", level: "info", label: "process listing unavailable" });
    }
    try {
        const l = spawnSync(LSOF, ["-t", join(home, "mbx.db")], { encoding: "utf8", timeout: 2000 });
        const pids = (l.stdout ?? "").split("\n").filter(Boolean);
        if (!l.error && l.status !== null)
            out.push({ id: "store-busy-open-files", level: "info", label: `${pids.length} process(es) have mbx.db open${pids.length ? ` (pids ${pids.slice(0, 12).join(", ")}${pids.length > 12 ? ", …" : ""})` : ""}` });
    }
    catch { /* no lsof */ }
    try {
        const log = readFileSync(join(home, "hook-skips.log"), "utf8").trim().split("\n");
        out.push({ id: "hook-skips", level: "info", label: `${log.length} skipped hook(s) logged in ${join(home, "hook-skips.log")}; last: ${log.at(-1)}` });
    }
    catch { /* none */ }
    return out;
}
export async function kimiDesktopPluginChecks(desktop = kimiDesktop(), readPlugin = readDesktopPlugin) {
    if (!desktop)
        return [{ id: "kimi-desktop-plugin", level: "info", label: "kimi desktop: app not running; plugin status unverified" }];
    const fix = "run agentmbx setup --only kimi with Kimi.app open; confirm mbx_whoami in a new desktop conversation";
    try {
        const plugin = await readPlugin(desktop);
        if (!plugin)
            return [{ id: "kimi-desktop-plugin", level: "warn", label: "kimi desktop: AgentMBX plugin missing", fix }];
        if (!plugin.enabled || plugin.state !== "ok" || plugin.hasErrors || plugin.enabledMcpServerCount < 1 || plugin.hookCount < 3)
            return [{ id: "kimi-desktop-plugin", level: "warn", label: "kimi desktop: AgentMBX plugin disabled or incomplete", fix }];
        if (plugin.version !== version())
            return [{ id: "kimi-desktop-plugin", level: "warn", label: `kimi desktop: AgentMBX plugin ${plugin.version} differs from CLI ${version()}`, fix }];
        return [{ id: "kimi-desktop-plugin", level: "ok", label: `kimi desktop: AgentMBX plugin installed and current (${plugin.version}); conversation tools and hooks still need confirmation` }];
    }
    catch {
        return [{ id: "kimi-desktop-plugin", level: "warn", label: "kimi desktop: plugin inventory unavailable; installation unverified", fix }];
    }
}
/** --processes observes only the process inventory; it never initializes or repairs the host. */
export function processChecks(home) {
    const inventory = mbxProcessInventory(home);
    if (inventory.unavailable)
        return [{ id: "process-inventory", level: "warn", label: "MCP/watch process inventory unavailable; nothing changed" }];
    return [{ id: "process-inventory", level: "info", label: `${inventory.processes.length} agentmbx MCP/watch process(es); read-only` },
        ...inventory.processes.map(p => ({ id: "process", subject: String(p.pid), level: "info",
            label: `${p.kind} pid=${p.pid} ppid=${p.ppid} start=${p.start ?? "unknown"} client=${p.client}${p.clientPid ? ` (pid=${p.clientPid})` : ""} RSS=${p.rssBytes === null ? "unknown" : `${(p.rssBytes / 1024 ** 2).toFixed(1)} MiB`}` }))];
}
/** T933: an in-process MCP server is 60-150 MiB; one past this has grown (a leak, or an old build's whole-rollout reads). */
export const MCP_RSS_WARN_BYTES = 500 * 1024 ** 2;
const ageText = (ms) => {
    const m = Math.floor(ms / 60_000), d = Math.floor(m / 1440), h = Math.floor(m / 60) % 24;
    return d ? `${d}d${h}h` : h ? `${h}h${m % 60}m` : `${m}m`;
};
/** T933: warn per MCP process above MCP_RSS_WARN_BYTES with its pid, age and the build it reported (connector:<pid>, same birth only). */
export function oversizedMcpChecks(node, processes, now = Date.now()) {
    return processes.filter(p => p.kind === "mcp" && p.alive !== false && (p.rssBytes ?? 0) > MCP_RSS_WARN_BYTES).map((p) => {
        const born = p.start ? recordedStartEpochMs(p.start) : null;
        let build = "unknown";
        try {
            const r = JSON.parse(node?.store.get(connectorKey(p.pid)) ?? "null");
            if (r?.pid === p.pid && typeof r.version === "string" && typeof r.start === "string" && p.start && recordedStartMatches(r.start, p.start))
                build = r.version;
        }
        catch { /* an unreadable report leaves the build unknown */ }
        return { id: "mcp-oversized", subject: String(p.pid), level: "warn",
            label: `MCP server pid ${p.pid} uses ${(p.rssBytes / 1024 ** 2).toFixed(0)} MiB RSS (over ${MCP_RSS_WARN_BYTES / 1024 ** 2} MiB): age ${born === null ? "unknown" : ageText(now - born)}, build ${build}`,
            fix: "restart the session that runs it (or let it move onto the daemon relay at an idle point); doctor never signals it" };
    });
}
/** Observational only: doctor must never notify, mark deliveries or consume wake reservations. */
export function conversationLoopChecks(node, now = Date.now()) {
    try {
        const loops = detectConversationLoops(node, now);
        return loops.length ? loops.map(loop => ({ id: "conversation-loop", subject: loop.thread, level: "warn", label: conversationLoopLabel(loop), fix: "review the thread with agentmbx thread; delivery and wakes remain enabled" }))
            : [{ id: "conversation-loop", level: "ok", label: "no rapid automated conversation loops detected" }];
    }
    catch (error) {
        return [{ id: "conversation-loop", level: "warn", label: `conversation loop reporting: ${error.message}` }];
    }
}
export const CLAIM_CHURN_LIMIT = 5;
/** T481: one session id leased by an MCP under a different OpenCode serve than the published control endpoint. */
export function foreignSessionProvider(node) {
    const rows = node.store.db.prepare("SELECT * FROM identity_leases WHERE released_at IS NULL").all();
    const out = [];
    for (const row of rows) {
        let claimant;
        try {
            claimant = findIdentityControl(node.store, row.cli, row.session_id);
        }
        catch {
            continue;
        }
        const evidence = inspectLeaseProcess(row.holder_pid);
        if (!(evidence.alive === true && evidence.start === row.holder_start))
            continue;
        if (sameLiveProvider(row.holder_pid, claimant))
            continue;
        const last = new Date(row.heartbeat_at).toISOString();
        out.push({
            id: "foreign-session-provider", subject: row.session_id, level: "warn",
            label: `${row.cli} session ${row.session_id} is leased by pid ${row.holder_pid} under provider ${providerLabel(row.holder_pid)} (last activity ${last}), while this session's control endpoint is pid ${claimant.mcp_pid} under provider ${providerLabel(claimant.mcp_pid)}`,
            fix: `agentmbx identity takeover --force ${row.name} --cli ${row.cli} --session ${row.session_id}`,
            fixArgv: ["agentmbx", "identity", "takeover", "--force", row.name, "--cli", row.cli, "--session", row.session_id],
        });
    }
    return out;
}
/** Ten-minute claim/release storms indicate connector fights, not useful session work. */
export function identityClaimChurn(node, now = Date.now()) {
    const rows = node.store.db.prepare("SELECT detail FROM audit WHERE event='identity.claim' AND at>=? ORDER BY at")
        .all(new Date(now - 10 * 60_000).toISOString());
    const counts = new Map();
    for (const row of rows) {
        try {
            const name = JSON.parse(row.detail).name;
            if (typeof name === "string")
                counts.set(name, (counts.get(name) ?? 0) + 1);
        }
        catch { /* malformed historical audit is not a claim */ }
    }
    return [...counts].filter(([, count]) => count > CLAIM_CHURN_LIMIT).map(([name, count]) => ({ id: "identity-claim-churn", subject: name, level: "warn",
        label: `${name}: identity claim/release churn (${count} claims in 10 minutes; limit ${CLAIM_CHURN_LIMIT}); reconnecting or competing MCP connectors may be fighting the lease`,
        fix: "update AgentMBX and reconnect with the harness MCP controls; same-session connectors co-use the lease. Never kill MBX MCPs, hand-spawn agentmbx mcp, or force-takeover your own live session; use exact-session diagnostics and the mailbox CLI --as instead" }));
}
/** T507: rows whose recorded process is positively dead — force-killed MCP processes never run
 *  their cleanup. The daemon sweeps them within 60 s, so a count that stays nonzero means the
 *  daemon is down or the process table is unreadable. Read-only; shares the sweep's census, so
 *  the numbers agree with what the next sweep clears. */
export function staleRowCheck(node) {
    const leases = deadHolderLeases(node.store);
    const kv = staleMcpKvCensus(node.store);
    const total = leases.leases.length + kv.mcpProcesses.length + kv.identityControls.length;
    return {
        id: "stale-rows", level: total ? "warn" : "ok",
        label: `stale rows of dead processes: ${leases.leases.length} unreleased lease(s), ${kv.mcpProcesses.length} mcp-process, ${kv.identityControls.length} identity-control`,
        fix: total ? "the daemon sweeps these within 60s; a persistent count means the daemon is not running (agentmbx setup) or the process table is unreadable" : undefined,
    };
}
export const VERSION = (() => {
    try {
        return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
    }
    catch {
        return "unknown";
    }
})();
/** True when something answers HTTP on the daemon port (an unsigned request gets 401, which still proves it is up). */
export async function daemonAnswers(port, timeoutMs = 1500) {
    try {
        await fetch(`http://127.0.0.1:${port}/v1/agents`, { signal: AbortSignal.timeout(timeoutMs) });
        return true;
    }
    catch {
        return false;
    }
}
/** Diagnostic identity comparison, not authentication or proof of message receipt. No pairing side effects. */
export async function daemonReadiness(node, timeoutMs = 1500) {
    const address = `127.0.0.1:${node.config.port}`;
    const unknown = (reason) => ({ state: "unverified", id: "daemon", level: "warn", label: `daemon identity unverified on ${address}: ${reason}`,
        fix: "check the process listening on this port; an older AgentMBX daemon may need restarting after update" });
    let response;
    try {
        response = await fetch(`http://${address}/v1/status`, { redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
    }
    catch (error) {
        // Only a refused connection establishes an absent listener. Timeout/reset/abort is uncertain.
        const refused = error.cause?.code === "ECONNREFUSED";
        return { state: refused ? "unreachable" : "unverified", id: "daemon", level: "fail", label: `daemon not answering on ${address}`,
            fix: refused ? `agentmbx daemon install   (log: ${join(node.home, "daemon.log")})` : "check the process listening on this port before installing or restarting the daemon",
            ...(refused ? { fixArgv: ["agentmbx", "daemon", "install"] } : {}) };
    }
    if (response.status !== 200) {
        await response.body?.cancel();
        return unknown(`HTTP ${response.status} (unsupported status endpoint or another service)`);
    }
    try {
        const reader = response.body?.getReader();
        if (!reader)
            return unknown("empty response");
        let size = 0;
        const parts = [];
        try {
            for (;;) {
                const { done, value } = await reader.read();
                if (done)
                    break;
                size += value.byteLength;
                if (size > 8192)
                    return unknown("response exceeds 8192 bytes");
                parts.push(value);
            }
        }
        finally {
            await reader.cancel();
        }
        const r = JSON.parse(Buffer.concat(parts).toString("utf8"));
        if (r?.service !== "agentmbx" || r.v !== 1 || typeof r.host !== "string" || typeof r.host_pubkey !== "string"
            || typeof r.version !== "string" || r.version.length > 64 || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(r.version)
            || typeof r.started_at !== "string" || !Number.isFinite(Date.parse(r.started_at)) || new Date(r.started_at).toISOString() !== r.started_at)
            return unknown("malformed AgentMBX status");
        if (r.host !== node.host || r.host_pubkey !== node.key.publicKey)
            return unknown("reported host or key differs from this mailbox");
        if (r.version !== version())
            return { state: "unverified", id: "daemon", level: "warn", label: `daemon reports expected host ${r.host} on ${address}, but version ${r.version} differs from CLI ${version()}`,
                fix: "restart the daemon after updating; existing MCP sessions may also need restarting" };
        return { state: "matching", ...(typeof r.bind === "string" && isIP(r.bind) ? { bind: r.bind } : {}), id: "daemon", level: "ok", label: `daemon reports expected host ${r.host} on ${address} (version ${r.version}, started ${r.started_at}); receipt not tested` };
    }
    catch {
        return unknown("malformed, interrupted, or timed-out status response");
    }
}
/** Binding evidence is separate from configuration and never proves end-to-end delivery. */
export function sessionReadiness(node, cli) {
    const rows = node.store.db.prepare("SELECT pid,pid_start,updated_at,session_id,channel FROM sessions WHERE cli=?").all(cli);
    const live = rows.filter((s) => s.pid && node.sameSession(s.pid, s, { proof: true }));
    if (!rows.length)
        return { id: "session-readiness", subject: cli, level: "info", label: `${cli}: no mailbox session bindings; receipt not tested` };
    if (!live.length)
        return { id: "session-readiness", subject: cli, level: "warn", label: `${cli}: no verified live mailbox binding (${rows.length} stale or unverified); receipt not tested`,
            fix: "open a provider session and check its AgentMBX session-start hook" };
    const real = live.filter((s) => !s.session_id.startsWith("mcp-")).length;
    const channels = live.filter((s) => s.channel).length;
    const stale = rows.length - live.length;
    const onlyProvisional = !real && !channels;
    const hostedPids = cli === "kimi" ? new Set([...kimiInstances().map(instance => instance?.pid), kimiDesktop()?.pid]) : new Set();
    const hostedProvisional = live.filter(s => s.session_id.startsWith("mcp-") && hostedPids.has(s.pid)).length;
    if (hostedProvisional)
        return { id: "session-readiness", subject: cli, level: "warn",
            label: `${cli}: ${hostedProvisional} hosted conversation(s) not linked to their mbx server yet; ${real} real session ID(s); receipt not tested`,
            fix: "each hosted conversation links itself on its next prompt (the [mbx] note asks it to call mbx_whoami with a bind ticket)" };
    return { id: "session-readiness", subject: cli, level: onlyProvisional ? "warn" : "info",
        label: `${cli}: ${live.length} verified live mailbox binding(s), ${real} real session ID(s), ${channels} channel binding(s)`
            + (stale ? `, ${stale} stale or unverified` : "") + "; receipt not tested",
        ...(onlyProvisional ? { fix: "run the provider session-start hook to bind its real session ID" }
            : cli === "claude" && !channels ? { fix: "start Claude with 'agentmbx claude' (adds the mbx channel) so idle sessions wake on mail; others see mail on their next prompt" } : {}) };
}
// T624: setup writes the resolved bin path (…/agentmbx.js hook …), not the bare "agentmbx hook" form;
// both checks that read config.toml for mbx hooks must recognize either.
const KIMI_HOOKS_WIRED = /agentmbx(\.js)? hook/;
/** A `kimi web` server reads its hooks once at start: one started before AgentMBX was set up runs none (no bind, no Stop). */
export function kimiServerHooks(home, kimiHome = process.env.KIMI_CODE_HOME || join(home, ".kimi-code")) {
    let wiredAt;
    try {
        const cfg = join(kimiHome, "config.toml");
        if (!KIMI_HOOKS_WIRED.test(readFileSync(cfg, "utf8")))
            return [];
        wiredAt = statSync(cfg).mtimeMs;
    }
    catch {
        return [];
    }
    return kimiInstances(kimiHome).filter(i => typeof i.pid === "number" && typeof i.started_at === "number" && i.started_at < wiredAt && kimiHostedServer(i.pid, kimiHome) !== null)
        .map(i => ({ id: "kimi-server-hooks", subject: String(i.pid), level: "warn", label: `kimi web server pid ${i.pid} (port ${i.port}) started before its AgentMBX hooks were last written: its sessions get no mbx hooks`,
        fix: "restart that kimi web server (stop it, then run kimi web again)" }));
}
/** T611: a live bound Kimi session whose process is past the grace period with no hook evidence recorded
 *  (no per-process resume-entry key, no human-prompt at/after the process start) is silently hook-less:
 *  no unread notices, no resume notice, no Stop continuation. Plain-terminal or app-restart-resumed
 *  kimi-code processes may not dispatch configured hooks at all (Orca/desktop-pane sessions do), and
 *  Kimi fails hook errors open, so nothing surfaces. Read-only advisory; mail still reaches the agent
 *  through the MCP fallback and the watcher wake path. */
export function kimiHookEvidence(node, kimiHome = process.env.KIMI_CODE_HOME || join(homedir(), ".kimi-code"), now = Date.now()) {
    try {
        if (!KIMI_HOOKS_WIRED.test(readFileSync(join(kimiHome, "config.toml"), "utf8")))
            return [];
    }
    catch {
        return [];
    }
    const GRACE_MS = 10 * 60_000;
    const rows = node.store.db.prepare("SELECT pid, pid_start, updated_at, session_id, agent FROM sessions WHERE cli='kimi' AND session_id NOT GLOB 'mcp-*'").all();
    const seen = new Set(), out = [];
    for (const r of rows) {
        if (!r.pid || seen.has(r.pid) || !node.sameSession(r.pid, r, { proof: true }))
            continue;
        seen.add(r.pid);
        const start = procStartEpochMs(r.pid);
        if (start === null || now - start < GRACE_MS)
            continue; // young or unverifiable process: not yet diagnosable
        if (node.store.get(`resume-entry:kimi:${r.pid}`))
            continue; // a prompt hook ran under this very process
        const humanAt = Date.parse(node.store.get(`human-prompt:${r.agent}`) ?? "");
        if (Number.isFinite(humanAt) && humanAt >= start)
            continue;
        out.push({ id: "kimi-hook-evidence", subject: r.session_id, level: "warn",
            label: `kimi session ${r.session_id} (pid ${r.pid}, ${r.agent}): no hook evidence since this process started ${new Date(start).toISOString().slice(0, 16).replace("T", " ")}Z — its configured mbx hooks may not be dispatching (terminal or app-restart-resumed Kimi sessions can silently run none); mail still arrives via mbx_whoami/MCP and the watcher`,
            fix: "restart the session from a Kimi desktop/Orca pane, or report to Kimi that this launch path does not dispatch configured hooks" });
    }
    return out;
}
/** T817 (owner decision D055, superseding D045): a non-expiring yolo grant is allowed but stays visible. Report each
 *  one as a standing warn with its id and the kill switch; never revoke here. */
export function nonExpiringYoloPolicies(node) {
    return storedPolicies(node.store.db).valid
        .filter((p) => p.currentOwner && !p.revoked && p.rec.level === "yolo" && p.rec.exp === null)
        .map((p) => ({ id: "yolo-policy-no-expiry", subject: p.rec.id, level: "warn",
        label: `permanent YOLO grant ${p.rec.id} never expires: ${policySummary(p.rec)} — owner-signed (D055); those agents approve their own permission prompts until it is revoked`,
        fix: `agentmbx policy revoke ${p.rec.id} (or every policy: agentmbx policy revoke --all)` }));
}
/** T790: a device certificate that lapses within 30 days stops that machine counting as yours (wakes, policies). */
export function deviceExpiryChecks(node, now = Date.now()) {
    return expiringDevices(node.store.db, now).map((d) => ({ id: "device-expiry", subject: d.host, level: "warn",
        label: `device certificate for ${d.host} (device ${d.device_id}) expires ${d.exp.slice(0, 10)}; after that it no longer counts as one of your machines`,
        fix: `on the machine with your owner key: agentmbx owner add-device ${d.host}` }));
}
const STRANDED_MAX = 10;
/** Mailboxes with unhandled mail no live session will see (T211). Read-only; never claims, forwards or prunes.
 *  Phantom mailboxes (S2) get their own line and the `doctor --fix` hint. */
export function strandedMail(node) {
    const phantoms = new Map(phantomMailboxes(node).map((p) => [p.name, p]));
    // T927: archived copies are retired by their holder, so they strand nothing.
    const rows = node.store.db.prepare(`SELECT d.agent name, COUNT(*) unread FROM deliveries d WHERE d.state <> 'acked' AND NOT ${ARCHIVED_DELIVERY_SQL} GROUP BY d.agent HAVING unread > 0`)
        .all();
    const stranded = rows.filter((r) => r.name !== "owner").map((r) => ({ ...r, liveness: mailboxLiveness(node, r.name) }))
        .filter((r) => ["offline", "conflict", "unknown"].includes(r.liveness.state))
        .map((r) => ({ name: r.name, unread: r.unread, detail: r.liveness.detail, uncertain: r.liveness.state !== "offline" }))
        .sort((a, b) => b.unread - a.unread || a.name.localeCompare(b.name));
    const days = returnDays(node);
    const out = stranded.slice(0, STRANDED_MAX).map((s) => {
        const p = phantoms.get(s.name);
        if (s.uncertain)
            return { id: "mail-holder-unknown", subject: s.name, level: "warn",
                label: `${s.name}: holder unverified for ${s.unread} unacked message(s) — ${s.detail}` };
        const esc = escalatedCount(node, s.name);
        const escLabel = esc ? `; ${esc} urgent message(s) (alert/needs-reply) escalated to the owner with a desktop notice` : "";
        // T493: a project mailbox waits for its lead, not for a session to claim it.
        const project = projectMailboxBySlot(node.store, s.name);
        if (project)
            return { id: "stranded-mail", subject: s.name, level: "warn", label: `project mailbox ${projectLabel(project)}: ${s.unread} unread message(s) waiting — ${s.detail}${escLabel}`,
                fix: "the project's lead reconnects (it reads this as a labelled section of its inbox), or the owner designates one: agentmbx lead set <agent> --project <dir>" };
        return p
            ? { id: "stranded-mail", subject: s.name, level: "warn", label: `${s.name}: phantom mailbox — ${s.unread} message(s) addressed to ${s.name}@${p.hosts.join(", ")}, which received them there; nobody holds ${s.name} here${escLabel}`,
                fix: "agentmbx doctor --fix   (marks these copies handled; nothing is deleted)", fixArgv: ["agentmbx", "doctor", "--fix"] }
            : { id: "stranded-mail", subject: s.name, level: "warn",
                label: `${s.name}: ${s.unread} unread message(s) stranded — ${s.detail}${escLabel}`,
                fix: `the owning agent resumes it with mbx_identity {"action":"claim","name":"${s.name}"}, or the owner forwards the mail: agentmbx identity forward ${s.name} <to>`
                    + (days && !node.establishedLocalName(s.name) ? `; ${s.name} is not an agent here, so new mail to it goes back to its sender after ${days} days` : "") };
    });
    if (stranded.length > STRANDED_MAX) {
        const rest = stranded.slice(STRANDED_MAX);
        const uncertain = rest.filter(s => s.uncertain).length;
        out.push({ id: "stranded-mail-more", level: "warn",
            label: `… ${rest.length - uncertain} more mailbox(es) with stranded unread mail` + (uncertain ? `, ${uncertain} with unverified holders` : "") });
    }
    return out;
}
/** T596: the owner-visible project-lead signal, one check per project office homed here (subject = the project). warn: stale,
 *  expired or revoked lead, no lead with office mail waiting, or office mail unread past the notice rung under a live lead;
 *  info: no lead and nothing waiting. Read-only: it never appoints, moves or notifies. */
export function projectLeadChecks(node, now = new Date()) {
    const boxes = node.store.db.prepare("SELECT key, folder, slot, alias FROM project_mailboxes WHERE home_host=? ORDER BY key LIMIT 51").all(node.host);
    const out = [];
    for (const b of boxes.slice(0, 50)) {
        const project = b.folder ?? b.key;
        try {
            const sig = projectLeadSignal(node, project, now);
            out.push({ id: "project-lead", subject: project, level: sig.level, label: `project ${b.alias ?? b.slot}: ${sig.summary}${sig.episode ? `; escalation episode since ${sig.episode.since} (rungs: ${sig.episode.rungs.join(", ") || "none yet"})` : ""}`,
                ...(sig.level === "warn" ? { fix: sig.signal === "backlog" ? "the lead reads its project inbox (mbx_inbox), or reassigns the work"
                        : `the lead reconnects, or appoint one: agentmbx lead set <agent> --project ${project}; with a signed balanced or yolo mode a live project member is appointed automatically (agentmbx lead mode show)` } : {}) });
        }
        catch (e) {
            out.push({ id: "project-lead", subject: project, level: "warn", label: `project ${b.alias ?? b.slot}: lead state unreadable: ${e.message}` });
        }
    }
    if (boxes.length > 50)
        out.push({ id: "project-lead", subject: "*more*", level: "info", label: "project-lead checks bounded to 50 project offices" });
    return out;
}
/** Antigravity keeps a conversation's tool list when it restarts an MCP instance (T967), so a conversation opened before the
 *  restart may show no mbx tools. agy names no conversation's start: an mbx instance born after its agy process is the evidence
 *  (conversations open since before the instance started), and unreadable births say so. Read-only. */
export function agyMcpRestarts(node, graceMs = 30_000) {
    const out = [];
    for (const d of listIdentityControls(node.store)) {
        if (d.cli !== "agy" || !d.session_id.startsWith("mcp-") || d.session_id !== d.lease_session_id)
            continue; // one per instance
        const mcp = inspectLeaseProcess(d.mcp_pid), agy = inspectLeaseProcess(d.parent_pid);
        if (mcp.alive !== true || agy.alive !== true || mcp.start !== d.mcp_start || agy.start !== d.parent_start)
            continue; // not live now
        const born = recordedStartEpochMs(d.mcp_start), agyBorn = recordedStartEpochMs(d.parent_start);
        const subject = `agy pid ${d.parent_pid}`;
        if (born === null || agyBorn === null) {
            out.push({ id: "agy-mcp-restart", subject, level: "info", label: `${subject}: cannot tell whether its mbx MCP instance (pid ${d.mcp_pid}) restarted after its conversations started` });
            continue;
        }
        if (born - agyBorn <= graceMs)
            continue;
        out.push({ id: "agy-mcp-restart", subject, level: "warn",
            label: `${subject}: its mbx MCP instance (pid ${d.mcp_pid}) restarted ${new Date(born).toISOString()}, ${Math.round((born - agyBorn) / 60_000)} min after agy started; a conversation open since before then keeps its old tool list and may show no mbx tools`,
            fix: `reconnect: start a new agy conversation, or quit agy and resume it with agy --conversation <id>; until then, in that conversation's shell: agentmbx identity claim <name> --cli agy --session "$ANTIGRAVITY_CONVERSATION_ID"` });
    }
    return out;
}
/** Live sessions waiting for the remembered identity another session currently holds (T211). Read-only. */
export function pendingIdentities(node) {
    const out = [];
    for (const d of listIdentityControls(node.store)) {
        if (d.agent !== "")
            continue; // bound sessions hold their identity; only unbound ones can be waiting
        const remembered = node.store.get(`name:${d.cli}:${d.session_id}`);
        if (!remembered)
            continue;
        const lease = node.store.db.prepare("SELECT * FROM identity_leases WHERE name=?").get(remembered);
        if (!lease || lease.released_at !== null)
            continue; // free to claim: nothing waits
        if (lease.cli === d.cli && lease.session_id === d.session_id)
            continue;
        const holder = `${lease.cli} session ${lease.session_id.slice(0, 12)}`;
        const fresh = Date.now() - lease.heartbeat_at;
        out.push({ id: "pending-identity", subject: d.session_id, level: "warn",
            label: `${d.cli} session ${d.session_id.slice(0, 12)} is waiting for its remembered identity ${remembered}, held by ${holder} (heartbeat ${Math.max(0, Math.round(fresh / 1000))}s ago)`,
            fix: `the holder finishes and releases (mbx_identity action=release), or the owner replaces it: agentmbx identity takeover ${remembered} --force --cli <provider> --session <id>` });
    }
    return out;
}
/** T837: store size and how much of it is free pages; the daemon returns them once the store is INCREMENTAL. Read-only. */
export function storeSpaceCheck(node) {
    const s = storeSpace(node.store), pct = Math.round(s.free_fraction * 100);
    const label = `store ${Math.round(s.bytes / 1_048_576)} MB, ${pct}% free pages, auto_vacuum ${s.auto_vacuum}`;
    return s.auto_vacuum !== "incremental" && s.free_fraction > COMPACT_DEFAULTS.minFreeFraction
        ? { id: "store-space", level: "warn", label: `${label}: the daemon compacts it once on its next maintenance pass (one VACUUM, about a second)`, fix: "nothing to do: keep the daemon running (agentmbx daemon install)" }
        : { id: "store-space", level: "info", label };
}
/** One line on how much `agentmbx identity prune` would retire (T211). Read-only. */
export function pruneSummary(node) {
    const { retire } = pruneCandidates(node);
    const forwarded = retire.filter((r) => r.forward).length;
    return retire.length
        ? { id: "identity-prune", level: "warn", label: `${retire.length} generated mailbox(es) with no holder and no recent traffic would be retired${forwarded ? ` (${forwarded} with unread mail that goes to its project mailbox)` : ""}`, fix: "review the list: agentmbx identity prune   (a dry run), then apply it: agentmbx identity prune --apply" }
        : { id: "identity-prune", level: "info", label: "no generated mailboxes eligible for prune" };
}
/** How many project bindings are older than another project for the same identity (T515). Read-only. */
export function staleBindingSummary(node) {
    const stale = staleProjectBindings(node.store);
    return stale.length
        ? { id: "stale-project-bindings", level: "warn", label: `${stale.length} project binding(s) are older than another project for the same identity`, fix: "review the list: agentmbx identity bindings   (a dry run), then apply it: agentmbx identity bindings --apply" }
        : { id: "stale-project-bindings", level: "info", label: "no project bindings older than another project for the same identity" };
}
/**
 * Which key names this folder's project, and where it came from (T543). A CLEO id from `.cleo/project-id` is shared by every
 * checkout and host; without one the folder path is the key and nothing else matches it. A key that this host has seen on
 * folders with different git origins means a `.cleo` directory was copied, which would merge two unrelated projects.
 */
export function projectKeyChecks(node, cwd = process.cwd()) {
    const folder = projectOf(cwd);
    if (!folder)
        return [];
    const id = resolveProject(folder);
    const out = [];
    if (!id.cleoId) {
        out.push({ id: "project-key", level: "info",
            label: `project key is the folder path ${folder} (no .cleo/project-id): other checkouts of this project are not recognised${id.gitKey ? `; cross-host key ${id.gitKey} (git origin)` : "; no git origin either, so nothing matches it on another host"}`,
            fix: "cleo init, then commit .cleo/project-id" });
        return out;
    }
    const file = id.source === "cleo-project-id" ? ".cleo/project-id" : ".cleo/project.json";
    out.push({ id: "project-key", level: "ok", label: `project key ${id.cleoId} (source ${file} in ${id.cleoRoot}): the same on every checkout and host${id.gitKey ? `; the cloud keeps the git origin ${id.gitKey}` : ""}` });
    const folders = node.store.db.prepare("SELECT project FROM identity_projects WHERE project_key=? UNION SELECT project FROM project_leads WHERE project_key=?")
        .all(id.cleoId, id.cleoId).map((r) => r.project);
    const origins = new Map();
    for (const f of new Set([...folders, folder])) {
        const g = resolveProject(f).gitKey;
        if (g)
            origins.set(g, [...(origins.get(g) ?? []), f]);
    }
    if (origins.size > 1)
        out.push({ id: "project-key", level: "warn",
            label: `project key ${id.cleoId} is used by folders with different git origins (${[...origins.keys()].join(", ")}): a copied .cleo directory merges unrelated projects' members, leads and ledgers`,
            fix: "give the copy its own id: remove the copied .cleo/project-id there and run cleo init" });
    return out;
}
/** OpenCode's LocationActivity drops an idle service about every 60 minutes, and the plugin then releases and claims again.
 *  A claim within ~65 minutes of its release, with those pairs about 61 minutes apart, is that eviction. One restart is not.
 *  Only the last 24 hours of audit rows are read. */
const EVICT_FOLLOW_MS = 65 * 60 * 1000;
const EVICT_REPEAT_MIN_MS = 50 * 60 * 1000;
const EVICT_REPEAT_MAX_MS = 75 * 60 * 1000;
const EVICT_LOOKBACK_MS = 24 * 60 * 60 * 1000;
/** Info when an OpenCode holder's audit shows the hourly release/claim signature. Silent otherwise. Not an install failure. */
export function opencodeEvictionCheck(db) {
    const since = new Date(Date.now() - EVICT_LOOKBACK_MS).toISOString();
    const rows = db.prepare("SELECT at, event, detail FROM audit WHERE event IN ('identity.release', 'identity.claim') AND at > ? ORDER BY at").all(since);
    const byName = new Map();
    for (const row of rows) {
        if (!row || typeof row !== "object")
            continue;
        const rec = row;
        if (typeof rec.at !== "string" || (rec.event !== "identity.release" && rec.event !== "identity.claim"))
            continue;
        const t = Date.parse(rec.at);
        if (!Number.isFinite(t))
            continue;
        let detail;
        try {
            detail = typeof rec.detail === "string" ? JSON.parse(rec.detail) : null;
        }
        catch {
            continue;
        }
        if (!detail || typeof detail !== "object")
            continue;
        const parsed = detail;
        if (parsed.holder?.cli !== "opencode" || typeof parsed.name !== "string" || parsed.name === "")
            continue;
        const list = byName.get(parsed.name) ?? [];
        list.push({ t, kind: rec.event === "identity.release" ? "release" : "claim" });
        byName.set(parsed.name, list);
    }
    for (const events of byName.values()) {
        if (!hourlyOpencodeEviction(events))
            continue;
        return {
            id: "opencode-eviction", level: "info",
            label: "opencode: identity.release then identity.claim about every 61 minutes is OpenCode evicting its idle service (LocationActivity timeToLive). That is known upstream behaviour, not a broken install. During the gap, mailbox tools fail closed until the service is touched again; waking the agent still works.",
            fix: "Any OpenCode command restarts the service. The durable fix is upstream: a configurable LocationActivity timeToLive, or an exemption for the MCP server.",
        };
    }
    return null;
}
function hourlyOpencodeEviction(events) {
    const pairs = [];
    let pending = null;
    for (const event of events) {
        if (event.kind === "release") {
            pending = event.t;
            continue;
        }
        if (pending === null)
            continue;
        const follow = event.t - pending;
        if (follow > 0 && follow <= EVICT_FOLLOW_MS)
            pairs.push(pending);
        pending = null;
    }
    for (let i = 1; i < pairs.length; i++) {
        const between = pairs[i] - pairs[i - 1];
        if (between >= EVICT_REPEAT_MIN_MS && between <= EVICT_REPEAT_MAX_MS)
            return true;
    }
    return false;
}
/** T368: static verification of one CLI's status line integration. Optional and never fails doctor.
 *  "ours" must be a CURRENT form — an older recognized form is a warn with the upgrade fix, as is
 *  ours pointing at a deleted bundled script. "foreign" is info, unless the foreign command embeds
 *  the agentmbx render command (wrapped, re-quoted, extra flags): that is a partial AgentMBX write,
 *  not a user's own line. Claude composes, so its wired command must be the composing adapter; kimi
 *  and grok are replace-only — `command` replaces the footer and never renders alongside the user's
 *  other keys. opencode has no custom status line feature at all (built-in segments only), so the
 *  honest result is an explicit skip note, not a check against an invented config path. */
/** T391/T524/T519/T520: each OpenCode binding is service-hosted, standalone with a live plugin
 *  consumer, or unwakeable. The shared service is the push path only for sessions it hosts. A
 *  standalone serve is woken by the plugin already polling its wake queue for that session and pid.
 *  No poller, or an unknown host, is unwakeable: the shared service is not called. A warn never
 *  fails doctor (the T435 rule). Unbound hosts stay silent. */
const UNWAKEABLE_FIX = "agentmbx setup --only opencode installs the plugin; a standalone session is woken only while that plugin is polling inside its serve";
/** Pollers live in the daemon. A missing daemon means no consumer, not a crash. */
async function pluginConsumers(port) {
    const none = () => false;
    try {
        const res = await fetch(`http://127.0.0.1:${port}/v1/opencode-wake/waiters`, { signal: AbortSignal.timeout(300) });
        if (!res.ok)
            return none;
        const body = await res.json();
        const keys = new Set();
        for (const w of body.waiters ?? []) {
            if (typeof w.sessionID === "string" && typeof w.pid === "number")
                keys.add(`${w.sessionID}\0${w.pid}`);
        }
        return (sessionID, pid) => keys.has(`${sessionID}\0${pid}`);
    }
    catch {
        return none;
    }
}
export async function opencodeServiceCheck(node, service = opencodeService, host = opencodeHostClassifier(), waiting) {
    const bound = node.store.db.prepare("SELECT session_id, pid FROM sessions WHERE cli='opencode' AND session_id NOT LIKE 'mcp-%'").all();
    if (!bound.length)
        return null;
    const consumers = waiting ?? (bound.some((b) => host(b.pid) === "standalone") ? await pluginConsumers(node.config.port) : () => false);
    let hosted = 0, plugin = 0, unwakeable = 0;
    for (const b of bound) {
        const kind = host(b.pid);
        if (kind === "service") {
            hosted++;
            continue;
        }
        if (kind === "standalone" && b.pid !== null && consumers(b.session_id, b.pid)) {
            plugin++;
            continue;
        }
        unwakeable++;
    }
    const parts = [
        hosted ? `${hosted} service-hosted` : "",
        plugin ? `${plugin} standalone binding(s) with a live plugin consumer` : "",
        unwakeable ? `${unwakeable} unwakeable binding(s): standalone with no plugin consumer, or an unknown host` : "",
    ].filter(Boolean);
    const detail = parts.join("; ");
    if (!hosted && !unwakeable)
        return { id: "opencode-service", level: "ok", label: `opencode: ${detail}` };
    if (!hosted)
        return { id: "opencode-service", level: "warn", label: `opencode: ${detail}`, fix: UNWAKEABLE_FIX };
    const svc = await service().catch(() => null);
    const extra = [plugin ? `${plugin} standalone binding(s) with a live plugin consumer` : "", unwakeable ? `${unwakeable} unwakeable binding(s): standalone with no plugin consumer, or an unknown host` : ""].filter(Boolean).join("; ");
    if (svc && !unwakeable)
        return { id: "opencode-service", level: "ok", label: `opencode: service reachable (${svc.url}) — wake path for ${hosted} service-hosted mailbox binding(s)${extra ? `; ${extra}` : ""}` };
    if (svc)
        return { id: "opencode-service", level: "warn", label: `opencode: service reachable (${svc.url}) — wake path for ${hosted} service-hosted mailbox binding(s); ${extra}`, fix: UNWAKEABLE_FIX };
    return {
        id: "opencode-service", level: "warn",
        label: `opencode: service not reachable, so ${hosted} service-hosted OpenCode binding(s) cannot be woken${extra ? `; ${extra}` : ""}`,
        fix: unwakeable ? `run any opencode command (or \`opencode service start\`) so the service API comes up; config: ~/.config/opencode/service.json. ${UNWAKEABLE_FIX}` : "run any opencode command (or `opencode service start`) so the service API comes up; config: ~/.config/opencode/service.json",
    };
}
/** Bounded diagnostic reads; unreadable, nonregular and oversized files are unknown, never evidence. */
function pluginDiagnosticFile(path, maxBytes = 262_144) {
    let fd;
    try {
        fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
        const stat = fstatSync(fd);
        if (!stat.isFile() || stat.size > maxBytes)
            return null;
        const buffer = Buffer.alloc(maxBytes + 1);
        const size = readSync(fd, buffer, 0, buffer.length, null);
        return size > maxBytes ? null : buffer.toString("utf8", 0, size);
    }
    catch {
        return null;
    }
    finally {
        if (fd !== undefined)
            try {
                closeSync(fd);
            }
            catch { /* read failure remains unknown */ }
    }
}
/** Observes wiring, server polls and producer freshness; these do not prove a TUI read or render. */
export async function opencodePluginChecks(ctx, node, options = {}) {
    const fix = "agentmbx setup --only opencode";
    let wiredNode = null;
    const wiring = edits(ctx, "opencode").filter(e => e.kind === "hooks" || e.kind === "sidebar").map(e => {
        const cur = pluginDiagnosticFile(e.path);
        if (e.kind === "hooks")
            wiredNode = opencodeWiredNode(cur, version());
        try {
            const state = !existsSync(e.path) ? "missing" : cur === null ? "unknown (unreadable or oversized)"
                : e.blocked?.(cur) ? "foreign or malformed (preserved)"
                    : e.isWired?.(cur) || e.install(cur) === cur ? "present/current" : "outdated managed wiring";
            return { item: e.item, state };
        }
        catch {
            return { item: e.item, state: "unknown (malformed)" };
        }
    });
    const current = wiring.every(w => w.state === "present/current");
    // T654: another node that meets the engines floor is still current. Do not suggest setup for it.
    const interpreterOnly = current && wiredNode !== null && wiredNode !== process.execPath;
    const foreign = wiring.some(w => w.state.startsWith("foreign"));
    const repair = foreign ? `Back up your local plugin edits, then run ${fix}; setup preserves foreign files.` : fix;
    const checks = [{ id: "opencode-plugin-wiring", level: current ? "ok" : "warn", label: `opencode: plugin wiring — ${wiring.map(w => `${w.item}: ${w.state}`).join("; ")}`, ...(current ? {} : { fix: repair, ...(foreign ? {} : { fixArgv: ["agentmbx", "setup", "--only", "opencode"] }) }) }];
    const rows = node.store.db.prepare("SELECT session_id, pid, agent FROM sessions WHERE cli='opencode' AND session_id NOT LIKE 'mcp-%' ORDER BY session_id LIMIT 21").all();
    if (!rows.length)
        return [...checks, { id: "opencode-plugin-runtime", level: "info", label: "opencode: plugin runtime unobserved — no session bindings; TUI load/read/render budget unobserved" }];
    const waiting = new Set();
    let pollState = "unavailable";
    try {
        const response = await (options.fetch ?? fetch)(`http://127.0.0.1:${node.config.port}/v1/opencode-wake/waiters`, { signal: AbortSignal.timeout(300), redirect: "error" });
        if (response.ok) {
            const reader = response.body?.getReader();
            let text = "", bytes = 0;
            const decoder = new TextDecoder();
            if (reader)
                try {
                    for (;;) {
                        const part = await reader.read();
                        if (part.done)
                            break;
                        bytes += part.value.byteLength;
                        if (bytes > 262_144)
                            throw new Error("oversized waiters response");
                        text += decoder.decode(part.value, { stream: true });
                    }
                    text += decoder.decode();
                }
                finally {
                    await reader.cancel();
                }
            const body = JSON.parse(text);
            if (body && typeof body === "object" && "waiters" in body && Array.isArray(body.waiters) && body.waiters.length <= 1000) {
                pollState = "observed";
                for (const w of body.waiters)
                    if (w && typeof w === "object" && "sessionID" in w && typeof w.sessionID === "string" && "pid" in w && typeof w.pid === "number" && Number.isSafeInteger(w.pid) && w.pid > 0)
                        waiting.add(`${w.sessionID}\0${w.pid}`);
            }
        }
    }
    catch { /* unobserved is not proof of an unloaded plugin */ }
    const now = options.now ?? Date.now();
    const alive = pluginDiagnosticFile(hudAlivePath(node.home), 32)?.trim();
    const stamp = alive && /^\d+$/.test(alive) ? Number(alive) : NaN;
    const age = now - stamp;
    const heartbeat = !Number.isSafeInteger(stamp) || age < 0 ? "unknown" : age <= HUD_ALIVE_MAX_MS ? "fresh" : "stale";
    for (const row of rows.slice(0, 20)) {
        if (typeof row.session_id !== "string" || !/^ses_[a-zA-Z0-9]{1,124}$/.test(row.session_id)) {
            checks.push({ id: "opencode-plugin-session", level: "warn", label: "opencode: plugin session has an invalid identity — snapshot not read", fix, fixArgv: ["agentmbx", "setup", "--only", "opencode"] });
            continue;
        }
        let snapshot = "missing or unreadable";
        try {
            const raw = pluginDiagnosticFile(hudSessionV2Path(node.home, "opencode", row.session_id));
            if (raw !== null) {
                const value = JSON.parse(raw);
                snapshot = "invalid or mismatched";
                if (value && typeof value === "object" && "schema" in value && value.schema === "mbx.status/v2" && "harness" in value && value.harness && typeof value.harness === "object"
                    && "cli" in value.harness && value.harness.cli === "opencode" && "session_id" in value.harness && value.harness.session_id === row.session_id
                    && "identity" in value && value.identity && typeof value.identity === "object" && "state" in value.identity && value.identity.state === "bound" && "name" in value.identity && value.identity.name === row.agent)
                    snapshot = "exact snapshot available";
            }
        }
        catch {
            snapshot = "invalid or mismatched";
        }
        const poll = waiting.has(`${row.session_id}\0${row.pid}`) ? "server poll observed" : `server poll unobserved (${pollState === "observed" ? "no matching waiter; service hosts need no standalone waiter" : "waiters endpoint unavailable"})`;
        const healthy = current && heartbeat === "fresh" && snapshot === "exact snapshot available";
        const sessionFix = interpreterOnly
            ? (healthy ? undefined : "reopen only the affected OpenCode TUI when the owner permits it.")
            : (foreign ? repair : `${fix}; reopen only the affected OpenCode TUI when the owner permits it.`);
        checks.push({ id: "opencode-plugin-session", subject: row.session_id, level: healthy ? "info" : "warn", label: `opencode: plugin session ${row.session_id} — wiring ${current ? "present/current" : "incomplete"}; ${poll}; producer heartbeat ${heartbeat}; ${snapshot}; TUI load/read/render budget unobserved`,
            ...(sessionFix ? { fix: sessionFix } : {}) });
    }
    if (rows.length > 20) {
        const total = Number(node.store.db.prepare("SELECT COUNT(*) n FROM sessions WHERE cli='opencode' AND session_id NOT LIKE 'mcp-%'").get()?.n ?? rows.length);
        checks.push({ id: "opencode-plugin-runtime-bounded", level: "info", label: `opencode: plugin diagnostics bounded to 20 sessions; ${total - 20} additional bindings not assessed` });
    }
    return checks;
}
/** Wiring proves neither Codex runtime hook support nor consent; doctor never changes either. */
export function codexHooksChecks(ctx) {
    const hooks = edits(ctx, "codex").find((e) => e.kind === "hooks");
    if (!hooks || !wired(hooks))
        return [];
    const fix = "Run agentmbx codex-hooks inspect or review Codex’s normal trust prompts. If hooks are unavailable, use MCP mbx_whoami then mbx_catchup";
    let features;
    const dir = codexDir(ctx.home), config = dir === join(ctx.home, ".codex") ? "~/.codex/config.toml" : join(dir, "config.toml");
    try {
        features = parseToml(readFileSync(join(dir, "config.toml"), "utf8")).features;
    }
    catch {
        return [{ id: "codex-hooks", level: "warn", label: `codex: hooks are wired but ${config} is unreadable or invalid; native hook support and consent are unverified`, fix }];
    }
    if (features && typeof features === "object" && "hooks" in features && features.hooks === false)
        return [{ id: "codex-hooks", level: "warn", label: `codex: hooks are wired but disabled in ${config} (features.hooks=false); runtime overrides and consent are unverified`, fix }];
    const checks = [{ id: "codex-hooks", level: "info", label: "codex: hooks are wired; native hook support and consent are unverified from configuration alone", fix }];
    // T821: native enrollment trusts only reviewed Codex releases; a self-updated Codex is reported, never trusted blindly.
    const bin = ctx.which("codex");
    const codexVersion = bin ? /\bcodex-cli (\d+\.\d+\.\d+\S*)/.exec(spawnSync(bin, ["--version"], { encoding: "utf8", timeout: 3000 }).stdout ?? "")?.[1] : undefined;
    if (codexVersion && !CODEX_VERSIONS.includes(codexVersion))
        checks.push({ id: "codex-hooks-version", level: "warn",
            label: `codex: Codex ${codexVersion} is not a reviewed native hook enrollment version (reviewed: ${CODEX_VERSIONS.join(", ")}); agentmbx codex-hooks refuses it`,
            fix: `Approve the AgentMBX hooks in Codex's own "Hooks need review" prompt, or upgrade agentmbx to a release that supports Codex ${codexVersion}. If hooks are unavailable, use MCP mbx_whoami then mbx_catchup` });
    return checks;
}
/** T460: Hermes runs a shell hook only after its (event, command) pair was approved, and in the TUI (no tty) it silently skips an
 *  unapproved one: hooks that are wired but not approved look installed and do nothing. Reads the same state setup writes. A warn
 *  never fails doctor. Silent until the hooks are wired, because the generic hooks row already says so then. */
export function hermesHooksChecks(ctx) {
    const hooks = edits(ctx, "hermes").find((e) => e.kind === "hooks");
    if (!hooks)
        return [];
    const cur = existsSync(hooks.path) ? readFileSync(hooks.path, "utf8") : null;
    const why = cur !== null ? hooks.blocked?.(cur) ?? null : null;
    if (why)
        return [{ id: "hermes-hooks", level: "warn", label: `hermes: hooks cannot be wired automatically: ${why}`,
                fix: `add them to ${hooks.path.replace(ctx.home, "~")} by hand: on_session_start and pre_llm_call running \`${ctx.cmd.join(" ")} hook session-start|prompt --cli hermes\`` }];
    if (!wired(hooks))
        return [];
    const c = hermesConsent(ctx);
    const where = hermesAllowlistPath(ctx.home).replace(ctx.home, "~");
    if (c.state === "approved")
        return [{ id: "hermes-hooks", level: "ok", label: `hermes: hooks approved to run (${where})` }];
    if (c.state === "auto")
        return [{ id: "hermes-hooks", level: "ok", label: "hermes: hooks approved to run (hooks_auto_accept: true)" }];
    if (c.state === "unreadable")
        return [{ id: "hermes-hooks", level: "warn", label: `hermes: hooks are wired but ${where} cannot be read, so Hermes may skip them`,
                fix: "fix or remove that file, then: agentmbx setup --only hermes   (or approve them with `hermes hooks list`)" }];
    return [{ id: "hermes-hooks", level: "warn", label: `hermes: hooks are wired but not approved (${c.missing.join(", ")}), so Hermes skips them`,
            fix: "agentmbx setup --only hermes   (writes the approvals), or set hooks_auto_accept: true in ~/.hermes/config.yaml" }];
}
/** The CLIs whose MCP config format has a real startup-timeout field (T502). Claude's ~/.claude.json
 *  and Kimi's mcp.json have none, so setup writes (and doctor checks) a timeout only for these. */
const TIMEOUT_CLIS = MCP_TIMEOUT_CLIS; // T1080: the registry's mcpTimeout flag
/** T502: the minimum explicit startup timeout setup writes and doctor accepts (seconds). */
export const MCP_STARTUP_TIMEOUT_MIN_SEC = 30;
/** T502: a wired MCP entry should carry the explicit startup timeout setup writes (>= 30s; codex and
 *  grok startup_timeout_sec, opencode timeout in ms, hermes connect_timeout). A config an older setup
 *  wrote has none: a warning row, never a fail — the next `agentmbx setup` repairs the line. Silent
 *  until the entry is wired (the generic row already says not wired) and for CLIs with no such field. */
export function mcpTimeoutChecks(ctx, cli) {
    if (!TIMEOUT_CLIS.includes(cli))
        return [];
    const mcp = edits(ctx, cli).find((e) => e.kind === "mcp");
    if (!mcp || !wired(mcp))
        return [];
    const fix = `agentmbx setup --only ${cli}`;
    const secs = mcpConfiguredTimeout(ctx.home, cli);
    if (secs === null)
        return [{ id: "mcp-startup-timeout", subject: cli, level: "warn", label: `${cli}: MCP startup timeout is not set`, fix, fixArgv: ["agentmbx", "setup", "--only", cli] }];
    if (secs < MCP_STARTUP_TIMEOUT_MIN_SEC)
        return [{ id: "mcp-startup-timeout", subject: cli, level: "warn", label: `${cli}: MCP startup timeout is ${secs}s (< ${MCP_STARTUP_TIMEOUT_MIN_SEC}s)`, fix, fixArgv: ["agentmbx", "setup", "--only", cli] }];
    return [];
}
/** The nearest package.json walking up from `dir` (null when none or it has no version string). T504
 *  version-checks a configured agentmbx script without executing anything. */
function packageVersionAt(dir) {
    let cur = dir;
    for (;;) {
        const p = join(cur, "package.json");
        if (existsSync(p)) {
            try {
                const v = JSON.parse(readFileSync(p, "utf8")).version;
                return typeof v === "string" ? v : null;
            }
            catch {
                return null;
            }
        }
        const parent = dirname(cur);
        if (parent === cur)
            return null;
        cur = parent;
    }
}
/** T504: what setup writes is [node, script, "mcp"]. Fail when the node binary or the script path no
 *  longer exists, or when the script's package version differs from this install (a stale path, or a
 *  second older install the harness would actually start). Bare-binary and shim forms (older setups,
 *  and the SEA single binary) are resolved by the harness on its own PATH or are not version-checkable
 *  here, so they stay silent — grok's single-path check (T384) already covers its missing-path case. */
export function mcpCommandChecks(ctx, cli) {
    const mcp = edits(ctx, cli).find((e) => e.kind === "mcp");
    if (!mcp || !wired(mcp))
        return [];
    const argv = mcpConfiguredCmd(ctx.home, cli);
    if (!argv?.length)
        return [];
    const target = argv[argv.length - 1] === "mcp" ? argv.slice(0, -1) : argv;
    if (target.length < 2)
        return [];
    const [node, script] = [target[0], target[1]];
    const fix = `agentmbx setup --only ${cli}`;
    if (!existsSync(node))
        return [{ id: "mcp-command", subject: cli, level: "fail", label: `${cli}: MCP command node binary does not exist (${node})`, fix, fixArgv: ["agentmbx", "setup", "--only", cli] }];
    if (!existsSync(script))
        return [{ id: "mcp-command", subject: cli, level: "fail", label: `${cli}: MCP command path does not exist (${script})`, fix, fixArgv: ["agentmbx", "setup", "--only", cli] }];
    const v = packageVersionAt(dirname(script));
    if (v !== null && v !== VERSION)
        return [{ id: "mcp-command", subject: cli, level: "fail", label: `${cli}: MCP command resolves agentmbx ${v}, but this install is ${VERSION} (${script})`, fix, fixArgv: ["agentmbx", "setup", "--only", cli] }];
    return [];
}
/**
 * T187: OpenCode's plugin has no resume or re-attach event to consume — session.created fires only for a new
 * conversation — so a revisited conversation is entered through the provider-process generation instead
 * (resume-notice.ts takeServeEntry) and noticed once per generation; the manual fallback is the mailbox itself.
 * A harness fact, like the grok push-path row: info only, and it never fails doctor (T435).
 */
export function opencodeResumeSurfaceChecks() {
    return [{ id: "opencode-resume-surface", level: "info", label: "opencode: no native resume/re-attach event (session.created fires only for a new conversation); "
                + "a revisited conversation is noticed once per serve generation, and the manual fallback is mbx_whoami / mbx_inbox" }];
}
export function statuslineChecks(ctx, cli) {
    if (cli === "opencode")
        return [{ id: "statusline", subject: cli, level: "info", label: "opencode: no custom status line feature (built-in segments only: anomalyco/opencode#30295); nothing to verify" }];
    // T527: Hermes has no status-line feature at all (agentmbx-hermes verified live in its terminal,
    // 2026-10-10). The daemon still writes hermes-<sid> HUD snapshots for `agentmbx status` and any
    // future surface; there is just nothing in the TUI to render a segment. Silent when Hermes is
    // not installed (the doctor loop only asks for detected CLIs; a direct call should stay quiet too).
    if (cli === "hermes" && existsSync(hermesConfigPath(ctx.home)))
        return [{ id: "statusline", subject: cli, level: "info", label: "hermes: no status line feature in Hermes (agentmbx-hermes verified live, 2026-10-10); nothing to verify" }];
    if (cli !== "claude" && cli !== "kimi" && cli !== "grok" && cli !== "agy")
        return [];
    const out = [];
    const where = edits(ctx, cli).find((e) => e.kind === "statusline")?.path.replace(ctx.home, "~") ?? "-";
    const fix = `agentmbx setup --only ${cli}`;
    const state = statuslineState(ctx.home, cli, ctx.cmd);
    // Re-review item 2: check the CONFIGURED command, never the one setup would write — and parse
    // the quoted path form setup writes, so a home path with a space stays intact.
    const configured = statuslineConfiguredCommand(ctx.home, cli);
    const scriptPath = configured?.startsWith("sh ") ? firstShellWord(configured.slice(3)) : null;
    if (state === "ours") {
        if (scriptPath && !existsSync(scriptPath))
            out.push({ id: "statusline", subject: cli, level: "warn", label: `${cli}: status line points at a missing script (${scriptPath})`, fix: "agentmbx setup --only skill", fixArgv: ["agentmbx", "setup", "--only", "skill"] });
        else if (configured !== null && !statuslineCurrent(ctx.home, cli, ctx.cmd, configured))
            out.push({ id: "statusline", subject: cli, level: "warn", label: `${cli}: status line uses an older AgentMBX form (${configured})`, fix, fixArgv: ["agentmbx", "setup", "--only", cli] });
        else
            out.push({ id: "statusline", subject: cli, level: "ok", label: `${cli}: status line wired (${where})${cli === "claude"
                    ? "; the command composes with Claude's built-in items" : cli === "agy" ? "; the command composes with the built-in items" : " — the command replaces the footer; other keys do not render"}` });
    }
    else if (state === "foreign") {
        const embedded = !!configured && ((configured.includes("agentmbx") && configured.includes("statusline"))
            || configured.includes(join(skillDest(ctx.home), "scripts")));
        if (embedded)
            out.push({ id: "statusline", subject: cli, level: "warn", label: `${cli}: status line is foreign but embeds the agentmbx render command (${configured}) — a partial AgentMBX write, not a user's own`,
                fix: `remove the agentmbx reference by hand, then: ${fix}` });
        else
            out.push({ id: "statusline", subject: cli, level: "info", label: `${cli}: a user's status line is left alone (MBX segment not wired)` });
    }
    return out;
}
/** A POSIX single-quoted word. The fix is a command the owner can paste. */
function shQuote(text) {
    return `'${text.replace(/'/g, `'\\''`)}'`;
}
/** True when `path` is an executable regular file. Symlinks follow. A directory or a dangling link is not. */
function executableFile(path) {
    try {
        if (!statSync(path).isFile())
            return false;
        accessSync(path, constants.X_OK);
        return true;
    }
    catch {
        return false;
    }
}
function sameFile(a, b) {
    try {
        return realpathSync(a) === realpathSync(b);
    }
    catch {
        return false;
    }
}
/**
 * T314: a legacy `mbx` that is not AgentMBX and sits in an earlier PATH directory than `agentmbx`.
 * The old NAS mailbox shim is that case. The same file reached through another name is not foreign.
 * A warn does not fail doctor. Null means there is nothing to flag.
 */
export function legacyMbxShim(pathEnv = process.env.PATH ?? "") {
    const dirs = pathEnv.split(delimiter).filter((dir) => dir.length > 0);
    let mbxAt = -1;
    let agentAt = -1;
    for (let i = 0; i < dirs.length; i++) {
        if (mbxAt < 0 && executableFile(join(dirs[i], "mbx")))
            mbxAt = i;
        if (agentAt < 0 && executableFile(join(dirs[i], "agentmbx")))
            agentAt = i;
        if (mbxAt >= 0 && agentAt >= 0)
            break;
    }
    if (mbxAt < 0)
        return null;
    // Same directory, or agentmbx earlier: `mbx` is not ahead of `agentmbx`.
    if (agentAt >= 0 && mbxAt >= agentAt)
        return null;
    const mbx = join(dirs[mbxAt], "mbx");
    if (agentAt >= 0 && sameFile(mbx, join(dirs[agentAt], "agentmbx")))
        return null;
    return {
        id: "legacy-mbx-shim", level: "warn",
        label: `legacy mbx shim is ahead of agentmbx on PATH (${mbx})`,
        fix: `mv ${shQuote(mbx)} ${shQuote(`${mbx}.legacy`)}`,
    };
}
function commandStrings(text) {
    const out = [];
    for (const m of text.matchAll(/"(?:[^"\\]|\\.)*"/g)) {
        try {
            const v = JSON.parse(m[0]);
            if (typeof v === "string")
                out.push(v);
        }
        catch { /* not a JSON string */ }
    }
    return out;
}
/** T654: hooks are wired, and the only difference is the node binary. Names both paths. No setup fix. */
function interpreterDrift(ctx, cli) {
    const hooks = edits(ctx, cli).filter((e) => e.kind === "hooks");
    if (!hooks.length || !hooks.every(wired))
        return null;
    const here = process.execPath;
    const nodes = new Set();
    for (const e of hooks) {
        let text;
        try {
            text = readFileSync(e.path, "utf8");
        }
        catch {
            continue;
        }
        if (cli === "opencode") {
            const node = opencodeWiredNode(text, version());
            if (node && node !== here)
                nodes.add(node);
            continue;
        }
        for (const command of commandStrings(text)) {
            const node = currentHookNode(command, cli, ctx.home);
            if (node && node !== here)
                nodes.add(node);
        }
    }
    if (!nodes.size)
        return null;
    return { id: "hook-interpreter-drift", subject: cli, level: "warn", label: `${cli}: hooks use node ${[...nodes].join(", ")}; this process is ${here}` };
}
/** `into`: the caller's own list, filled as doctor goes, so that if the store locks part way through the checks already made are not lost (cli.ts). */
export async function doctor(ctx, mbxHome, opts = {}) {
    const out = opts.into ?? [];
    const add = (key, level, label, fix, fixArgv) => out.push({ ...(typeof key === "string" ? { id: key } : key), level, label, ...(fix ? { fix } : {}), ...(fix && fixArgv ? { fixArgv } : {}) });
    add("agentmbx-version", "info", `agentmbx ${VERSION} (node ${process.versions.node})`);
    const inventory = mbxProcessInventory(mbxHome);
    out.push(mcpOrphanCheck(mbxHome, undefined, inventory));
    out.push(mcpRelayCheck(mbxHome, undefined, inventory));
    try {
        const errors = recentMcpStartupErrors(mbxHome);
        add("mcp-startup-errors", errors.length ? "warn" : "info", `MCP startup errors in the last 24h (${errors.length} shown):${errors.length ? `\n${errors.join("\n")}` : " none"}`);
    }
    catch (error) {
        add("mcp-startup-errors", "warn", `MCP startup error log unavailable: ${error.message}`);
    }
    if (Number(process.versions.node.split(".")[0]) < NODE_ENGINES_FLOOR)
        add("node-version", "fail", `Node ${process.versions.node} is too old`, "install Node 24 or later");
    // T728: the launcher every config runs, and whether the install it records is still there.
    const launcher = activeLauncher(ctx.home);
    if (launcher) {
        const t = readLauncherTarget(launcher);
        const paths = "sea" in t ? [t.sea] : [t.node, t.entry];
        const gone = paths.filter((p) => !existsSync(p));
        if (gone.length)
            add("launcher", "warn", `launcher ${launcher} records ${gone.join(", ")}, which no longer exists; it falls back to node on PATH`, "run: agentmbx setup", ["agentmbx", "setup"]);
        else
            add("launcher", "ok", `launcher ${launcher} runs ${paths.join(" ")}`);
    }
    // T314: stay out of the grok block. OpenCode's own doctor function must not collide with this.
    const legacy = legacyMbxShim();
    if (legacy)
        out.push(legacy);
    const initialized = existsSync(join(mbxHome, "config.json"));
    let node = null;
    if (!initialized)
        add("host-initialized", "fail", `host not initialized (${mbxHome})`, "agentmbx setup   (or: agentmbx init --host <name>)");
    else {
        try {
            node = withStoreBusyTimeout(DOCTOR_STORE_WAIT_MS, () => {
                const opened = new MbxNode(mbxHome);
                // A warm open can read through a writer. Probe write availability only in doctor.
                opened.store.tx(() => undefined);
                return opened;
            });
        }
        catch (error) {
            if (!looksBusy(error))
                throw error;
            out.push(...storeBusyChecks(mbxHome, error));
        }
        if (node) {
            add("host-initialized", "ok", `host ${node.host} initialized (key ${fingerprint(node.key.publicKey)})`);
            if (copiedIdentity(mbxHome))
                add("copied-identity", "warn", "this AgentMBX identity was copied from another computer: both have the same host key, and neither can tell its mail from the other's", `${FRESH_IDENTITY_FIX}. If the other computer is gone for good: ${KEEP_SHARED_KEY}`);
            const daemon = await daemonReadiness(node), { bind, port } = node.config, { bind: live, ...check } = daemon;
            out.push(check);
            if (live && live !== bind)
                add("listening", "warn", `the running daemon listens on ${listenText(live, port)}, but config.json says ${listenText(bind, port)}`, `agentmbx daemon listen ${listensLocally(bind) ? "local" : "lan"}`);
            else
                add("listening", "ok", `listening is set to ${listenText(bind, port)}; change it with agentmbx daemon listen lan|local`);
        }
    }
    if (!inventory.unavailable)
        out.push(...oversizedMcpChecks(node, inventory.processes));
    const harnesses = detect(ctx);
    for (const d of harnesses) {
        if (!d.found) {
            if (d.why !== "not found")
                add({ id: "harness-detect", subject: d.cli }, "info", `${d.cli}: ${d.why}`);
            continue;
        }
        const es = edits(ctx, d.cli);
        for (const kind of ["mcp", "hooks", "sidebar"]) {
            const e = es.filter((x) => x.kind === kind);
            if (!e.length)
                continue;
            const ok = e.every(wired);
            const what = kind === "mcp" ? "MCP server" : kind === "sidebar" ? "sidebar plugin" : "hooks";
            add({ id: `harness-${kind}`, subject: d.cli }, ok ? "ok" : "fail", `${d.cli}: ${what} ${ok ? "wired" : "not wired"} (${e.map((x) => x.path.replace(ctx.home, "~")).join(", ")})`, ok ? undefined : `agentmbx setup --only ${d.cli}`, ["agentmbx", "setup", "--only", d.cli]);
        }
        const drift = interpreterDrift(ctx, d.cli);
        if (drift)
            out.push(drift);
        // The status line is optional and never fails doctor (review minor 7). T368: the checks are
        // static and per-CLI — ours must be a CURRENT form, foreign must be truly foreign.
        for (const c of statuslineChecks(ctx, d.cli))
            out.push(c);
        if (d.cli === "claude")
            for (const c of claudePluginChecks(ctx.home, ctx))
                out.push(c);
        if (d.cli === "codex")
            out.push(...codexHooksChecks(ctx));
        // T391: the opencode service check is its own function (never a new top-level grok/opencode
        // collision — see the T435 note above) and runs only when an opencode mailbox is bound.
        if (d.cli === "opencode" && node) {
            const c = await opencodeServiceCheck(node);
            if (c)
                out.push(c);
        }
        if (d.cli === "opencode" && node) {
            const c = opencodeEvictionCheck(node.store.db);
            if (c)
                out.push(c);
        }
        if (d.cli === "opencode" && node)
            for (const c of opencodeDuplicateLoopChecks(node))
                out.push(c);
        if (d.cli === "opencode" && node)
            out.push(...await opencodePluginChecks(ctx, node));
        // T187: the harness fact that OpenCode has no resume/re-attach event, and what the fallback is (info, non-fatal).
        if (d.cli === "opencode")
            for (const c of opencodeResumeSurfaceChecks())
                out.push(c);
        // T460: its own function too (the T435 rule): a refused hooks layout and the not-approved state are Hermes facts.
        if (d.cli === "hermes")
            for (const c of hermesHooksChecks(ctx))
                out.push(c);
        // T502/T504: the explicit MCP startup timeout and the resolved command path are checked for
        // every CLI (each function gates itself: silent until wired, and silent for CLIs whose config
        // has no timeout field at all).
        for (const c of mcpTimeoutChecks(ctx, d.cli))
            out.push(c);
        for (const c of mcpCommandChecks(ctx, d.cli))
            out.push(c);
        // T384: a command string that matches what setup would write is still "wired". Flag the path
        // itself when that file is gone, including a stale …/agentmbx that install would rewrite.
        if (d.cli === "grok") {
            // T385: this is a fact about the harness, not a broken install. Setup cannot add a push path.
            add("grok-no-push", "info", `grok: ${GROK_NO_PUSH}`);
            // T435: stay inside this block. OpenCode (T391) adds its own doctor function and must not
            // collide with a new top-level grok check. A warn does not fail doctor.
            if (node) {
                const held = node.store.db.prepare("SELECT agent, session_id FROM sessions WHERE cli='grok' AND session_id NOT LIKE 'mcp-%'").all();
                for (const s of held)
                    if (!liveWatcher(node, s.agent))
                        add({ id: "grok-watcher", subject: s.agent }, "warn", `grok: ${s.agent} has no live mbx watcher`, `agentmbx watch --cli grok --session ${s.session_id}`, ["agentmbx", "watch", "--cli", "grok", "--session", s.session_id]);
            }
            const command = grokMcpConfiguredCommand(ctx.home);
            if (command && command.includes("/") && !existsSync(command))
                add("grok-mcp-command", "fail", `grok: MCP command path does not exist (${command})`, "agentmbx setup --only grok", ["agentmbx", "setup", "--only", "grok"]);
        }
    }
    if (node) {
        for (const d of harnesses.filter(d => d.found))
            out.push(sessionReadiness(node, d.cli), ...(d.cli === "agy" ? agyMcpRestarts(node) : []));
        for (const c of kimiServerHooks(ctx.home))
            out.push(c);
        for (const c of kimiHookEvidence(node))
            out.push(c);
        for (const c of nonExpiringYoloPolicies(node))
            out.push(c);
    }
    out.push(...await kimiDesktopPluginChecks());
    const sk = skillStatus(ctx.home);
    // S1: an outdated copy AgentMBX wrote is refreshed by the next session or daemon start, so it is info, not a warning
    add("skill", sk.installed ? "ok" : sk.state === "outdated" ? "info" : "warn", `skill ${sk.detail} (~/.agents/skills/agentmbx)`, sk.installed || sk.state === "outdated" ? undefined : sk.state === "missing" ? "agentmbx setup --only skill (or: npx skills add kryptobaseddev/agentmbx -g)" : "agentmbx setup --only skill", sk.state === "missing" ? undefined : ["agentmbx", "setup", "--only", "skill"]);
    for (const l of sk.links)
        if (!l.ok)
            add({ id: "skill-link", subject: l.cli }, "warn", `${l.cli}: skill not linked at ${l.path.replace(ctx.home, "~")}`, "agentmbx setup --only skill", ["agentmbx", "setup", "--only", "skill"]);
    if (node) {
        const owner = ownerInfo(node.home);
        if (!owner)
            add("owner-key", "info", `no owner key on this host (optional: agentmbx owner init${authHelperPath() ? ", approve the Touch ID prompt" : ", in a terminal"})`);
        else if (owner.backend === "file")
            add("owner-key", "ok", `owner key ${fingerprint(owner.public_key)} (passphrase file ${owner.path})`);
        else {
            const st = await keychainOwnerStatus(node.home);
            add("owner-key", st.ok ? "ok" : "fail", `owner key ${fingerprint(owner.public_key)} (macOS Keychain, Touch ID)${st.ok ? "" : `: ${st.detail}`}`, st.ok ? undefined : "reinstall AgentMBX.app (agentmbx daemon install); if the Keychain key is gone, move owner.json aside and run agentmbx owner init");
            // T903: each owner signature reads the key; without trust macOS asks "agentmbx-auth wants to access key" every time.
            if (st.ok && st.trusted === false)
                add("owner-key-trust", "warn", "AgentMBX cannot sign as you: macOS would ask before agentmbx-auth reads your owner key", "agentmbx owner trust, at the Mac (macOS asks once; again only after a release that changes the signing helper)", ["agentmbx", "owner", "trust"]);
        }
        const stale = appVersionWarning();
        if (stale)
            add("app-version", "warn", stale, "agentmbx setup", ["agentmbx", "setup"]);
        // T104: mail that relay depth kept from waking its mailbox
        for (const a of node.agents().filter((x) => x.host === node.host)) {
            try {
                const sup = node.depthSuppressed(a.name);
                if (sup.length)
                    add({ id: "relay-depth-suppressed", subject: a.name }, "warn", `${a.name}: ${sup.length} unread message(s) from ${[...new Set(sup.map((x) => x.from))].join(", ")} did not wake it (relay depth ${Math.max(...sup.map((x) => x.hop))} over the policy allowance)`, "the owner's next prompt in that session resets the depth; collaborate, autonomous and yolo have no relay limit");
            }
            catch { /* unreadable mailbox: other checks report it */ }
        }
        out.push(...conversationLoopChecks(node));
        // T661: every live connector (any harness) behind the installed build, with the step that switches it.
        out.push(...connectorSkewChecks(node, { ctx }));
        // T211: mailboxes nobody is holding, sessions waiting on a remembered identity, prune weight
        for (const c of strandedMail(node))
            out.push(c);
        out.push(...projectLeadChecks(node));
        out.push(...deviceExpiryChecks(node));
        for (const c of pendingIdentities(node))
            out.push(c);
        out.push(staleRowCheck(node));
        for (const c of identityClaimChurn(node))
            out.push(c);
        for (const c of foreignSessionProvider(node))
            out.push(c);
        out.push(pruneSummary(node));
        out.push(storeSpaceCheck(node));
        out.push(staleBindingSummary(node));
        for (const c of projectKeyChecks(node))
            out.push(c);
        const peers = node.peers();
        const approved = peers.filter((p) => p.state === "approved");
        if (!approved.length)
            add("peers", "info", "no paired hosts (optional: agentmbx pair <host>:7373)");
        await Promise.all(approved.map(async (p) => {
            try {
                const path = "/v1/agents";
                const res = await fetch(`http://${p.addr}${path}`, { headers: signHop(node, "GET", path, ""), signal: AbortSignal.timeout(opts.peerTimeoutMs ?? 3000) });
                if (res.ok)
                    add({ id: "peer", subject: p.host }, "ok", `peer ${p.host} (${p.addr}) reachable and accepts our signature`);
                else
                    add({ id: "peer", subject: p.host }, "warn", `peer ${p.host} (${p.addr}) answered ${res.status}: ${(await res.text()).slice(0, 120)}`, `re-pair: agentmbx peers remove ${p.host} && agentmbx pair ${p.addr}`);
            }
            catch (e) {
                const seen = node.store.get(`peer-lastseen:${p.host}`);
                add({ id: "peer", subject: p.host }, "warn", `peer ${p.host} (${p.addr}) unreachable: ${e.message}${seen && seen !== p.addr ? `; last seen at ${seen}` : ""}`, seen && seen !== p.addr ? `the daemon re-checks it every minute; to move it now: agentmbx peers addr ${p.host} ${seen}` : `check that its daemon runs and TCP ${p.addr.split(":").pop()} is open`);
            }
            // T775: a peer whose roster never arrived (LAN-unreachable; the relay carries no rosters) leaves sends to it unchecked
            if (!peerDirectory(node, p.host))
                add({ id: "peer-roster", subject: p.host }, "warn", `peer ${p.host}: its agent roster has never reached this host, so sends to names there cannot be checked and mbx_agents shows only agents seen in mail`, `the roster is pulled from ${p.addr}/v1/agents over the LAN only; make that address reachable (agentmbx peers addr ${p.host} <host:port>), or wait for relay roster sync (T775)`);
            // T201: how this peer's address was last healed, and how fresh its presence beacon is
            try {
                const heal = JSON.parse(node.store.get(`peer-heal:${p.host}`) ?? "null");
                const pres = node.store.get(`peer-presence-at:${p.host}`);
                if (heal || pres)
                    add({ id: "peer-heal", subject: p.host }, "info", `peer ${p.host}: ${heal ? `address healed ${heal.from} -> ${heal.to} via ${heal.via} at ${heal.at}` : "address never healed"}; ${pres ? `last presence ${pres}` : "no presence beacon yet (peer runs an older AgentMBX)"}`);
            }
            catch { /* malformed kv: nothing to report */ }
        }));
        for (const p of peers.filter((x) => x.state === "pending"))
            add({ id: "pairing-pending", subject: p.host }, "warn", `pairing with ${p.host} pending (code ${p.code})`, `if ${p.host} shows the same code: agentmbx pair approve ${p.host} ${p.code}`);
        // T722: a Codex notice the daemon cannot withdraw blocks every automatic Codex wake for that mailbox.
        for (const r of node.store.db.prepare("SELECT k, v FROM kv WHERE k GLOB 'codex-queue-retry:*'").all()) {
            let retry = {};
            try {
                retry = JSON.parse(r.v);
            }
            catch { /* shown without detail */ }
            const pending = (() => { try {
                return JSON.parse(node.store.get(r.k.slice("codex-queue-retry:".length)) ?? "null");
            }
            catch {
                return null;
            } })();
            if (!pending)
                continue; // the notice was withdrawn since
            add({ id: "codex-notice-withdrawal", subject: String(pending.thread ?? pending.agent ?? "unknown") }, "warn", `codex: notice withdrawal unresolved (${retry.reason ?? "unknown"}) for ${pending.agent} thread ${pending.thread}, after ${retry.n ?? 0} attempt(s); automatic Codex wakes for it are held until it clears`, "the daemon retries with backoff; thread-missing usually means the thread's CODEX_HOME is not known to this host (T722)");
        }
        {
            const c = nexusPresenceCheck(node);
            add(c.id, c.level, c.label, c.fix);
        } // T827
        const relay = process.env.MBX_RELAY_URL ?? node.config.relay ?? null;
        if (relay) {
            // G13, T168: the client keys its enrolment by host key (v1) or by host key, relay key and epoch (v2). Only the flag
            // for the pinned relay key and the current epoch counts: one from another key or epoch is stale and proves nothing.
            const db = node.store.db, hostPub = node.key.publicKey, get = (k) => node.store.get(k);
            const pinned = get(`relay-key:${relay}`), epoch = get(`relay-epoch:${relay}`), src = get(`relay-key-src:${relay}`), expect = get(`relay-key-expect:${relay}`);
            const enrolled = get(`relay-enrolled:${relay}:${hostPub}`) ?? (pinned && epoch ? get(`relay-enrolled-v2:${relay}:${hostPub}:${pinned}:${epoch}`) : null);
            const keyNote = pinned ? `relay key ${fingerprint(pinned)} pinned ${src === "owner" ? "by the owner (relay set --key)" : src === "relay set" ? "at relay set" : "on first use"}`
                : expect ? `relay key not pinned yet: only ${expect} will be accepted` : "relay key not pinned yet (pinned on first contact)";
            add("relay", enrolled ? "ok" : "warn", `relay configured: ${relay}${enrolled ? " (enrolled)" : " (not yet enrolled — the daemon enrols on its next pass)"}; ${keyNote}`, enrolled ? undefined : `check the relay is running: agentmbx relay serve --port …`);
            { // T796: the Nexus grant sent to this relay, from the live source (never printed, only its dates)
                const g = resolveRelayGrant(node, relay);
                if (g.kind === "ok") {
                    const left = g.view.exp * 1000 - Date.now();
                    add("relay-grant", left < 3_600_000 && !g.refreshable ? "warn" : "ok", `relay grant (${g.source}): sent to this relay, valid until ${new Date(g.view.exp * 1000).toISOString()}${g.refreshable ? ", re-read as the file changes" : ", a fixed value that nothing refreshes"}`, left < 3_600_000 && !g.refreshable ? "it expires within the hour: replace MBX_RELAY_GRANT, or use MBX_RELAY_GRANT_FILE so it refreshes" : undefined);
                }
                else if (g.kind === "bad")
                    add("relay-grant", "fail", `relay grant (${g.source}) is not sent: ${g.problem.message}; relay mail is paused`, g.problem.fix);
                else if (g.kind === "other-relay")
                    add("relay-grant", "warn", `a relay grant (${g.source}) is configured for ${g.bound}, but this daemon uses ${relay}: it is not sent here`, "agentmbx relay grant set <file> --relay <this relay>, or agentmbx relay grant unset");
            }
            const n = (sql, ...a) => Number(db.prepare(sql).get(...a).c);
            const mismatch = (() => { try {
                return JSON.parse(get(`relay-key-mismatch:${relay}`) ?? "null");
            }
            catch {
                return null;
            } })();
            if (mismatch)
                add("relay-key-mismatch", "fail", `relay ${relay} now serves a different key than the one ${mismatch.how === "expected" ? "relay set --key named" : "pinned"}: relay use is stopped (${mismatch.how} ${mismatch.pinned}, served ${mismatch.served}, since ${mismatch.at})`, `confirm with the relay operator that it rotated its key, then: agentmbx relay set ${relay} --key ${mismatch.served}`);
            // T168: what the daemon's last relay pass found. Every failure keeps mail queued; say so, with the reason.
            const st = relayState(node, relay), queued = n("SELECT COUNT(*) c FROM outbox");
            if (!pinned) {
                const retry = v1Retry(node, relay);
                if (retry)
                    add("relay-v1-retry", "warn", `v1 relay pull paused at sequence ${retry.seq} (${retry.reason}, attempt ${retry.attempts}), retry at ${retry.next_at}`, "check pairing, local storage and relay health before retrying");
                const waiting = enrolled && queued && db.prepare("SELECT msg_id, next_at FROM outbox WHERE attempts>=? ORDER BY created_at LIMIT 1").get(RELAY_AFTER_ATTEMPTS);
                if (waiting)
                    add("relay-v1-queued", "warn", `v1 relay mail still queued after LAN retries, oldest ${waiting.msg_id}, next attempt at ${waiting.next_at}`, `check the relay and peer keys. Undelivered mail alerts its sender after ${RETRY_HOURS} h`);
            }
            const held = queued ? `; ${queued} message(s) wait in the outbox (the LAN keeps trying; after ${RETRY_HOURS} h undelivered mail alerts its sender)` : "";
            if (st?.state === "enrol-failed")
                add("relay-state", st.status === 401 || st.status === 403 ? "fail" : "warn", `relay ${relay} refused this host's enrolment since ${st.at} (${st.detail}): relay mail is paused${held}`, st.status === 403 ? "this host key is revoked or not authorized on that relay: ask its operator (the daemon retries every pass)" : "the daemon re-enrols every pass; check the relay is reachable and runs a current agentmbx");
            else if (st?.state === "clock-skew")
                add("relay-state", "fail", `relay ${relay} refuses this host's signed requests right after enrolling it (since ${st.at}): ${st.detail}; relay mail is paused${held}`, `set this host's clock right (turn on network time: macOS System Settings > General > Date & Time, Linux timedatectl set-ntp true); the daemon retries enrolment with backoff, next at ${st.next_at}`);
            else if (st?.state === "refused-after-enrol")
                add("relay-state", "fail", `relay ${relay} refuses this host's signed requests right after enrolling it (since ${st.at}): ${st.detail}; relay mail is paused${held}`, `check the relay's log and version with its operator; the daemon retries enrolment with backoff, next at ${st.next_at}`);
            else if (st?.state === "enc-ad-failed")
                add("relay-state", "warn", `relay ${relay} has not taken this host's encryption key ad since ${st.at} (${st.detail}): peers cannot seal relay mail for this host${held}`, "the daemon republishes every pass");
            else if (st?.state === "grant-refused")
                add("relay-state", "fail", `relay ${relay} refused this host's Nexus grant since ${st.at}: ${st.detail}; relay mail is paused${held}`, st.fix);
            else if (st?.state === "unreachable")
                add("relay-state", "warn", `relay ${relay}: ${st.detail} since ${st.at}${held}`, "the daemon retries every pass");
            else if (st?.state === "ok" && st.enc_ad_exp === null)
                add("relay-state", "warn", `relay ${relay} runs an agentmbx too old to store expiring encryption ads: peers on this version cannot seal relay mail for this host unless they learned its key on the LAN`, "upgrade the relay");
            else if (st?.state === "ok" && st.enc_ad_exp)
                add("relay-enc-ad", "info", `this host's encryption key ad at the relay is valid until ${st.enc_ad_exp} (republished daily)`);
            if (st?.state === "ok" && st.v1_stale)
                add("relay-v1-stale", "warn", `relay ${relay} still serves an old v1 encryption key for this host (${st.v1_stale}) and refuses v1 updates${st.v1_down ? ` (${st.v1_down})` : ""}: senders on 0.5.6 or older would seal relay mail for a key this host no longer holds (upgraded senders use the signed v2 ad)`, "ask the relay operator to drop this host's v1 enc-key ad or accept v1 updates again; upgrade older peers");
            for (const r of db.prepare("SELECT k, v FROM kv WHERE k LIKE 'relay-enc-rejected:%'").all()) {
                const host = r.k.slice("relay-enc-rejected:".length), waiting = n("SELECT COUNT(*) c FROM outbox WHERE host=?", host);
                let reason = "";
                try {
                    reason = String(JSON.parse(r.v).reason ?? "");
                }
                catch { /* shown without a reason */ }
                if (waiting && reason.startsWith(ROLLBACK_REASON))
                    add({ id: "relay-enc-rejected", subject: host }, "warn", `${waiting} message(s) for ${host} wait: the relay served an older encryption key ad for it than one already accepted, a possible replay of a retired key (${reason}); nothing is sealed for the older key`, `it clears when the relay serves ${host}'s current ad (republished daily) or ${host} is reachable on the LAN; if it persists, the relay is replaying old ads`);
                else if (waiting)
                    add({ id: "relay-enc-rejected", subject: host }, "warn", `${waiting} message(s) for ${host} wait: the relay offers no valid encryption key ad for it (${reason}), and nothing is sealed for an unverified key`, `${host} must run a current agentmbx with this relay configured, or reach this host on the LAN once (its key is then pinned)`);
            }
            const waiting = n("SELECT COUNT(*) c FROM relay_sent WHERE relay=? AND state='relay-accepted'", relay);
            if (waiting)
                add("relay-awaiting-receipt", "info", `${waiting} message(s) accepted by the relay, waiting for the recipient host's delivery receipt`);
            const repush = n("SELECT COUNT(*) c FROM relay_sent WHERE relay=? AND state='repush'", relay);
            if (repush)
                add("relay-repush", "info", `${repush} message(s) to push again after a relay restore (kept until the relay accepts them, a delivery receipt or their deadline)`);
            const expired = n("SELECT COUNT(*) c FROM relay_sent WHERE relay=? AND state='expired'", relay);
            if (expired)
                add("relay-expired", "warn", `${expired} relay message(s) expired undelivered: the recipient host never collected them (their senders were alerted)`);
            const rejected = n("SELECT COUNT(*) c FROM relay_sent WHERE relay=? AND state='rejected'", relay);
            if (rejected)
                add("relay-rejected", "warn", `${rejected} message(s) waiting for a re-push after a relay restore were rejected by the recipient host over the LAN (their senders were alerted)`);
            const unconfirmed = n("SELECT COUNT(*) c FROM relay_sent WHERE relay=? AND state='unconfirmed'", relay);
            if (unconfirmed)
                add("relay-unconfirmed", "warn", `${unconfirmed} relay delivery(ies) never confirmed by the recipient host (their senders were alerted)`);
            const rotFail = db.prepare("SELECT at, detail FROM audit WHERE event='relay.rotate_failed' ORDER BY at DESC LIMIT 1").get();
            const rotDone = Number(node.store.get(`relay-rotations:${relay}`) ?? 0);
            if (rotFail && rotDone < rotationLog(node.home).records.length)
                add("relay-rotation", "warn", `the relay has not taken this host's key rotation yet (last try ${rotFail.at}: ${rotFail.detail})`, "the daemon retries every pass; check the relay is reachable and runs a v2 relay");
            const quarantined = n("SELECT COUNT(*) c FROM relay_quarantine WHERE relay=?", relay);
            if (quarantined)
                add("relay-quarantine", "warn", `${quarantined} relay item(s) this host could not accept are in quarantine`, "agentmbx relay quarantine", ["agentmbx", "relay", "quarantine"]);
        }
        node.close();
    }
    return out;
}
export const failed = (checks) => checks.some((c) => c.level === "fail");
/** agentmbx.doctor/v1 (T803, ADR-100 2.1): the machine contract of `doctor --json`, stable across 0.5.x. Fields are only
 *  ever added. `status` is the worst severity; info counts as ok. Exit code: 0 ok, 1 any fail, 2 worst is warn. */
export const DOCTOR_SCHEMA = "agentmbx.doctor/v1";
export const doctorStatus = (checks) => checks.some((c) => c.level === "fail") ? "fail" : checks.some((c) => c.level === "warn") ? "warn" : "ok";
export const doctorExitCode = (status) => status === "fail" ? 1 : status === "warn" ? 2 : 0;
export function doctorJson(checks, host) {
    return { schema: DOCTOR_SCHEMA, version: version(), host, status: doctorStatus(checks),
        checks: checks.map((c) => ({ id: c.id, ...(c.subject !== undefined ? { subject: c.subject } : {}), severity: c.level, label: c.label, ...(c.fix ? { fix: c.fix } : {}), ...(c.fix && c.fixArgv ? { fix_command: c.fixArgv } : {}) })) };
}
/** This host's mailbox name from config.json, without opening the store (a locked store must not hide it). */
export function configuredHost(mbxHome) {
    try {
        const h = JSON.parse(readFileSync(join(mbxHome, "config.json"), "utf8")).host;
        return typeof h === "string" ? h : null;
    }
    catch {
        return null;
    }
}
export function harnessStates(ctx) {
    const out = {};
    for (const d of detect(ctx)) {
        const es = edits(ctx, d.cli).filter((e) => e.kind === "mcp" || e.kind === "hooks" || e.kind === "sidebar");
        const all = (kind) => { const k = es.filter((e) => e.kind === kind); return k.length > 0 && k.every(wired); };
        const mcp = all("mcp"), hooks = all("hooks");
        // current: everything setup would write is in place for THIS install: wiring, the MCP command's version, the hook
        // interpreter, and for Claude the loaded plugin cache.
        const current = es.length > 0 && es.every(wired) && mcpCommandChecks(ctx, d.cli).length === 0 && !interpreterDrift(ctx, d.cli)
            && (d.cli !== "claude" || installedClaudePluginVersion(ctx.home) === version());
        out[d.cli] = { detected: d.found, mcp_registered: mcp, hooks_installed: hooks, current };
    }
    return out;
}
/** The install a path runs: an npm/dev entry resolves to its package root, a binary to itself. Null when unreadable. */
function installOf(path) {
    let real;
    try {
        real = realpathSync(path);
    }
    catch {
        return null;
    }
    const launcher = readLauncherTarget(real); // the T728 launcher runs another file: judge that one
    if (launcher)
        return installOf("sea" in launcher ? launcher.sea : launcher.entry);
    if (!/\.(c|m)?js$/.test(real))
        return { root: real, version: null }; // a single binary: its version is not read without running it
    const root = dirname(dirname(real));
    return { root, version: packageVersionAt(root) };
}
/** T804: every other agentmbx install reachable on PATH or in a known global location (install.sh's ~/.local/bin,
 *  npm's bin beside node, Homebrew and /usr/local), deduplicated, excluding this one. Nothing is executed. */
export function otherInstalls(opts = {}) {
    const home = opts.home ?? homedir();
    const self = installOf(opts.self ?? entryPath())?.root ?? null;
    const dirs = [...(opts.pathEnv ?? process.env.PATH ?? "").split(delimiter).filter(Boolean),
        join(home, ".local/bin"), dirname(process.execPath), "/usr/local/bin", "/opt/homebrew/bin", ...(opts.extraDirs ?? [])];
    const seen = new Set(self ? [self] : []), out = [];
    for (const dir of dirs) {
        const path = join(dir, "agentmbx");
        if (path === launcherPath(home) || !executableFile(path))
            continue;
        const it = installOf(path);
        if (!it || seen.has(it.root))
            continue;
        seen.add(it.root);
        out.push({ path, version: it.version });
    }
    return out;
}
/** agentmbx.version/v1 (T804, ADR-100 2.2). Bounded and read-only: the daemon is observed over HTTP, never started. */
export const VERSION_SCHEMA = "agentmbx.version/v1";
export function versionJson(ctx, mbxHome, daemon) {
    return { schema: VERSION_SCHEMA, version: version(), protocol: String(ENVELOPE_VERSION), install_kind: installKind(), bin: entryPath(),
        node: process.versions.node, platform: `${process.platform}-${process.arch}`, daemon, store: storeVersion(mbxHome),
        harnesses: harnessStates(ctx), other_installs: otherInstalls({ home: ctx.home }) };
}
/** The store's layout version (PRAGMA user_version), read-only and without opening an MbxNode: no migration, no daemon.
 *  Null when the store does not exist, or stays locked past doctor's bounded store wait. */
export function storeVersion(mbxHome) {
    const path = join(mbxHome, "mbx.db");
    if (!existsSync(path))
        return { path, schema_version: null };
    let db = null;
    try {
        db = new DatabaseSync(path, { readOnly: true, timeout: DOCTOR_STORE_WAIT_MS });
        const v = db.prepare("PRAGMA user_version").get().user_version;
        return { path, schema_version: Number.isSafeInteger(v) ? v : null };
    }
    catch {
        return { path, schema_version: null };
    }
    finally {
        try {
            db?.close();
        }
        catch { /* already closed */ }
    }
}
/** The pid listening on the daemon port (lsof, bounded). Null when it cannot be told. */
export function listenerPid(port) {
    try {
        const r = spawnSync(LSOF, ["-nP", "-t", `-iTCP:${port}`, "-sTCP:LISTEN"], { encoding: "utf8", timeout: 1500 });
        const pid = Number((r.stdout ?? "").split("\n")[0]);
        return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
    }
    catch {
        return null;
    }
}
export function formatChecks(checks) {
    const mark = { ok: "✔", fail: "✗", warn: "!", info: "·" };
    return checks.map((c) => `${mark[c.level]} ${c.label}${c.fix ? `\n    fix: ${c.fix}` : ""}`).join("\n");
}
/** The first word of a POSIX shell command line, unquoted: setup writes paths with shJoin (single quotes, `'\\''` for a
 *  quote); a hand-written command may use double quotes or a bare word. Null when the word is unterminated. */
export function firstShellWord(line) {
    let out = "", i = 0;
    while (i < line.length && line[i] === " ")
        i++;
    if (i >= line.length)
        return null;
    while (i < line.length && line[i] !== " ") {
        const c = line[i];
        if (c === "'") {
            const end = line.indexOf("'", i + 1);
            if (end < 0)
                return null;
            out += line.slice(i + 1, end);
            i = end + 1;
        }
        else if (c === '"') {
            let j = i + 1;
            for (; j < line.length && line[j] !== '"'; j++) {
                if (line[j] === "\\" && j + 1 < line.length)
                    j++;
                out += line[j];
            }
            if (j >= line.length)
                return null;
            i = j + 1;
        }
        else if (c === "\\" && i + 1 < line.length) {
            out += line[i + 1];
            i += 2;
        }
        else {
            out += c;
            i++;
        }
    }
    return out;
}
