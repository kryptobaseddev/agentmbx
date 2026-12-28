// T1119: a release that finishes after a newer one never becomes npm latest or GitHub Latest.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const root = join(import.meta.dirname, "..");
const channel = (tag: string, published: string[]) =>
  execFileSync(process.execPath, [join(root, "scripts/release-channel.mjs"), tag], { input: published.join("\n") + "\n", encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] }).trim();

test("T1119: an older release finishing late is superseded; the newest is latest; a prerelease is next", () => {
  assert.equal(channel("v0.5.118", ["v0.5.119", "v0.5.117"]), "superseded");
  assert.equal(channel("v0.5.119", ["v0.5.118", "v0.5.119"]), "latest", "itself does not supersede it");
  assert.equal(channel("v0.5.100", ["v0.5.99"]), "latest", "versions compare as numbers");
  assert.equal(channel("v1.0.0", ["v0.9.9"]), "latest");
  assert.equal(channel("v0.5.118", ["v0.6.0-rc.1", "junk"]), "latest", "only stable releases supersede");
  assert.equal(channel("v0.6.0-rc.1", ["v0.7.0"]), "next");
  assert.equal(channel("v0.1.0", []), "latest");
  assert.throws(() => channel("main", []));
});

test("T1119: the release workflow takes both channels from the script", () => {
  const yml = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
  assert.equal(yml.match(/node scripts\/release-channel\.mjs "\$GITHUB_REF_NAME"/g)?.length, 2);
  assert.match(yml, /gh release create .*--latest=/);
  assert.doesNotMatch(yml, /tag=latest;/);
  for (const group of ["release-github", "release-npm"]) assert.match(yml, new RegExp(`concurrency:\\n      group: ${group}\\n      queue: max\\n`), `${group}: tags publish one at a time and none is dropped`);
});

for (const annotated of [true, false]) test(`T1124: the release build reuses the last published helper, past a failed release, when its own tag is ${annotated ? "annotated" : "lightweight"}`, (t) => {
  const yml = readFileSync(join(root, ".github/workflows/release.yml"), "utf8");
  const step = yml.match(/- name: Reuse the previous release's signed agentmbx-auth[\s\S]*?run: \|\n((?: {10}.*\n)+)/)![1]!.replace(/^ {10}/gm, "");
  const dir = mkdtempSync(join(tmpdir(), "mbx-release-tag-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = join(dir, "origin"), work = join(dir, "work"), bin = join(dir, "bin"), out = join(dir, "env");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git(dir, "init", "-q", origin); git(dir, "init", "-q", work);
  mkdirSync(join(origin, "scripts")); copyFileSync(join(root, "scripts/reuse-auth-helper.sh"), join(origin, "scripts/reuse-auth-helper.sh"));
  git(origin, "add", "-A");
  const release = (tag: string, note: boolean) => { git(origin, "commit", "-q", "--allow-empty", "-m", tag); git(origin, "tag", ...(note ? ["-a", "-m", tag] : []), tag); };
  release("v0.0.9", false); release("v0.0.10", true); release("v0.0.11", annotated); // v0.0.10 was tagged, but its release failed
  // As actions/checkout does for a tag: one commit deep, with the tag pointing straight at the commit.
  git(work, "remote", "add", "origin", `file://${origin}`);
  git(work, "fetch", "-q", "--no-tags", "--depth=1", "origin", `+${git(origin, "rev-parse", "HEAD")}:refs/tags/v0.0.11`);
  git(work, "checkout", "-q", "refs/tags/v0.0.11");
  mkdirSync(bin); writeFileSync(out, "");
  writeFileSync(join(bin, "gh"), '#!/bin/sh\n[ "$3" = v0.0.9 ]\n', { mode: 0o755 }); // gh release download <tag>
  writeFileSync(join(bin, "ditto"), "#!/bin/sh\n", { mode: 0o755 });
  const log = execFileSync("bash", ["-e", "-c", step], { cwd: work, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, RUNNER_TEMP: dir, GITHUB_ENV: out } });
  assert.match(log, /reusing the agentmbx-auth of v0\.0\.9$/m);
  assert.match(readFileSync(out, "utf8"), /^MBX_REUSE_AUTH=.*agentmbx-auth$/m);
});
