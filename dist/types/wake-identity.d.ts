import type { MbxNode } from "./node.ts";
type WakeSession = ReturnType<MbxNode["sessionsFor"]>[number];
/** Capture once, then recheck before adapter submission and after asynchronous work. Never follows a successor. */
export declare function captureWakeIdentity(node: MbxNode, session: WakeSession): {
    session: {
        agent: string;
        cli: string;
        session_id: string;
        cwd: string | null;
        pid: number | null;
        session_key: string | null;
        channel: number;
        updated_at: string;
        pid_start: string | null;
    };
    run: <T>(operation: () => T, readOnly?: boolean) => T;
} | null;
export {};
