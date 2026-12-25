import type { IdentityLease } from "./identity-leases.ts";
import { type Store } from "./store.ts";
export declare const catchupKey: (name: string) => string;
/** The catch-up scope is the unfiltered replay scope; commits from filtered replay pages are refused. */
export declare const CATCHUP_FILTER: string;
/** Above this gap (or this age since the last captured page) the guided hint points at mbx_inbox first. */
export declare const CATCHUP_HINT_MAX_MESSAGES = 500;
export declare const CATCHUP_HINT_MAX_AGE_MS: number;
/**
 * T943 (T928 design item 4): the one offline retry horizon AgentMBX and cleo sync share, the default relay retention
 * (14 days) plus its dedup grace (7 days). Past it the relay may have dropped both the item and its dedup record, so a
 * checkpoint last advanced at or beyond it answers RESYNC_REQUIRED instead of paging. cleo sync imports it from the package root.
 */
export declare const RESYNC_HORIZON_DAYS = 21;
export declare const RESYNC_HORIZON_MS: number;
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
 * T943: a checkpoint last advanced at or beyond RESYNC_HORIZON_MS ago, with anything after it, refuses to page or
 * commit with a typed RESYNC_REQUIRED, so a long absence is never paged over silently. Away counts from the last
 * advance, never from a local arrival time: a host back from a partition inserts late mail with a fresh received_at,
 * and mail the relay dropped meanwhile never arrives. A caught-up checkpoint (nothing after it) is never refused,
 * however long the mailbox was quiet; quiet-then-new mail is refused too, conservatively. Recovery is explicit:
 * restart "now" reports what it passes over and the open mail, then starts a fresh cursor at the end; restart "all"
 * replays from the beginning.
 */
export declare function assertCatchupFresh(store: Store, mailbox: string, record: CatchupRecord, now?: number): void;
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
export declare function commitCatchup(store: Store, name: string, cursor: string, by: string, now?: number): {
    from: number;
    to: number;
    noop: boolean;
};
/** Explicit restart after epoch rotation or operator decision; audited, never silent. */
export declare function restartCatchup(store: Store, name: string, mode: "all" | "now", by: string, now?: number): RestartedCatchup;
/** Bound on the open-mail snapshot a restart returns; mbx_inbox lists the rest. */
export declare const RESTART_OPEN_LIMIT = 50;
export type RestartedCatchup = CatchupRecord & {
    skipped: {
        visible: number;
        pruned: number;
    };
    open: {
        total: number;
        ids: string[];
    };
};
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
export declare function commitProjectCatchup(store: Store, slot: string, cursor: string, by: string, now?: number): {
    from: number;
    to: number;
    noop: boolean;
};
export declare function restartProjectCatchup(store: Store, slot: string, mode: "all" | "now", by: string, now?: number): RestartedCatchup;
