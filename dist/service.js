import { createRequire } from "node:module";
// Background service install: a launchd agent on macOS, a systemd --user unit on Linux.
// On macOS the daemon is started through AgentMBX.app/Contents/MacOS/agentmbx-daemon (which exec()s Node) and the
// plist names the app in AssociatedBundleIdentifiers, so Login Items / the "Background Items Added" alert can show
// AgentMBX instead of "node". Without the app bundle the plist falls back to running Node directly.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sharedKeyRefusal } from "./host-copy.js";
import { activeLauncher, stableNodePath } from "./launcher.js";
import { compareSemver, downloadAsset, fetchManifest, serviceLabel, updateBase } from "./update.js";
import { version } from "./version.js";
export const APP_BUNDLE_ID = "com.agentmbx.app";
export const APP_NAME = "AgentMBX.app";
export { serviceLabel };
/** Installed app location (per user, no admin rights needed). */
export const installedAppPath = (home = homedir()) => join(home, "Applications", APP_NAME);
/** Where a freshly built or packaged AgentMBX.app can be found, in order of preference. */
export function appSourceCandidates(pkgRoot = packageRoot(), env = process.env) {
    return [env.MBX_APP_BUNDLE, join(pkgRoot, "build", APP_NAME), join(pkgRoot, "macos", APP_NAME)].filter((p) => !!p);
}
export function packageRoot() { return resolve(dirname(fileURLToPath(import.meta.url)), ".."); }
const isApp = (p) => existsSync(join(p, "Contents/MacOS/agentmbx-notify")) && existsSync(join(p, "Contents/MacOS/agentmbx-daemon"));
export function findAppSource(pkgRoot = packageRoot(), env = process.env) {
    return appSourceCandidates(pkgRoot, env).find(isApp) ?? null;
}
/**
 * Copy the app bundle into ~/Applications (ditto keeps the code signature intact) and register it with
 * LaunchServices. Returns the installed path, or null when no bundle is available.
 */
/** True when the app's auth helper is signed with a certificate (a stable identity), not ad-hoc (cdhash only). */
export function stablySigned(app) {
    try {
        const out = execFileSync("/usr/bin/codesign", ["-d", "-r-", join(app, "Contents/MacOS/agentmbx-auth")], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
        return /certificate/.test(out);
    }
    catch (e) {
        return /certificate/.test(String(e.stderr ?? ""));
    }
}
export function installAppBundle(opts = {}) {
    const dst = installedAppPath(opts.home);
    const src = findAppSource(opts.pkgRoot, opts.env);
    const signed = opts.signed ?? stablySigned;
    // never trade a stably signed installed app for an ad-hoc local build: the Keychain would stop trusting the owner-key
    // helper. An explicit MBX_APP_BUNDLE still wins.
    const keep = !!src && !(opts.env ?? process.env).MBX_APP_BUNDLE && isApp(dst) && signed(dst) && !signed(src);
    if (keep)
        console.log(`app: keeping the stably signed ${dst} (the local build at ${src} is ad-hoc signed)`);
    if (src && !keep && resolve(src) !== resolve(dst)) {
        mkdirSync(dirname(dst), { recursive: true });
        rmSync(dst, { recursive: true, force: true });
        (opts.copy ?? ((s, d) => execFileSync("/usr/bin/ditto", [s, d])))(src, dst);
        try {
            execFileSync(LSREGISTER, ["-f", dst], { stdio: "ignore" });
        }
        catch { /* registration also happens lazily */ }
    }
    return isApp(dst) ? dst : null;
}
const LSREGISTER = "/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister";
export const RELEASE_DOWNLOAD = "https://github.com/kryptobaseddev/agentmbx/releases/download";
/** CFBundleShortVersionString of an app bundle, or null when it is missing or unreadable. */
export function appVersion(app) {
    try {
        return /<key>CFBundleShortVersionString<\/key>\s*<string>([^<]+)<\/string>/.exec(readFileSync(join(app, "Contents/Info.plist"), "utf8"))?.[1].trim() ?? null;
    }
    catch {
        return null;
    }
}
/** Doctor (T832): a warning when the installed app (and its Touch ID helper) is older than this CLI, else null. */
export function appVersionWarning(home = homedir(), cur = version()) {
    const have = appVersion(installedAppPath(home));
    try {
        return have && compareSemver(have, cur) < 0 ? `AgentMBX.app ${have} is older than the CLI ${cur} (its Touch ID helper may refuse new owner records)` : null;
    }
    catch {
        return null;
    }
}
const run = (file, args) => execFileSync(file, args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
/**
 * T832: npm updates the CLI but not ~/Applications/AgentMBX.app. When the installed app is missing or older than
 * this CLI, install the signed release's macos-app asset: the manifest signature, sha256 and size must verify,
 * `codesign --verify --strict` must pass, and a stably signed installed app is only replaced by one with the same
 * agentmbx-auth designated requirement (the Keychain trusts the owner-key helper by it). Never throws: any failure
 * leaves the installed app untouched and comes back as ok=false.
 */
export async function refreshAppBundle(opts = {}) {
    const dst = installedAppPath(opts.home), cur = opts.current ?? version(), exec = opts.exec ?? run;
    const have = appVersion(dst);
    try {
        if (have && isApp(dst) && compareSemver(have, cur) >= 0)
            return { ok: true, line: `app: ${dst} ${have} is current` };
    }
    catch { /* unparseable version: refresh */ }
    const base = opts.base ?? (process.env.MBX_UPDATE_URL ? updateBase() : `${RELEASE_DOWNLOAD}/v${cur}`);
    const dr = (app) => { try {
        return /designated => (.+)/.exec(exec("/usr/bin/codesign", ["-d", "-r-", join(app, "Contents/MacOS/agentmbx-auth")]))?.[1].trim() ?? null;
    }
    catch {
        return null;
    } };
    let tmp = null;
    try {
        const manifest = await fetchManifest({ base, publicKey: opts.publicKey });
        if (compareSemver(manifest.version, cur) !== 0)
            throw new Error(`the release manifest is for ${manifest.version}, not ${cur}`);
        const asset = manifest.assets["macos-app"];
        if (!asset)
            throw new Error(`release ${cur} has no macos-app asset`);
        tmp = mkdtempSync(join(tmpdir(), "agentmbx-app-"));
        const zip = await downloadAsset(asset, tmp, base);
        exec("/usr/bin/ditto", ["-x", "-k", zip, join(tmp, "x")]);
        const app = join(tmp, "x", APP_NAME);
        if (!isApp(app))
            throw new Error(`${asset.file} does not contain ${APP_NAME}`);
        try {
            exec("/usr/bin/codesign", ["--verify", "--strict", app]);
        }
        catch (e) {
            throw new Error(`codesign --verify --strict failed for the downloaded app (${String(e.stderr || e.message).trim().split("\n")[0]})`);
        }
        const oldReq = isApp(dst) ? dr(dst) : null;
        if (oldReq && /certificate/.test(oldReq) && dr(app) !== oldReq)
            throw new Error(`the downloaded agentmbx-auth is signed differently (${dr(app) ?? "unsigned"}) from the installed one (${oldReq}); keeping the installed app so the Keychain keeps trusting it`);
        // stage next to the target, then two renames: a failure at any point leaves the installed app in place
        const staged = `${dst}.new-${process.pid}`, old = `${dst}.old-${process.pid}`;
        mkdirSync(dirname(dst), { recursive: true });
        rmSync(staged, { recursive: true, force: true });
        exec("/usr/bin/ditto", [app, staged]);
        if (existsSync(dst))
            renameSync(dst, old);
        try {
            renameSync(staged, dst);
        }
        catch (e) {
            if (existsSync(old))
                renameSync(old, dst);
            rmSync(staged, { recursive: true, force: true });
            throw e;
        }
        rmSync(old, { recursive: true, force: true });
        try {
            exec(LSREGISTER, ["-f", dst]);
        }
        catch { /* registration also happens lazily */ }
        return { ok: true, line: `app: installed ${APP_NAME} ${cur} from the signed release${have ? ` (was ${have})` : ""}` };
    }
    catch (e) {
        return { ok: false, line: `app: warning: could not refresh ${dst}${have ? ` (${have})` : ""} to ${cur}: ${e.message}; the installed app is unchanged` };
    }
    finally {
        if (tmp)
            rmSync(tmp, { recursive: true, force: true });
    }
}
/** The account's real home from the user database (null when unknown). */
export function accountHome() {
    try {
        return execFileSync("/usr/bin/id", ["-P"], { encoding: "utf8" }).split(":")[8] || null;
    }
    catch {
        return null;
    }
}
const xml = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
export function launchdPlist(o) {
    const args = [...(o.app ? [join(o.app, "Contents/MacOS/agentmbx-daemon")] : []), o.nodeBin, ...(o.bin ? [o.bin] : []), "daemon"];
    const log = join(o.mbxHome, "daemon.log");
    return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
  <key>Label</key><string>${xml(o.label)}</string>
  <key>ProgramArguments</key><array>${args.map((a) => `<string>${xml(a)}</string>`).join("")}</array>
${o.app ? `  <key>AssociatedBundleIdentifiers</key><array><string>${APP_BUNDLE_ID}</string></array>\n` : ""}\
  <key>EnvironmentVariables</key><dict><key>MBX_HOME</key><string>${xml(o.mbxHome)}</string><key>PATH</key><string>${xml(o.path)}</string></dict>
  <key>RunAtLoad</key><true/><key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>${xml(log)}</string><key>StandardErrorPath</key><string>${xml(log)}</string>
</dict></plist>
`;
}
export function systemdUnit(o) {
    return `[Unit]\nDescription=AgentMBX daemon\n\n[Service]\nEnvironment=MBX_HOME=${o.mbxHome}\nExecStart=${[o.nodeBin, o.bin, "daemon"].filter(Boolean).join(" ")}\nRestart=always\n\n[Install]\nWantedBy=default.target\n`;
}
/** The daemon's PATH (T729): system Node first, so anything it spawns via `env node` never resolves a
 *  version manager's Node; mise shims stay last so CLIs installed only there still resolve for wakes. */
export function servicePathEnv(home = homedir()) {
    return [join(home, ".local/bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", join(home, ".opencode/bin"), join(home, ".local/share/mise/shims")].join(":");
}
/** Whether a daemon bound to this address can be reached from this computer only. */
export const listensLocally = (bind) => /^(127\.|::1$|localhost$)/.test(bind);
export const listenText = (bind, port) => `${listensLocally(bind) ? "this computer only" : "the local network"} (${bind}:${port})`;
/** Linux without a systemd user session (a container, another init system): there is nothing to install the service into. */
export class NoUserServiceManager extends Error {
}
export function installService(mbxHome) {
    const shared = sharedKeyRefusal(mbxHome);
    if (shared)
        throw new Error(shared);
    // a HOME that isn't the account's real home (tests, sandboxes) must never replace the real background job
    const realHome = accountHome();
    if (process.platform === "darwin" && realHome && resolve(homedir()) !== resolve(realHome) && !process.env.MBX_SERVICE_LABEL)
        throw new Error(`HOME (${homedir()}) is not this account's home (${realHome}); set MBX_SERVICE_LABEL to install a separate test job`);
    // standalone (SEA) binary: the service runs the binary itself; npm/dev: a stable node + the script
    let sea = false;
    try {
        sea = createRequire(import.meta.url)("node:sea").isSea();
    }
    catch { /* older node */ }
    // T728: the service runs the agentmbx launcher, so a Node upgrade or reinstall never leaves it pointing at a deleted path.
    const launcher = activeLauncher();
    const bin = launcher || sea ? "" : realpathSync(process.argv[1]);
    const nodeBin = launcher ?? (sea ? realpathSync(process.execPath) : stableNodePath());
    const home = homedir();
    if (process.platform === "darwin") {
        const label = serviceLabel();
        const app = installAppBundle();
        const plist = join(home, "Library/LaunchAgents", `${label}.plist`);
        mkdirSync(dirname(plist), { recursive: true });
        writeFileSync(plist, launchdPlist({ label, nodeBin, bin, mbxHome, path: servicePathEnv(home), app }));
        const target = `gui/${process.getuid()}`;
        try {
            execFileSync("launchctl", ["bootout", `${target}/${label}`], { stdio: "ignore" });
        }
        catch { /* not loaded */ }
        // bootout returns before the old job is gone; bootstrapping too early fails with "5: Input/output error"
        const loaded = () => { try {
            execFileSync("launchctl", ["print", `${target}/${label}`], { stdio: "ignore" });
            return true;
        }
        catch {
            return false;
        } };
        const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
        for (let i = 0; i < 50 && loaded(); i++)
            sleep(100);
        for (let attempt = 1;; attempt++) {
            try {
                execFileSync("launchctl", ["bootstrap", target, plist], { stdio: ["ignore", "ignore", "pipe"] });
                break;
            }
            catch (e) {
                if (attempt >= 5 || loaded()) {
                    if (loaded())
                        break;
                    throw e;
                }
                sleep(500 * attempt);
            }
        }
        console.log(`installed ${plist}; log: ${join(mbxHome, "daemon.log")}`);
        console.log(app ? `app: ${app} (branded notifications; Login Items shows AgentMBX)`
            : "app: AgentMBX.app not found, so notifications use osascript. Build it with scripts/build-macos-app.sh and re-run 'agentmbx daemon install'.");
        return;
    }
    try {
        run("systemctl", ["--user", "show-environment"]);
    }
    catch {
        throw new NoUserServiceManager("this computer has no systemd user session, so no background service was installed");
    }
    const unit = join(home, ".config/systemd/user/agentmbx.service");
    mkdirSync(dirname(unit), { recursive: true });
    writeFileSync(unit, systemdUnit({ nodeBin, bin, mbxHome }));
    execFileSync("systemctl", ["--user", "daemon-reload"]);
    execFileSync("systemctl", ["--user", "enable", "--now", "agentmbx.service"]);
    console.log(`installed ${unit}; it runs while you are signed in (on a server, to keep it running: loginctl enable-linger)`);
}
export function uninstallService() {
    if (process.platform === "darwin") {
        const label = serviceLabel();
        try {
            execFileSync("launchctl", ["bootout", `gui/${process.getuid()}/${label}`], { stdio: "ignore" });
        }
        catch { /* not loaded */ }
        // removing the plist also drops the entry from System Settings > Login Items
        rmSync(join(homedir(), "Library/LaunchAgents", `${label}.plist`), { force: true });
        console.log(`stopped and removed ${label}`);
        return;
    }
    execFileSync("systemctl", ["--user", "disable", "--now", "agentmbx.service"]);
    console.log("stopped");
}
