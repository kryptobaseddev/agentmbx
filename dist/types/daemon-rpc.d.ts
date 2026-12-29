import { type MbxNode } from "./node.ts";
import type { ProjectBacklog } from "./project-backlog.ts";
/** Socket methods in discovery order. Append new methods without reordering older ones. */
export declare const RPC_VERBS: readonly ["version", "send", "inbox", "status", "identity.list", "identity.claim", "identity.release", "identity.result", "agents", "search.tasks", "rpc.methods", "task.threads", "session.join", "read", "reply", "ack"];
export type RpcVerb = typeof RPC_VERBS[number];
/** T1068: the request protocol (`v`), its additive revision (T935: 1 = many requests per connection; 2 = rpc.methods), and each
 *  method's version, bumped when its args or data change incompatibly. A client checks rpc.methods to refuse cleanly.
 *  Revision 3 adds task.threads, 4 adds session.join, 5 scopes send by project, 6 adds read, reply, ack, status schemas and new_mailbox.
 *  Revision 7 (send version 4, T1162) adds send's mailbox_lifetime, mailbox_role and mailbox_task, and lists every method's
 *  arguments in rpc.methods, so a client sees an optional argument before it uses it. */
export declare const RPC_PROTOCOL = 1, RPC_REVISION = 7;
/** Versions advertised by rpc.methods for clients negotiating individual methods. */
export declare const RPC_METHOD_VERSIONS: Record<RpcVerb, number>;
/** deadline_ms is capped here (and defaults to 3 s, CLEO's CLI timeout); the control socket's 10 s idle timeout stays above it. */
export declare const RPC_DEADLINE_MAX_MS = 8000, RPC_DEADLINE_DEFAULT_MS = 3000;
/** T935: requests one connection runs at once (reading pauses at the cap), and how long an MBXRPC1 connection may sit idle. */
export declare const RPC_INFLIGHT_MAX = 16, RPC_IDLE_MS: number;
/** T1003: how long a backlog call waits for the RPC worker to start (module load and store open) before its own deadline begins. */
export declare const RPC_WORKER_START_MS = 10000;
export type RpcOutcome = "none" | "unknown" | "committed";
export type RpcId = string | number | null;
/** details (T1024): machine-readable facts beside the fix text, e.g. receipt_id of a still-pending identity request. */
export type RpcError = {
    code: string;
    message: string;
    outcome: RpcOutcome;
    fix?: string;
    details?: {
        receipt_id: string;
    };
};
/** stages (T958): ms per stage, and mono (T966): the line's arrival and the answer's encoding on the host's monotonic clock
 *  (rpc-stages.ts monoMs), only when the daemon runs with MBX_RPC_STAGES=1 (rpc-stages.ts). */
export type RpcResponse = ({
    v: 1;
    id: RpcId;
    ok: true;
    data: unknown;
} | {
    v: 1;
    id: RpcId;
    ok: false;
    error: RpcError;
}) & {
    stages?: Record<string, number>;
    mono?: {
        in: number;
        out: number;
    };
};
export interface RpcRequest {
    v: 1;
    id: RpcId;
    verb: RpcVerb;
    args: Record<string, unknown>;
    deadline_ms: number;
}
export type WorkerJob = RpcRequest | {
    id: null;
    verb: "mcp.backlog";
    deadline_ms: number;
    agent: string;
    token: string;
    project: string;
};
/** A lost answer after dispatch can hide a commit. Even read records exposure and can auto-ack. */
export declare const WRITE_VERBS: Set<"ack" | "agents" | "identity.claim" | "identity.list" | "identity.release" | "identity.result" | "inbox" | "read" | "reply" | "rpc.methods" | "search.tasks" | "send" | "session.join" | "status" | "task.threads" | "version">;
/** T966: an answer the RPC worker already serialized (its JSON text, stages apart), so the hop moves one string, not the answer's
 *  object graph (an inbox page of 500 rows cost about 0.8 ms to clone). The line is byte for byte what encoding the object gives. */
export type RpcEncoded = {
    json: string;
    stages?: Record<string, number>;
};
export type RpcAnswer = RpcResponse | RpcEncoded;
/** The worker's side: the answer's JSON without stages, which travel apart so the daemon can add its own (stages mode only). */
export declare function encodeOnWorker(r: RpcResponse): RpcEncoded;
export declare const encodeAnswer: (r: RpcAnswer, mono?: {
    in: number;
    out: number;
}) => string;
/** Parse one MBXRPC1 line. Throws { rpc } (a ready answer, outcome none) for anything malformed, unknown or out of range. */
export declare function parseRpcLine(line: string): RpcRequest;
/** Test seam: runs after a verb's body succeeded (after any commit), before the answer; a throw there is a post-commit failure. */
export declare const rpcSeams: {
    afterVerb: ((req: RpcRequest) => void | Promise<void>) | null;
};
/** T935: what one connection has proven about its peer: the birth read on the daemon thread when lsof answered (bound with the pid),
 *  and the pids its last request looked up, read up front by the next one. `lost` is set when the pid is gone or reborn. */
export interface PeerBinding {
    start: string;
    wanted: number[];
    lost?: boolean;
}
/** Run one parsed request for the caller `pid` against `node`. Called on the RPC worker (or inline when no worker file ships). */
export declare function runRpcVerb(node: MbxNode, req: RpcRequest, pid: number, deadlineAt: number, peer?: PeerBinding): Promise<RpcResponse>;
/** The daemon side: parse, read the caller from the socket, run on the worker within the deadline, answer one line. */
export declare function startRpcHost(node: MbxNode, peerPid: (sock: import("node:net").Socket, timeoutMs: number) => Promise<number | null>, opts?: {
    inline?: boolean;
    kernelPeer?: (sock: import("node:net").Socket) => Promise<{
        pid: number;
        bornUs: number;
    } | null>;
}): {
    /** One answer line for one MBXRPC1 line from `sock`. Never throws. Without `conn` the line is a connection of its own. */
    answer(line: string, sock: import("node:net").Socket, conn?: {
        proof: Promise<{
            pid: number;
            start: string;
        } | null> | null;
        wanted: number[];
        kernel?: {
            pid: number;
            bornUs: number;
        } | null;
    }, inAt?: number): Promise<string>;
    /** Local MCP sessions share the RPC worker. No lease token or mailbox selector comes from MCP arguments. */
    backlog(agent: string, token: string, project: string): Promise<ProjectBacklog>;
    /** Serve the MBXRPC1 connection `c`, whose first bytes (`buf`, holding at least one full line) were already read. Each line is
     *  answered as it finishes, at most RPC_INFLIGHT_MAX at once (reading pauses at the cap and while writes back up); once the
     *  caller has ended its side, or a line was too large, and every answer is written, the connection ends. An MBXRPC1 connection
     *  may idle RPC_IDLE_MS between requests (the control socket's other lines keep their 10 s). */
    serve(c: import("node:net").Socket, buf: string, lineMax: number): void;
    stop(): void;
};
