import type { IdentityLease, IdentityLeases } from "./identity-leases.ts";
import type { Store } from "./store.ts";
type Holder = Pick<IdentityLease, "name" | "token" | "holder_pid" | "holder_start" | "session_id"> & {
    shared: boolean;
};
/** Exact-thread rollout activity for the existing MCP heartbeat; never starts a process. */
export declare class CodexActivity {
    private home;
    private paths;
    private turns;
    constructor(home?: string);
    private openTurn;
    record(store: Store, leases: IdentityLeases, holder: Holder): boolean;
}
export {};
