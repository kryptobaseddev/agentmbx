import { type ProcessEvidence } from "./identity-leases.ts";
export interface DiagnosticScope {
    mailbox: string;
    cli?: string;
    session_id?: string;
    limit?: number;
}
export interface RuntimeObservation {
    host: string;
    version: string;
    observed_at: string;
}
export interface DiagnosticOptions {
    now?: number;
    inspect?: (pid: number) => ProcessEvidence;
    /** Session-row process evidence in the process-table format (tests inject it). */
    inspectSession?: (pid: number) => ProcessEvidence;
    daemon?: RuntimeObservation;
}
/** Remote error strings may contain credentials/URLs/body text: emit only a fixed class. */
export declare function retryErrorClass(value: unknown): string | null;
export declare function diagnosticSnapshot(home: string, scope: DiagnosticScope, options?: DiagnosticOptions): {
    v: number;
    advisory: boolean;
    observed_at: string;
    host: string;
    schema_version: number;
    scope: {
        mailbox: string;
        cli: string | null;
        session_id: string | null;
    };
    builds: {
        installed: {
            version: string;
        };
        daemon: {
            version: string | null;
            observed_at: string | null;
            reason: string | null;
        };
        connector: {
            version: null;
            build: null;
            tools: null;
            observed_at: null;
            binding_exists: boolean;
            reason: string;
        } | {
            version: string;
            build: string;
            tools: string[];
            observed_at: string;
            binding_exists: boolean;
            reason: null;
        };
    };
    ownership: {
        state: string;
        reason: string;
        holder: {
            cli: string;
            session_id: string;
            pid: number;
        } | null;
        process: string;
    };
    sessions: {
        cli: string;
        session_id: string;
        pid: number | null;
        updated_at: string;
        process: string;
        connector_version: null;
    }[];
    messages: {
        received: number;
        unread: number;
        queued_outgoing: number;
        task_status: string;
    };
    outbox: {
        message_id: string;
        peer: string;
        attempts: number;
        next_retry_at: string;
        last_error_code: string | null;
    }[];
    recovery: {
        receipt_id: string;
        action: string;
        status: string;
        created_at: string | null;
        completed_at: string | null;
        error_code: string | null;
    }[];
    page: {
        limit: number;
        truncated: {
            sessions: boolean;
            outbox: boolean;
            recovery: boolean;
        };
    };
};
/** kv key of a running MCP connector's self-report (published by that process, keyed by its PID). */
export declare const connectorKey: (pid: number) => string;
