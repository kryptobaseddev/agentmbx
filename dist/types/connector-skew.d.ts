import type { Check } from "./doctor.ts";
import { type ProcessEvidence } from "./identity-leases.ts";
import type { MbxNode } from "./node.ts";
import { type SetupCtx } from "./setup.ts";
/** -1, 0 or 1 like a comparator; null when either side is not a release version (unknown is never "behind"). A prerelease
 *  sorts before its release. */
export declare function compareVersions(a: unknown, b: unknown): -1 | 0 | 1 | null;
export type Relation = "behind" | "equal" | "ahead" | "unknown";
export interface ConnectorObservation {
    pid: number;
    cli: string | null;
    version: string | null;
    installed: string;
    relation: Relation;
    /** The identity this connector holds right now, when it holds one. */
    agent: string | null;
    session_id: string | null;
}
type Inspect = (pids: number[]) => Map<number, ProcessEvidence>;
/** Every connector whose self-report names a process that is alive with that same birth. A report from a dead or reused pid
 *  is not a running build, and neither is a malformed one. */
export declare function liveConnectors(node: MbxNode, opts?: {
    installed?: string;
    inspect?: Inspect;
}): ConnectorObservation[];
export interface OpencodePluginState {
    /** The release the managed file names in its header, or null when the file is missing or not ours. */
    headerVersion: string | null;
    /** When the file on disk was last written: a serve that started before this loaded an older file. */
    mtimeMs: number | null;
    /** False when the file is not what setup would write for the installed build (the template itself is stale). */
    templateCurrent: boolean | null;
}
/** The managed file's header and mtime only: cheap enough for the wake path, which must not read config. */
export declare function opencodePluginFile(home?: string, read?: (path: string) => string | null): OpencodePluginState;
/** The OpenCode plugin file setup manages, judged the way doctor's wiring row judges it. */
export declare function opencodePluginState(ctx?: SetupCtx, read?: (path: string) => string | null): OpencodePluginState;
/** True when the serve that hosts this session started before the plugin file it would load now was written. */
export declare function servedOlderPlugin(serveStart: string | null | undefined, plugin: OpencodePluginState): boolean;
/** The exact step for a session's OpenCode plugin, or null when the plugin it loaded is current. */
export declare function opencodePluginStep(plugin: OpencodePluginState, serveStart: string | null | undefined): string | null;
/** MCP aliases belong to the client. Verify the holder instead of guessing which alias owns the lease. */
export declare function holderUpgradeGuidance(pid: number, cli: string | null): string;
/** Doctor rows: one warn per live connector behind the installed build, naming its session and both versions. */
export declare function connectorSkewChecks(node: MbxNode, opts?: {
    installed?: string;
    inspect?: Inspect;
    ctx?: SetupCtx;
    plugin?: OpencodePluginState;
}): Check[];
/** The note a live OpenCode session gets once per (connector version, installed version) pair. */
export declare function skewNoteText(connector: string, installed: string, pluginStep: string | null, pid: number): string;
export declare const skewNoteKey: (sessionId: string, connector: string, installed: string) => string;
/**
 * T669: a session whose connector is already current can still run an older plugin module, because nothing hands the
 * plugin over in place. Once per stale plugin file (its header version and mtime identify it), the session is told the
 * exact reload step on its next real wake, exactly the way a connector-behind note rides one.
 */
export declare function pluginSkewNoteText(installed: string, step: string): string;
export declare const pluginSkewNoteKey: (sessionId: string, plugin: OpencodePluginState) => string;
/** Test seam: the plugin state the wake note judges (the cheap file read; doctor uses the full state). */
export declare const skewSeams: {
    plugin: () => OpencodePluginState;
};
export interface WakeSkewNote {
    key: string;
    text: string;
    agent: string;
    session_id: string;
    installed: string;
    /** The connector version the note names, when the note is the connector one. */
    connector: string | null;
    /** `${headerVersion}@${mtimeMs}` of the stale plugin file, when the note is the plugin one. */
    plugin: string | null;
}
type WakeSession = {
    agent: string;
    cli: string;
    session_id: string;
    pid_start?: string | null;
};
/**
 * The one-line note for a wake about to go to this OpenCode session, or null. It covers what is actually stale:
 * the connector (once per session, connector version and installed version), the plugin module the serve already
 * loaded (once per stale plugin file), or both in one note — a single wake never carries two notes. The caller marks
 * it with markSkewNoted when the wake was admitted. It rides a real wake and never starts a turn of its own.
 */
export declare function wakeSkewNote(node: MbxNode, session: WakeSession, opts?: {
    installed?: string;
    inspect?: Inspect;
    plugin?: OpencodePluginState;
}): WakeSkewNote | null;
/** Called only after the wake carrying the note was admitted. */
export declare function markSkewNoted(node: MbxNode, note: WakeSkewNote, receipt: string | null): void;
export {};
