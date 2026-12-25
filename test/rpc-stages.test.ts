import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { stage, stagesStart, stagesTake } from "../src/rpc-stages.ts";

test("T958: stage timing is off without MBX_RPC_STAGES=1, and on it charges each lap to its stage", () => {
  if (process.env.MBX_RPC_STAGES !== "1") {
    stagesStart(); stage("a");
    assert.equal(stagesTake(), undefined, "off: nothing is timed");
  }
  const url = new URL("../src/rpc-stages.ts", import.meta.url).href;
  const r = spawnSync(process.execPath, ["--input-type=module", "-e", `const s = await import(${JSON.stringify(url)});
s.stagesStart(); s.stage("a"); const t = performance.now(); while (performance.now() - t < 5); s.stage("b"); s.stage("b");
const x = s.stagesTake(); process.stdout.write(JSON.stringify({ x, after: s.stagesTake() ?? null }));`], { env: { ...process.env, MBX_RPC_STAGES: "1" }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  const { x, after } = JSON.parse(r.stdout) as { x: Record<string, number>; after: unknown };
  assert.deepEqual(Object.keys(x), ["a", "b"]);
  assert.ok(x.b! >= 4, "the wait is charged to the stage marked after it");
  assert.equal(after, null, "take stops timing");
});
