// T957: bin/agentmbx.js turns node's compile cache on only in this user's own private cache directory.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const run = (xdg: string) => {
  const env: Record<string, string> = { ...process.env, XDG_CACHE_HOME: xdg } as Record<string, string>;
  delete env.NODE_COMPILE_CACHE; delete env.NODE_DISABLE_COMPILE_CACHE; delete env.AGENTMBX_DEV;
  execFileSync(process.execPath, [resolve("bin/agentmbx.js"), "--version"], { env, stdio: "ignore" });
};

test("T957: the compile cache is used only in a private directory this user owns", { skip: process.platform === "win32" }, (t) => {
  const root = mkdtempSync(join(tmpdir(), "mbx-ccache-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const ok = join(root, "ok");
  run(ok);
  assert.ok(readdirSync(join(ok, "agentmbx", "compile-cache")).length > 0, "a fresh private directory is created and used");

  // A symlink planted where the cache goes (another user's directory, say): the cache stays off and nothing lands in the target.
  const planted = join(root, "planted"), target = join(root, "target");
  mkdirSync(join(planted, "agentmbx"), { recursive: true }); mkdirSync(target);
  symlinkSync(target, join(planted, "agentmbx", "compile-cache"));
  run(planted);
  assert.deepEqual(readdirSync(target), [], "a symlinked cache directory is never used");

  // A group- or world-writable directory: someone else could write cache entries into it, so it is not used either.
  for (const mode of [0o770, 0o777]) {
    const open = join(root, `open-${mode.toString(8)}`), dir = join(open, "agentmbx", "compile-cache");
    mkdirSync(dir, { recursive: true }); chmodSync(dir, mode);
    run(open);
    assert.deepEqual(readdirSync(dir), [], `a ${mode.toString(8)} cache directory is never used`);
  }
});
