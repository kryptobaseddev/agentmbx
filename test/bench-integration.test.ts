// T942: the integration benchmark's percentiles are nearest-rank over the timed samples.
import { test } from "node:test";
import assert from "node:assert/strict";
import { stats } from "../bench/integration.ts";

test("bench stats: nearest-rank p50, p95 and max", () => {
  const xs = Array.from({ length: 30 }, (_, i) => 30 - i); // 30..1, unsorted on purpose
  assert.deepEqual(stats(xs), { n: 30, p50: 15, p95: 29, p99: 30, max: 30 });
  assert.deepEqual(stats([7]), { n: 1, p50: 7, p95: 7, p99: 7, max: 7 });
});
