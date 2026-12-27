// T1060: the daemon's minute sweeps run one per event-loop turn.
import { test } from "node:test";
import assert from "node:assert/strict";
import { inTurns } from "../src/daemon-guard.ts";

test("T1060: other work runs between a pass's steps; a failing step ends only itself; passes never overlap", async () => {
  const log: string[] = [];
  const pass = inTurns([() => { log.push("a"); setImmediate(() => log.push("request")); }, () => { log.push("b"); throw new Error("busy"); }, () => { log.push("c"); }]);
  const first = pass();
  await pass(); // still running: returns at once and runs nothing
  await first;
  assert.deepEqual(log.filter((x) => x !== "request"), ["a", "b", "c"]);
  assert.ok(log.indexOf("request") < log.indexOf("c"), log.join(","));
  await pass();
  assert.equal(log.filter((x) => x === "a").length, 2, "the next pass runs again");
});
