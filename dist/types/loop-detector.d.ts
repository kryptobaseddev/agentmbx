import type { MbxNode } from "./node.ts";
export interface LoopDetectorConfig {
    message_threshold: number;
    window_minutes: number;
}
export declare const LOOP_DEFAULTS: Readonly<LoopDetectorConfig>;
export interface ConversationLoop {
    thread: string;
    agents: [string, string];
    count: number;
    directions: [number, number];
    first_received_at: string;
    last_received_at: string;
    window_minutes: number;
}
/** Invalid settings are diagnosed, rather than silently disabling reports. */
export declare function configuredLoopDetector(config: unknown): LoopDetectorConfig;
/** Read-only, including signatures. Receipt time is local; sender clocks cannot create or hide a rapid exchange. */
export declare function detectConversationLoops(node: MbxNode, now?: number): ConversationLoop[];
export declare function conversationLoopLabel(loop: ConversationLoop): string;
type Notifier = (loop: ConversationLoop) => Promise<{
    ok: boolean;
}>;
/** Only the daemon calls this reporter. Notification state is unrelated to mailbox state or wake reservations. */
export declare function reportConversationLoops(node: MbxNode, deps?: {
    now?: number;
    notify?: Notifier;
}): Promise<ConversationLoop[]>;
/** Independent from daemon delivery/reconciliation; a slow notifier cannot overlap its own next tick. */
export declare function armConversationLoopReports(node: MbxNode): void;
export {};
