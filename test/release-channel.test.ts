// T1119: a release that finishes after a newer one never becomes npm latest or GitHub Latest.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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

for (const annotated of [true, false]) test(`T1124: the release build finds the previous tag when the version tag is ${annotated ? "annotated" : "lightweight"}`, (t) => {
  const fetchTags = readFileSync(join(root, ".github/workflows/release.yml"), "utf8").match(/^ *(git fetch .*--tags.*)$/m)![1]!;
  const dir = mkdtempSync(join(tmpdir(), "mbx-release-tag-")); t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = join(dir, "origin"), work = join(dir, "work");
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.invalid", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false", ...args],
    { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  git(dir, "init", "-q", origin); git(dir, "init", "-q", work);
  git(origin, "commit", "-q", "--allow-empty", "-m", "one"); git(origin, "tag", "v0.0.1");
  git(origin, "commit", "-q", "--allow-empty", "-m", "two"); git(origin, "tag", ...(annotated ? ["-a", "-m", "v0.0.2"] : []), "v0.0.2");
  // As actions/checkout does for a tag: one commit deep, with the tag pointing straight at the commit.
  git(work, "remote", "add", "origin", `file://${origin}`);
  git(work, "fetch", "-q", "--no-tags", "--depth=1", "origin", `+${git(origin, "rev-parse", "HEAD")}:refs/tags/v0.0.2`);
  git(work, "checkout", "-q", "refs/tags/v0.0.2");
  execFileSync("bash", ["-e", "-c", fetchTags], { cwd: work, stdio: "ignore" });
  assert.equal(git(work, "describe", "--tags", "--abbrev=0", "--match", "v*", "HEAD^"), "v0.0.1");
});
