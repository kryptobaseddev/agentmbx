import type { IdentityLease, IdentityLeases } from "./identity-leases.ts";
import type { Store } from "./store.ts";
type Holder = Pick<IdentityLease, "name" | "token" | "holder_pid" | "holder_start" | "session_id"> & {
    shared: boolean;
};
/** Exact-thread rollout activity for the existing MCP heartbeat; never starts a process. */
export declare class CodexActivity {
    private home?;
    private paths;
    /** Per thread: the rollout as last observed, the byte offset just past its last complete line, and the turns open there. */
    private turns;
    constructor(home?: string);
    /** Apply one rollout line to the open-turn set; a malformed line makes the whole rollout non-evidence. */
    private static apply;
    private openTurn;
    record(store: Store, leases: IdentityLeases, holder: Holder): boolean;
}
export {};
