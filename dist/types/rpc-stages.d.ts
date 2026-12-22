export declare const rpcStagesOn: boolean;
/** Start timing a request on this thread (a no-op when off). */
export declare function stagesStart(): void;
/** Charge the time since the last mark to `name`. */
export declare function stage(name: string): void;
/** The request's stages so far, and stop timing; undefined when off. */
export declare function stagesTake(): Record<string, number> | undefined;
