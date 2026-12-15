/** True when fd 0 is a terminal. Unlike `process.stdin.isTTY` this never instantiates the stdin stream (see above). */
export declare const stdinIsTTY: () => boolean;
/** How long fd 0 may stay empty without reaching EOF before the read is given up: a writer that is merely slow keeps going. */
export declare const STDIN_IDLE_MS = 5000;
/** A caller that already consumed fd 0 (the hook fast path) hands the payload on, so the full hook still sees it. */
export declare const primeStdin: (text: string) => void;
export declare function readStdin(fd?: number, idleMs?: number): string;
