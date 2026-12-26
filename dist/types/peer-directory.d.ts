import type { MbxNode } from "./node.ts";
import type { RecipientReceipt } from "./receipts.ts";
export interface PeerDirectory {
    at: string;
    signed: boolean;
    names: string[];
    taskScopeKey?: string;
}
/** A roster older than this is reported with its age and no longer treated as proof that a name is missing. */
export declare const ROSTER_FRESH_MS = 3600000;
export declare function noteDirectory(node: MbxNode, host: string, names: string[], signed: boolean, now?: number, taskScopeKey?: string): void;
export declare function peerDirectory(node: MbxNode, host: string): PeerDirectory | null;
/** Where a remote row came from, for agent listings. */
export declare function rosterSource(node: MbxNode, host: string, now?: number): string;
/** Sender warnings for new mail to paired hosts whose roster cannot confirm the recipient. The send itself goes ahead. */
export declare function rosterWarnings(node: MbxNode, rs: RecipientReceipt[], now?: number): string[];
