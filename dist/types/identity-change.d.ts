import { DatabaseSync } from "node:sqlite";
export declare const NEXT_DIR = "identity-change.next";
/** Everything in a home that belongs to its identity. What the next state does not hold is removed (the backup has it). */
export declare const IDENTITY_STATE: readonly ["mbx.db", "config.json", "host.key", "enc.key", "computer.json", "shared-key.json", "retired-keys.json", "rotations.json", "host.key.next", "enc.key.next", "cloud.key", "cloud-enrolment.json", "nexus.json", "agent-keys", "agent-leases"];
/** Tests stop the process at each step. Production never reassigns it. */
export declare const changeSeams: {
    step: (name: string) => void;
};
export declare const STORE_IN_USE = "the AgentMBX daemon or an agent session has the mailbox store open, and this command never stops them. End every agent session on this computer, run: agentmbx daemon uninstall, then try again";
export declare function writePrivate(path: string, value: unknown): void;
/** Run `fn` while no other process can open this home's store. Throws when one has it open already. */
export declare function withStoreAlone<T>(home: string, fn: (store: DatabaseSync) => T): T;
/** Switch to the state prepared in NEXT_DIR. Call inside withStoreAlone. */
export declare function commitIdentityChange(home: string, store: DatabaseSync): void;
/** Complete a change that a crash interrupted. False when there is none. */
export declare function finishIdentityChange(home: string): boolean;
/** A process that read the old name and then waited for the store must not go on with it. */
export declare function assertIdentityUnchanged(home: string, host: string): void;
