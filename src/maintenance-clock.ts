// Budget clock for agentmbx maintenance, with a test hook that takes runner speed out of the budget tests.
//
// Test hook (test/prune-lock-time.test.ts): under AGENTMBX_DEV=1 (set only by npm test),
// MBX_TEST_MAINT_BATCH_MS=<n> turns the maintenance budget clocks into one virtual clock that starts at 0 and
// advances by n ms after every housekeeping delete batch
// and every retention delete batch that pruned a message. A pass then reaches its budget after a known number of
// batches, whether the runner is fast or loaded. Without the hook every clock here is the real one.

let virtual: number | undefined;

/** ms each housekeeping delete batch "takes" on the virtual clock; 0 when the hook is off. */
export function testBatchMs(): number {
  if (process.env.AGENTMBX_DEV !== "1") return 0;
  const raw = process.env.MBX_TEST_MAINT_BATCH_MS;
  if (raw === undefined || !/^\d+$/.test(raw)) return 0;
  return Number(raw);
}

function virtualNow(): number {
  virtual ??= 0;
  return virtual;
}

function advance(): void {
  const step = testBatchMs();
  if (step > 0) virtual = virtualNow() + step;
}

/** Called after each housekeeping delete batch (wakes or audit). Does nothing unless the hook is on. */
export function noteHousekeepingBatch(): void { advance(); }

/** Called after each retention delete batch that pruned at least one message. Does nothing unless the hook is on. */
export function noteRetentionBatch(): void { advance(); }

/** Default budget clock of housekeep() and pruneBatched(). */
export function budgetClock(): number {
  return testBatchMs() > 0 ? virtualNow() : Date.now();
}

/** Clock the maintenance command uses to measure how much of --budget-ms housekeeping used. */
export function passClock(): number {
  return testBatchMs() > 0 ? virtualNow() : performance.now();
}
