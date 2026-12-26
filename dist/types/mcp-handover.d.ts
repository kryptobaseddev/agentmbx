/** Set on the exec into the shim; seen again by an in-process server, it means the shim fell back to in-process. */
export declare const HANDOVER_AT_ENV = "MBX_MCP_HANDOVER_AT";
/** The shim's answer from the daemon when its first registration failed (written by the launcher). */
export declare const RELAY_REFUSED_ENV = "MBX_MCP_RELAY_REFUSED";
export declare const DEFAULT_HANDOVER_CHECK_MS = 120000;
/** MBX_MCP_HANDOVER_CHECK_MS: unset, empty or not a number is the default; anything else is clamped to [1 s, 2^31-1 ms]. */
export declare function handoverCheckMs(value: string | undefined): number;
/** The launcher's own rule: on by default on macOS, MBX_MCP_RELAY=1 elsewhere, 0 turns it off. */
export declare const relayEnabled: (env: NodeJS.ProcessEnv, platform?: NodeJS.Platform) => boolean;
/** The control socket the launcher's shim registers on, from the session's own environment. */
export declare const shimControlPath: (env: NodeJS.ProcessEnv) => string;
export type HandoverPlan = {
    launcher: string;
} | {
    blocked: string;
};
/** Everything that can be decided without the daemon. A blocked plan keeps the server in-process. */
export declare function handoverPlan(env: NodeJS.ProcessEnv, opts?: {
    platform?: NodeJS.Platform;
    execve?: boolean;
    now?: number;
    launcher?: string | null;
}): HandoverPlan;
/** Is the daemon's relay answering on `path`? Resolves null when it is, else the reason. Any reply line counts: an unknown
 *  first word is answered with an error by every relay build and starts nothing. */
export declare function probeRelay(path: string, timeoutMs?: number): Promise<string | null>;
export interface HandoverNote {
    pid: number;
    start: string | null;
    reason: string;
    at: string;
}
export declare function writeHandoverNote(home: string, note: HandoverNote): void;
export declare function clearHandoverNote(home: string, pid: number): void;
export declare function readHandoverNote(home: string, pid: number): HandoverNote | null;
/**
 * The session keys a relay handover carries to its successor (same pid, same process birth), so the daemon-hosted server
 * re-binds with the same key: its claim of the lease it already holds is then the idempotent same-holder claim, and the
 * lease row (token, claimed_at, key fingerprint, session) is left exactly as it was. Never put in the environment, which
 * the shim forwards and `ps` shows; a 0600 file read once and removed by the next server of that pid.
 */
type KeyPair = {
    publicKey: string;
    privateKey: string;
};
export interface CarriedKeys {
    pid: number;
    start: string;
    base: KeyPair;
    sessions: Record<string, KeyPair>;
}
export declare function carryKeys(home: string, keys: CarriedKeys): void;
/** T1082: keys left for this pid that name this process birth (a reused pid's leftover file is not its keys). */
export declare function hasCarriedKeys(home: string, pid: number, start: string | null): boolean;
/** T1082: at daemon start, drop the carried keys of a shim that died while no daemon ran (dead pid, or a reused pid's other birth). */
export declare function sweepCarriedKeys(home: string): void;
export declare function dropCarriedKeys(home: string, pid: number): void;
/** The keys a handover left for this pid and birth, removed as they are read; null when there are none or they are not ours. */
export declare function takeCarriedKeys(home: string, pid: number, start: string | null): Omit<CarriedKeys, "pid" | "start"> | null;
export {};
