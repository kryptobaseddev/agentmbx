/** ms each housekeeping delete batch "takes" on the virtual clock; 0 when the hook is off. */
export declare function testBatchMs(): number;
/** Called after each housekeeping delete batch (wakes or audit). Does nothing unless the hook is on. */
export declare function noteHousekeepingBatch(): void;
/** Called after each retention delete batch that pruned at least one message. Does nothing unless the hook is on. */
export declare function noteRetentionBatch(): void;
/** Default budget clock of housekeep() and pruneBatched(). */
export declare function budgetClock(): number;
/** Clock the maintenance command uses to measure how much of --budget-ms housekeeping used. */
export declare function passClock(): number;
