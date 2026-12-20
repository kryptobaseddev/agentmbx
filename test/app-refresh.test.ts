// T832: setup refreshes a stale AgentMBX.app from the signed release. A local manifest server and fake ditto/codesign;
// every app lives under a temp HOME, never the real ~/Applications.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server } from "node:http";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { execFileSync } from "node:child_process";
import { generateKeyPair, signData } from "../src/crypto.ts";
import { appVersion, appVersionWarning, installedAppPath, refreshAppBundle, type Run } from "../src/service.ts";

const key = generateKeyPair();
const CUR = "1.2.3", STABLE = 'identifier "com.agentmbx.auth" and certificate root = H"6141d8ebaf79d66081668cbbee2b87cba605d91e"';
const zip = Buffer.from("not really a zip: the fake ditto builds the app");
const files = new Map<string, Buffer>();
let server: Server, base = "", hits = 0;

function serve(assets: Record<string, unknown>) {
  const m = Buffer.from(JSON.stringify({ name: "agentmbx", version: CUR, released_at: "2026-12-17T00:00:00Z", assets }));
  files.set("/manifest.json", m); files.set("/manifest.json.sig", Buffer.from(signData(key.privateKey, m)));
}
const goodAsset = () => ({ file: "AgentMBX-macos.zip", sha256: createHash("sha256").update(zip).digest("hex"), size: zip.length });

before(async () => {
  files.set("/AgentMBX-macos.zip", zip);
  server = createServer((req, res) => { hits++; const f = files.get(req.url ?? ""); if (!f) { res.statusCode = 404; return res.end(); } res.end(f); });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => server.close());

function makeApp(dir: string, version: string) {
  mkdirSync(join(dir, "Contents/MacOS"), { recursive: true });
  writeFileSync(join(dir, "Contents/Info.plist"), `<plist><dict><key>CFBundleShortVersionString</key><string>${version}</string></dict></plist>`);
  for (const f of ["agentmbx-notify", "agentmbx-daemon", "agentmbx-auth"]) writeFileSync(join(dir, "Contents/MacOS", f), "");
}

function fixture(o: { installed?: string; newReq?: string; badSignature?: boolean } = {}) {
  const home = mkdtempSync(join(tmpdir(), "mbx-app-refresh-")), calls: string[][] = [];
  if (o.installed) makeApp(installedAppPath(home), o.installed);
  const exec: Run = (file, args) => {
    calls.push([file, ...args]);
    if (file === "/usr/bin/ditto" && args[0] === "-x") { makeApp(join(args[3], "AgentMBX.app"), CUR); return ""; }
    if (file === "/usr/bin/ditto") { cpSync(args[0], args[1], { recursive: true }); return ""; }
    if (file === "/usr/bin/codesign" && args[0] === "--verify") {
      if (o.badSignature) throw Object.assign(new Error("codesign failed"), { stderr: "a sealed resource is missing or invalid" });
      return "";
    }
    if (file === "/usr/bin/codesign") return `designated => ${args[2].startsWith(home) ? STABLE : o.newReq ?? STABLE}\n`;
    return "";
  };
  return { home, calls, exec, cleanup: () => rmSync(home, { recursive: true, force: true }) };
}
const leftovers = (home: string) => readdirSync(join(home, "Applications")).filter((f) => f !== "AgentMBX.app");

test("up to date: no download, nothing touched", async () => {
  serve({ "macos-app": goodAsset() }); hits = 0;
  const f = fixture({ installed: CUR });
  const r = await refreshAppBundle({ home: f.home, current: CUR, base, publicKey: key.publicKey, exec: f.exec });
  assert.equal(r.ok, true); assert.match(r.line, /is current/);
  assert.equal(hits, 0); assert.equal(f.calls.length, 0);
  assert.equal(appVersionWarning(f.home, CUR), null);
  f.cleanup();
});

test("stale app is replaced by the verified, same-signed release app", async () => {
  serve({ "macos-app": goodAsset() });
  const f = fixture({ installed: "0.5.1" });
  assert.match(appVersionWarning(f.home, CUR) ?? "", /0\.5\.1 is older than the CLI 1\.2\.3/);
  const r = await refreshAppBundle({ home: f.home, current: CUR, base, publicKey: key.publicKey, exec: f.exec });
  assert.equal(r.ok, true, r.line); assert.match(r.line, /installed AgentMBX\.app 1\.2\.3 .*was 0\.5\.1/);
  assert.equal(appVersion(installedAppPath(f.home)), CUR);
  assert.ok(f.calls.some((c) => c[0] === "/usr/bin/codesign" && c[1] === "--verify" && c[2] === "--strict"));
  assert.ok(f.calls.some((c) => c[0].endsWith("/lsregister")));
  assert.deepEqual(leftovers(f.home), []);
  assert.equal(appVersionWarning(f.home, CUR), null);
  f.cleanup();
});

test("missing app is installed", async () => {
  serve({ "macos-app": goodAsset() });
  const f = fixture();
  const r = await refreshAppBundle({ home: f.home, current: CUR, base, publicKey: key.publicKey, exec: f.exec });
  assert.equal(r.ok, true, r.line); assert.equal(appVersion(installedAppPath(f.home)), CUR);
  f.cleanup();
});

for (const [name, setup, opts, why] of [
  ["checksum mismatch", () => serve({ "macos-app": { ...goodAsset(), sha256: "0".repeat(64) } }), {}, /checksum mismatch/],
  ["signing mismatch (ad-hoc download over a stably signed app)", () => serve({ "macos-app": goodAsset() }), { newReq: 'cdhash H"0123"' }, /signed differently/],
  ["codesign --verify --strict failure", () => serve({ "macos-app": goodAsset() }), { badSignature: true }, /codesign --verify --strict failed/],
  ["no macos-app asset", () => serve({}), {}, /no macos-app asset/],
  ["bad manifest signature", () => { serve({ "macos-app": goodAsset() }); files.set("/manifest.json.sig", Buffer.from(signData(generateKeyPair().privateKey, files.get("/manifest.json")!))); }, {}, /signature is INVALID/],
] as const) test(`${name}: warning, installed app untouched`, async () => {
  setup();
  const f = fixture({ installed: "0.5.1", ...opts });
  const r = await refreshAppBundle({ home: f.home, current: CUR, base, publicKey: key.publicKey, exec: f.exec });
  assert.equal(r.ok, false); assert.match(r.line, /^app: warning: .*installed app is unchanged/); assert.match(r.line, why);
  assert.equal(appVersion(installedAppPath(f.home)), "0.5.1");
  assert.deepEqual(leftovers(f.home), []);
  f.cleanup();
});

test("offline: warning, installed app untouched", async () => {
  const f = fixture({ installed: "0.5.1" });
  const r = await refreshAppBundle({ home: f.home, current: CUR, base: "http://127.0.0.1:1", publicKey: key.publicKey, exec: f.exec });
  assert.equal(r.ok, false); assert.match(r.line, /cannot fetch/);
  assert.equal(appVersion(installedAppPath(f.home)), "0.5.1"); assert.equal(existsSync(installedAppPath(f.home)), true);
  f.cleanup();
});

test("T908: a release reuses the previous signed agentmbx-auth only while the helper source and build script are unchanged", () => {
  const repo = mkdtempSync(join(tmpdir(), "mbx-reuse-"));
  const git = (...a: string[]) => execFileSync("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@t", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...a], { encoding: "utf8" });
  const reuse = (tag: string) => execFileSync("bash", [join(process.cwd(), "scripts/reuse-auth-helper.sh"), tag], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  for (const f of ["macos/Auth/main.swift", "scripts/build-macos-app.sh", "src/cli.ts"]) { mkdirSync(dirname(join(repo, f)), { recursive: true }); writeFileSync(join(repo, f), "v1\n"); }
  git("add", "-A"); git("commit", "-qm", "v1"); git("tag", "v1.0.0");
  assert.equal(reuse(""), "", "no previous release: build fresh");
  assert.equal(reuse("v0.0.1"), "", "an unknown tag: build fresh");
  writeFileSync(join(repo, "src/cli.ts"), "v2\n"); git("commit", "-qam", "cli only");
  assert.equal(reuse("v1.0.0"), "v1.0.0", "only other code changed: reuse the signed helper");
  writeFileSync(join(repo, "scripts/build-macos-app.sh"), "v2\n"); git("commit", "-qam", "build script");
  assert.equal(reuse("v1.0.0"), "", "the build script changed: build fresh");
  git("tag", "v1.0.1"); writeFileSync(join(repo, "macos/Auth/main.swift"), "v2\n"); git("commit", "-qam", "helper");
  assert.equal(reuse("v1.0.1"), "", "the helper source changed: build fresh");
});
