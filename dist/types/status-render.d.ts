/**
 * The persona text every surface shows, in one of three states: bound is the mailbox name with its role;
 * unbound is "unbound: <reason>" only when the daemon says unbound; anything else, ambiguous included, is
 * "unknown". Never "unbound" for a state the daemon did not report.
 */
export declare function identityText(snapshot: unknown): string;
/**
 * The Claude mod's compact status: the identity line, then the inbox counts and policy while bound.
 * No session id means the daemon was never asked. Anything that is not a snapshot is "mbx: unavailable".
 */
export declare function renderStatus(sessionId: string | null, snapshot: unknown): string;
/** The mod band: renderStatus with a `●` marker while a bound session has mail waiting (T415 AC2). */
export declare function bandText(sessionId: string | null, snapshot: unknown): string;
/**
 * The statusline segment: the identity, then new mail (T650), read-but-unacked, needs-reply, owner mail,
 * forwarded backlog (T913), unsent copies and an available update, each only when non-zero.
 */
export declare function hudLine(snapshot: unknown): string;
