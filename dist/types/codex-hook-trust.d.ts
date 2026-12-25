/** Codex releases whose native hook trust was reviewed against the openai/codex source. 0.172.0 and 0.178.0 share one
 *  format: hooks/list keys are `<absolute hooks.json>:<snake_event>:<group>:<handler>`, currentHash is `sha256:` over the
 *  normalized declaration (0.178.0's new onFailure/includeWorkspaceRoots fields are omitted at their defaults), and
 *  config/batchWrite splits composite plugin `declaration/content` hashes. 0.179.0 (T920) leaves hook_key, declarations,
 *  plugin trust/fingerprint and the config write service unchanged; discovery only adds a managed-only mode and file-error
 *  warnings. 0.180.0 (T1028) also leaves them unchanged; config/batchWrite only adds a host feature-policy filter on
 *  `features.*` keys, and hooks gain slow/failed timing logs. Any other version is refused, never trusted. */
export declare const CODEX_VERSIONS: readonly string[];
type Options = {
    bin: string;
    home: string;
    cwd: string;
    command: string[];
    timeoutMs: number;
};
type Hook = {
    key: string;
    eventName: string;
    source: "user";
    sourcePath: string;
    handlerType: "command";
    command: string;
    timeoutSec: number;
    matcher: null;
    async: false;
    enabled: true;
    isManaged: false;
    currentHash: string;
    trustStatus: string;
};
type Manifest = {
    schema: 1;
    reviewedProtocol: "codex-app-server-experimental";
    codexVersion: string;
    agentmbxVersion: string;
    codexHome: string;
    cwd: string;
    inspectedAt: string;
    configVersion: string;
    hooks: Hook[];
    manualReviewRequired: boolean;
    otherHooksNeedingReview: number;
};
/** Inspect or enroll exactly the four AgentMBX user hooks through native Codex RPC. */
export declare function codexHooks(action: {
    inspect: true;
} | {
    manifest: string;
    sha256: string;
}, overrides?: Partial<Options>): Promise<Manifest | {
    readonly status: "outcome-unknown";
    readonly operation: "read-only-reconciliation";
    readonly receipt: string;
    readonly detail: `The pending receipt was retained because fresh inventory failed. ${string}`;
} | {
    readonly agentmbxHooksTrusted: boolean;
    readonly manualReviewRequired: boolean;
    readonly otherHooksNeedingReview: number;
    readonly otherHooksChanged?: boolean | undefined;
    readonly configChanged?: boolean | undefined;
    readonly status: "outcome-unknown" | "verified";
    readonly operation: "read-only-reconciliation";
    readonly receipt: string;
    readonly concurrentDrift: boolean;
    readonly detail: "The pending receipt was retained. Review it before further enrollment.";
} | {
    readonly agentmbxHooksTrusted: boolean;
    readonly manualReviewRequired: boolean;
    readonly otherHooksNeedingReview: number;
    readonly receipt?: undefined;
    readonly detail?: undefined;
    readonly status: "verified";
    readonly operation: "no-op";
} | {
    readonly agentmbxHooksTrusted: boolean;
    readonly manualReviewRequired: boolean;
    readonly otherHooksNeedingReview: number;
    readonly otherHooksChanged: boolean;
    readonly configChanged: boolean;
    readonly detail?: undefined;
    readonly status: "verified";
    readonly operation: "enrolled";
    readonly receipt: string;
    readonly concurrentDrift: boolean;
} | {
    readonly status: "refused";
    readonly receipt: string;
    readonly detail: string;
} | {
    readonly status: "outcome-unknown";
    readonly receipt: string;
    readonly detail: `${string} Run enrollment with the original reviewed manifest for read-only reconciliation.`;
}>;
export {};
