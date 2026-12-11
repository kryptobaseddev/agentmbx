import type { IdentityLease } from "./identity-leases.ts";
import type { Store } from "./store.ts";
export declare const catchupKey: (name: string) => string;
/** The catch-up scope is the unfiltered replay scope; commits from filtered replay pages are refused. */
export declare const CATCHUP_FILTER: string;
/** Above this gap (or this age since the last captured page) the guided hint points at mbx_inbox first. */
export declare const CATCHUP_HINT_MAX_MESSAGES = 500;
export declare const CATCHUP_HINT_MAX_AGE_MS: number;
export interface CatchupRecord {
    v: 1;
    epoch: string;
    position: number;
    filter: string;
    updated_at: number;
    by: string;
}
export declare function readCatchup(store: Store, name: string): CatchupRecord | null;
/**
 * First-use origin (spec R3): the highest visibility seq whose message first appeared at or before the
 * identity was last held (its prior lease's release, or last heartbeat on a crash). Nothing missed by a
 * crashed holder is thrown away. An identity with no anchor (never held) starts at the current max.
 */
export declare function initCatchup(store: Store, name: string, prior: IdentityLease | null | undefined, by: string, now?: number): CatchupRecord;
/** Lazily initialize at fetch time when claim time did not (identities claimed outside the MCP path). */
export declare function ensureCatchup(store: Store, name: string, lease: IdentityLease | null | undefined, by: string): CatchupRecord;
/** Messages first-visible after the committed position; O(rows-after-position), safe on any state. */
export declare function missedCount(store: Store, name: string): {
    missed: number;
    ageMs: number | null;
};
/** Bounded guided-start hint for dedicated sessions (spec R11/R12); null when nothing is missed. */
export declare function catchupHint(store: Store, name: string): string | null;
/**
 * Advance the checkpoint to a page the agent durably captured (spec R8). Monotonic only: rewinds fail,
 * identical re-commits are no-ops, and a rotated epoch refuses the commit until an explicit restart.
 */
/**
 * A fetch that does not pass `commit` leaves the checkpoint where it was, so the next fetch
 * repeats this page. Say that, and say the exact argument that advances it.
 */
export declare function catchupUnchanged(nextCursor: string): {
    unchanged: true;
    hint: string;
};
export declare function commitCatchup(store: Store, name: string, cursor: string, by: string): {
    from: number;
    to: number;
    noop: boolean;
};
/** Explicit restart after epoch rotation or operator decision; audited, never silent. */
export declare function restartCatchup(store: Store, name: string, mode: "all" | "now", by: string): CatchupRecord;
/** Rename carries the checkpoint with the identity (spec R4); release, retire and forward never touch it. */
export declare function moveCatchup(store: Store, from: string, to: string): void;
/** One checkpoint per project slot. A new lead does not inherit it, and a rename never moves it. */
export declare const projectCatchupKey: (slot: string) => string;
export declare function readProjectCatchup(store: Store, slot: string): CatchupRecord | null;
/**
 * First project checkpoint: the current end, the same rule as an identity that was never held.
 * Earlier history, including acknowledged mail, is `mbx_replay` with no cursor.
 */
export declare function ensureProjectCatchup(store: Store, slot: string, by: string, now?: number): CatchupRecord;
export declare function commitProjectCatchup(store: Store, slot: string, cursor: string, by: string): {
    from: number;
    to: number;
    noop: boolean;
};
export declare function restartProjectCatchup(store: Store, slot: string, mode: "all" | "now", by: string): CatchupRecord;
