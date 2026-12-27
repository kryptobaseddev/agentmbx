// T1119: a release that finishes after a newer one never becomes npm latest or GitHub Latest.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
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
