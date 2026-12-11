/** Per-session wake queue for a standalone OpenCode serve (T519).
 *  The plugin inside that serve long-polls one slot. The daemon offers one wake and waits for the
 *  native `msg_` id from `ctx.session.synthetic`. No slot means nothing was submitted: the shared
 *  service is not called, so it starts no turn and takes no snapshot. */
/** T642: `turnSince` is set when the plugin reported the wake landed behind a turn in progress (delivery "queue" waits for its end).
 *  T647: `busy` means the plugin declined the offer because its session is mid-turn: nothing was admitted. */
export type OpencodeWakePush = {
    ok: true;
    id: string;
    turnSince: string | null;
} | {
    ok: false;
    handedOff: boolean;
    busy?: true;
};
/** T647: the receipt a plugin posts instead of a `msg_` id when its session is mid-turn. A wake admitted then would sit in
 *  OpenCode's queue until the turn ends, by which time the agent has often handled that mail already (the post-tool notice
 *  shows it mid-turn), so the alert arrives stale. Declined, the mail stays delivered and the next pass decides again. */
export declare const OPENCODE_WAKE_BUSY = "busy";
/** T675: the receipt a plugin posts when its session's turn ended. It admits nothing: the dispatcher only lets the next normal
 *  pass skip that session's busy backoff (wantsWake and authority checks unchanged). A session with no lease or poll is harmless. */
export declare const OPENCODE_WAKE_IDLE = "idle";
/** When this session last reported its turn ended, or undefined. */
export declare function opencodeIdleAt(sessionID: string): number | undefined;
/** Drop every slot. Tests share one process, so a waiter must not survive into the next case. */
export declare function resetOpencodeWakeQueue(): void;
/** Unoffered pollers. Doctor reads them through GET /v1/opencode-wake/waiters (T520). */
export declare function listOpencodeWakeWaiters(): {
    sessionID: string;
    pid: number;
}[];
export declare function opencodeWakeWaiting(sessionID: string, pid: number): boolean;
/** Register the plugin poll for `sessionID` from the serve `pid`. A new poll from that serve replaces its own poll that has not
 *  been offered a wake; an offered slot is left alone and this call resolves null so it cannot steal the text. Another serve's
 *  poll for the same session is independent. */
export declare function waitForOpencodeWake(sessionID: string, pid: number, waitMs?: number): Promise<string | null>;
/** Hand `text` to the poller whose pid is this serve. The receipt has to be that poller's native
 *  `msg_` id. A missing receipt after the handoff is `handedOff`: the text already left, so the
 *  caller must not submit it through the shared service as well. */
export declare function pushOpencodeWake(sessionID: string, pid: number, text: string, receiptMs?: number): Promise<OpencodeWakePush>;
/**
 * The plugin reports the id `ctx.session.synthetic` actually returned. Anything else is refused. `turnSince` (T642):
 * the session was mid-turn when the wake was admitted, since that ISO time; null when idle or not reported (an older
 * plugin). T672: slots are per (session, pid), so a receipt with `pid` settles only that serve's offer. Without a pid
 * the offer is settled only when exactly one is outstanding for the session: with two (two serves polling one session)
 * the receipt names no serve, and settling the wrong one would credit an admission that never happened.
 */
export declare function completeOpencodeWake(sessionID: string, id: string, turnSince?: string | null, pid?: number): boolean;
/** The poller went away before a wake was offered. An offered wake is not cancelled: its receipt
 *  is still how the daemon learns whether the admission happened. */
export declare function cancelOpencodeWake(sessionID: string, pid: number): void;
