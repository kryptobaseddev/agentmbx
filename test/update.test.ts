// Signed self-update: manifest signature, fail-closed placeholder key, semver, and the checksum-verified download.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type { AddressInfo } from "node:net";
import { generateKeyPair, signData } from "../src/crypto.ts";
import { RELEASE_KEY_PLACEHOLDER, RELEASE_PUBLIC_KEY } from "../src/release-key.ts";
import { checkForUpdate, compareSemver, downloadAsset, fetchManifest, periodicUpdateCheck, platformKey, updateAvailable, UpdateError, verifyManifest, type Manifest } from "../src/update.ts";
import { version } from "../src/version.ts";

const key = generateKeyPair();
const other = generateKeyPair();
const asset = Buffer.from("#!/bin/sh\necho fake agentmbx 9.9.9\n");
const sha = createHash("sha256").update(asset).digest("hex");
const manifest: Manifest = { name: "agentmbx", version: "9.9.9", released_at: "2026-09-26T00:00:00Z",
  assets: { [platformKey()]: { file: `agentmbx-${platformKey()}`, sha256: sha, size: asset.length } } };
const files = new Map<string, Buffer>();
let server: Server; let base = "";
const publish = (m: string, sig: string) => { files.set("/manifest.json", Buffer.from(m)); files.set("/manifest.json.sig", Buffer.from(sig)); };

before(async () => {
  server = createServer((req, res) => { const f = files.get(req.url ?? ""); if (!f) { res.statusCode = 404; return res.end(); } res.end(f); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  files.set(`/${manifest.assets[platformKey()].file}`, asset);
});
after(() => server.close());

test("a correctly signed manifest is accepted and a newer version is reported", async () => {
  const m = JSON.stringify(manifest, null, 2) + "\n";
  publish(m, signData(key.privateKey, m) + "\n");
  const got = await fetchManifest({ base, publicKey: key.publicKey });
  assert.equal(got.version, "9.9.9");
  const c = await checkForUpdate({ base, publicKey: key.publicKey, current: "0.1.0" });
  assert.equal(c.newer, true); assert.equal(c.latest, "9.9.9"); assert.equal(c.asset?.sha256, sha);
  assert.equal((await checkForUpdate({ base, publicKey: key.publicKey, current: "9.9.9" })).newer, false);
});

test("a tampered manifest or a signature from another key is rejected", async () => {
  const m = JSON.stringify(manifest);
  const sig = signData(key.privateKey, m);
  publish(m.replace(sha, "0".repeat(64)), sig);
  await assert.rejects(fetchManifest({ base, publicKey: key.publicKey }), /signature is INVALID/);
  publish(m, signData(other.privateKey, m));
  await assert.rejects(fetchManifest({ base, publicKey: key.publicKey }), /signature is INVALID/);
  publish(m, "not a signature");
  await assert.rejects(fetchManifest({ base, publicKey: key.publicKey }), UpdateError);
  const wrongName = JSON.stringify({ ...manifest, name: "evil" });
  assert.throws(() => verifyManifest(Buffer.from(wrongName), signData(key.privateKey, wrongName), key.publicKey), /not for agentmbx/);
  const traversal = JSON.stringify({ ...manifest, assets: { x: { file: "../../etc/passwd", sha256: sha, size: 1 } } });
  assert.throws(() => verifyManifest(Buffer.from(traversal), signData(key.privateKey, traversal), key.publicKey), /malformed/);
});

test("the placeholder release key fails closed, before any network request", async () => {
  assert.notEqual(RELEASE_PUBLIC_KEY, RELEASE_KEY_PLACEHOLDER, "a real release key is pinned");
  assert.equal(Buffer.from(RELEASE_PUBLIC_KEY, "base64").length, 32);
  const m = JSON.stringify(manifest);
  assert.throws(() => verifyManifest(Buffer.from(m), signData(key.privateKey, m), RELEASE_KEY_PLACEHOLDER), /no release signing key pinned/);
  assert.throws(() => verifyManifest(Buffer.from(m), signData(key.privateKey, m)), /INVALID/, "a manifest signed by any other key is refused");
  await assert.rejects(fetchManifest({ base, publicKey: RELEASE_KEY_PLACEHOLDER }), /no release signing key pinned/);
});

test("semver comparison", () => {
  assert.equal(compareSemver("1.2.3", "1.2.3"), 0);
  assert.equal(compareSemver("v1.2.4", "1.2.3"), 1);
  assert.equal(compareSemver("1.10.0", "1.9.9"), 1);
  assert.equal(compareSemver("2.0.0", "10.0.0"), -1);
  assert.equal(compareSemver("1.0.0-rc.1", "1.0.0"), -1);
  assert.equal(compareSemver("1.0.0-rc.2", "1.0.0-rc.10"), -1);
  assert.equal(compareSemver("1.0.0-alpha", "1.0.0-alpha.1"), -1);
  assert.equal(compareSemver("1.0.0-beta", "1.0.0-alpha"), 1);
  assert.equal(compareSemver("1.0.0+build.5", "1.0.0"), 0);
  assert.throws(() => compareSemver("latest", "1.0.0"), UpdateError);
});

test("download verifies sha256 and size, and leaves nothing behind on mismatch", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mbx-upd-"));
  const a = manifest.assets[platformKey()];
  const tmp = await downloadAsset(a, dir, base);
  assert.deepEqual(readFileSync(tmp), asset);
  assert.equal(statSync(tmp).mode & 0o777, 0o755);
  const bad = mkdtempSync(join(tmpdir(), "mbx-upd-"));
  await assert.rejects(downloadAsset({ ...a, sha256: "a".repeat(64) }, bad, base), /checksum mismatch/);
  await assert.rejects(downloadAsset({ ...a, size: a.size + 1 }, bad, base), /size mismatch/);
  await assert.rejects(downloadAsset({ ...a, file: "../x" }, bad, base), /refusing asset name/);
  assert.deepEqual(readdirSync(bad), []);
  assert.ok(existsSync(tmp));
});

test("daemon check runs once per 24 h, notifies once per version, and feeds the status line", async () => {
  const m = JSON.stringify(manifest);
  publish(m, signData(key.privateKey, m));
  const kv = new Map<string, string>();
  const store = { get: (k: string) => kv.get(k), set: (k: string, v: string) => void kv.set(k, v) };
  const notes: string[] = [];
  const notify = async (_t: string, text: string) => { notes.push(text); };
  const t0 = Date.parse("2026-09-26T00:00:00Z");
  await periodicUpdateCheck(store, notify, { base, publicKey: key.publicKey, now: t0 });
  assert.equal(kv.get("update.latest"), "9.9.9"); assert.equal(notes.length, 1); assert.match(notes[0], /9\.9\.9/);
  kv.delete("update.latest");
  await periodicUpdateCheck(store, notify, { base, publicKey: key.publicKey, now: t0 + 3600_000 });
  assert.equal(kv.get("update.latest"), undefined, "skipped within 24 h");
  await periodicUpdateCheck(store, notify, { base, publicKey: key.publicKey, now: t0 + 25 * 3600_000 });
  assert.equal(kv.get("update.latest"), "9.9.9"); assert.equal(notes.length, 1, "same version is not announced twice");
  assert.equal(updateAvailable(store), "9.9.9");
  kv.set("update.latest", version());
  assert.equal(updateAvailable(store), null);
});

test("T883: a custom launchd update never kicks the default job or a different installation", async t => {
  const home = mkdtempSync(join(tmpdir(), "mbx-custom-job-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const dir = join(home, "Library/LaunchAgents"), label = "com.agentmbx.test", log = join(home, "calls");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(home, "launchctl"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$HOME/calls"\n', { mode: 0o755 });
  // Exercise the macOS path in a separate process on Linux CI too. Only the recorder is on its PATH.
  const restart = () => promisify(execFile)(process.execPath, ["--input-type=module", "-e", `
    import { restartDaemon } from "./src/update.ts";
    Object.defineProperty(process, "platform", { value: "darwin" });
    restartDaemon("/opt/agentmbx");
  `], { env: { HOME: home, PATH: home, MBX_SERVICE_LABEL: label } });
  writeFileSync(join(dir, "com.agentmbx.daemon.plist"), "<string>/opt/agentmbx</string>");
  const unit = join(dir, label + ".plist");
  writeFileSync(unit, "<string>/other/agentmbx</string>");
  await restart();
  assert.equal(existsSync(log), false);
  writeFileSync(unit, "<string>/opt/agentmbx</string>");
  await restart();
  assert.equal(readFileSync(log, "utf8").trim(), `kickstart -k gui/${process.getuid!()}/${label}`);
});

// Build the real SEA under a throwaway root. Only the test managers are on the CLI's PATH.
test("standalone CLI installs and removes its service, then checks and replaces only its own binary", async t => {
  const vars = process.config.variables;
  if ("single_executable_application" in vars && vars.single_executable_application === false)
    return t.skip("This Node build disables single executable applications");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "mbx-install-")));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const scripts = join(home, "scripts"), bin = join(home, "bin"), log = join(home, "calls");
  mkdirSync(scripts);
  mkdirSync(bin);
  for (const entry of ["package.json", "src", "skill", "node_modules"]) symlinkSync(resolve(entry), join(home, entry));
  copyFileSync(resolve("scripts/build-sea.mjs"), join(scripts, "build-sea.mjs"));
  const exec = promisify(execFile);
  await exec(process.execPath, ["scripts/build-sea.mjs"], {
    cwd: home, timeout: 120_000,
    env: { HOME: home, PATH: "/usr/bin:/bin", AGENTMBX_RELEASE_PUBKEY: key.publicKey, AGENTMBX_VERSION: "1.0.0" },
  });
  const binary = join(home, "build", `agentmbx-${platformKey()}`);
  assert.equal(realpathSync(binary), binary);
  for (const manager of ["launchctl", "systemctl"]) {
    writeFileSync(join(bin, manager), '#!/bin/sh\nprintf "%s %s\\n" "${0##*/}" "$*" >> "$HOME/calls"\n[ "$1" != print ]\n', { mode: 0o755 });
  }
  const label = `com.agentmbx.test.${process.pid}`, mailbox = join(home, "mail");
  const env = { HOME: home, PATH: bin, MBX_HOME: mailbox, MBX_SERVICE_LABEL: label,
    MBX_NO_DESKTOP: "1", MBX_NO_UPDATE_CHECK: "1", MBX_UPDATE_URL: base };
  const cli = (...args: string[]) => exec(binary, args, { cwd: home, env, timeout: 20_000 });
  await cli("init", "--host", "fixture");
  await cli("daemon", "install");
  const mac = process.platform === "darwin";
  const unit = join(home, mac ? `Library/LaunchAgents/${label}.plist` : ".config/systemd/user/agentmbx.service");
  const definition = readFileSync(unit, "utf8");
  assert.ok(definition.includes(binary));
  assert.ok(definition.includes(mailbox));
  assert.match(readFileSync(log, "utf8"), mac ? /launchctl bootstrap gui\// : /systemctl --user enable --now agentmbx\.service/);
  await cli("daemon", "uninstall");
  const stopped = readFileSync(log, "utf8").trim().split("\n").at(-1);
  assert.equal(stopped, mac ? `launchctl bootout gui/${process.getuid!()}/${label}` : "systemctl --user disable --now agentmbx.service");
  if (mac) assert.equal(existsSync(unit), false);
  if (mac) await cli("daemon", "install");

  const body = JSON.stringify(manifest);
  publish(body, signData(key.privateKey, body));
  const original = statSync(binary).ino;
  assert.match((await cli("update", "--check")).stdout, /update available: 9\.9\.9/);
  assert.equal(statSync(binary).ino, original);
  const url = `/${manifest.assets[platformKey()].file}`;
  files.set(url, Buffer.from("bad download"));
  try {
    await assert.rejects(cli("update", "--yes"), /checksum mismatch/);
    assert.equal(statSync(binary).ino, original);
    assert.match((await cli("version")).stdout, /1\.0\.0 \(sea,/);
  } finally { files.set(url, asset); }
  assert.match((await cli("update", "--yes")).stdout, /installed agentmbx 9\.9\.9/);
  assert.equal(readFileSync(log, "utf8").trim().split("\n").at(-1),
    mac ? `launchctl kickstart -k gui/${process.getuid!()}/${label}` : "systemctl --user restart agentmbx");
  assert.deepEqual(readFileSync(binary), asset);
  assert.equal((await cli("version")).stdout.trim(), "fake agentmbx 9.9.9");
});
