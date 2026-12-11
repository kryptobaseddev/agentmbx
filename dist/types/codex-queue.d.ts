import type { Store } from "./store.ts";
type Process = {
    pid: number;
    start: string;
};
export interface CodexPending {
    v: 1;
    thread: string;
    agent: string;
    generation: string;
    holder: Process;
    clientId: string;
    deliveries: {
        id: string;
        agent: string;
    }[];
    settled: boolean;
    writer: Process;
    worker?: Process;
}
export interface CodexQueueContext {
    store: Store;
    agent: string;
    deliveries: CodexPending["deliveries"];
    run: <T>(operation: () => T, readOnly?: boolean) => T;
    keep: (pending: CodexPending) => boolean;
}
export declare const codexPendingKey: (p: Pick<CodexPending, "thread" | "generation">) => string;
export declare const codexFailureClass: (value: string) => string;
/** Agents whose Codex notice withdrawal is unresolved, each with the failure class that keeps it blocked. */
export declare function reconcileCodexQueue(store: Store, binary: string, keep: (p: CodexPending) => boolean, now?: number): Promise<Map<string, string>>;
/** Pending is persisted inside the captured lease; native I/O and helper shutdown are always outside it. */
export declare function enqueueCodexQueue(binary: string, thread: string, message: string, context: CodexQueueContext, recheck: () => boolean): Promise<string>;
export {};
