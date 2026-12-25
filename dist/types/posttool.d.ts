import type { DatabaseSync } from "node:sqlite";
export declare const posttoolDir: (home: string) => string;
export declare const posttoolMarkerPath: (home: string, cli: string, sessionId: string) => string;
export declare const posttoolLastPath: (home: string, cli: string, sessionId: string) => string;
/** Bump the fast-path marker for one bound session. No-op for ids that fail writer-side validation. */
export declare function bumpPostToolMarker(home: string, cli: string, sessionId: string): void;
/** The CLIs whose post-tool hook has a marker fast path: Claude's sh wrapper (T342) and the OpenCode plugin (T341). */
export declare const POSTTOOL_FAST_CLIS: readonly string[];
/** Bump markers for every fast-path session bound to `agent` (a delivery can arrive while the agent
 *  holds several sessions; each session's hook must notice). T949: every delivery path calls this, so it also signals the
 *  MCP servers that push wakes for `agent` once the delivering transaction commits (wake-bump.ts). */
export declare function bumpPostToolMarkersForAgent(db: DatabaseSync, home: string, agent: string): void;
/** The marker value the full hook path last processed; the wrapper compares this against the marker. */
export declare function readPostToolMarker(home: string, cli: string, sessionId: string): string | null;
export declare function writePostToolLast(home: string, cli: string, sessionId: string, marker: string): void;
/** Daemon-tick sweep: markers outlive their sessions (release, /clear, reaper). Delete files whose
 *  session is not currently bound so stale pairs can never skip a future binding's hook. Scratch
 *  stdin files from the wrapper's fall-through are per-session too and go with them. */
export declare function sweepPostToolMarkers(home: string, bound: Set<string>): void;
export declare const posttoolFileCount: (home: string) => number;
export declare const posttoolMtime: (home: string, cli: string, sessionId: string) => number | null;
