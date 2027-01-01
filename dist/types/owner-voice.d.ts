import { z } from "zod";
import type { AuthorityCheck, Envelope } from "./envelope.ts";
import type { MbxNode } from "./node.ts";
import type { MessageRow } from "./store.ts";
import type { NexusDeps } from "./nexus-types.ts";
import { type Approver } from "./owner-approval.ts";
import { type Site } from "./owner-approval-nexus.ts";
export declare const VOICE_KEYS = "/v1/host/owner-voice-keys";
export declare const VOICE_KEY_MAX_MS: number, VOICE_MESSAGE_MAX_MS: number;
/** What agents may not do on such a message alone (owner decision D074): the owner approves the exact action with Face ID. */
export declare const VOICE_NEEDS_FACE_ID = "permanent deletion, spending, secrets, devices and keys, changing a lead or taking work from a live holder, permissions, protection bypass, replacing a project store";
declare const Claim: z.ZodObject<{
    v: z.ZodLiteral<1>;
    key_id: z.ZodString;
    iat: z.ZodString;
    exp: z.ZodString;
    signature: z.ZodString;
}, z.core.$strict>;
export type VoiceClaim = z.infer<typeof Claim>;
declare const Statement: z.ZodObject<{
    v: z.ZodLiteral<1>;
    type: z.ZodLiteral<"owner-voice-key">;
    account: z.ZodString;
    org: z.ZodString;
    key_id: z.ZodString;
    public_key: z.ZodString;
    challenge: z.ZodString;
    iat: z.ZodString;
    exp: z.ZodString;
}, z.core.$strict>;
export type VoiceStatement = z.infer<typeof Statement>;
declare const Keys: z.ZodObject<{
    account: z.ZodString;
    org: z.ZodString;
    revision: z.ZodNumber;
    as_of: z.ZodString;
    expires: z.ZodString;
    keys: z.ZodArray<z.ZodObject<{
        statement: z.ZodObject<{
            v: z.ZodLiteral<1>;
            type: z.ZodLiteral<"owner-voice-key">;
            account: z.ZodString;
            org: z.ZodString;
            key_id: z.ZodString;
            public_key: z.ZodString;
            challenge: z.ZodString;
            iat: z.ZodString;
            exp: z.ZodString;
        }, z.core.$strict>;
        assertion: z.ZodObject<{
            raw_id: z.ZodString;
            authenticator_data: z.ZodString;
            client_data_json: z.ZodString;
            signature: z.ZodString;
        }, z.core.$strict>;
    }, z.core.$strip>>;
    revoked: z.ZodArray<z.ZodString>;
}, z.core.$strip>;
export type VoiceKeys = z.infer<typeof Keys>;
/** The claim of an envelope: null without one, undefined when there is one that cannot be read. */
export declare function voiceClaim(e: Envelope): VoiceClaim | null | undefined;
/** Exactly what the app signs for a message. Every field comes from the opened envelope, `meta` as a whole, so that nothing an agent is
 *  shown (tasks, mentions, project, the relay depth) can differ from what was signed. */
export declare function voicePayload(e: Envelope, c: Pick<VoiceClaim, "key_id" | "iat" | "exp">, bind: {
    account: string;
    org: string;
    dest_key: string;
}): string;
/** What the passkey signs for a voice key. */
export declare const statementChallenge: (s: VoiceStatement) => string;
/** Why this message is not proven to be the owner's, or null. Pure: the caller has verified the host signature and read `keys` just now. */
export declare function voiceProblem(e: Envelope, c: VoiceClaim, keys: VoiceKeys, o: {
    account: string;
    destKey: string;
    site: Site;
    pin: Approver | null;
    revoked: readonly string[];
    now: number;
}): string | null;
/** Called in the transaction that stores mail of the admitted Nexus sender: a readable claim waits for its check, if the message went to exactly the mailbox it names. Project offices are not part of v1. */
export declare function noteOwnerVoice(node: MbxNode, e: Envelope, local: readonly string[]): void;
export declare const VOICE_ON = "agentmbx nexus voice on";
export declare function ownerVoiceStatus(node: MbxNode, deps?: NexusDeps): {
    enabled: boolean;
    passkey: string | null;
    since: string | null;
    detail: string;
};
export declare function removeOwnerVoice(node: MbxNode): boolean;
/** Turn it on: asked at this computer, answered on the phone. The passkey that answers is the one pinned; another one later needs the same step. */
export declare function askOwnerVoice(node: MbxNode, deps?: NexusDeps): Promise<{
    ok: true;
} | {
    ok: false;
    reason: string;
}>;
/** Owner authority of one stored message for the reader of `mailbox`; null when it makes no claim known here or this is another mailbox's copy.
 *  Fails closed: without a mailbox there is none. `now` matters: an order does not outlive its time. */
export declare function ownerVoiceAuthority(node: MbxNode, m: MessageRow, e: Envelope, mailbox: string | undefined, now?: number): AuthorityCheck | null;
/** AuthorityCheck.session of such a message. */
export declare const VOICE_SESSION = "written by the owner in Cleo Nexus";
/** One pass: check the messages that wait. Every message reads the key list anew, so a stopped device has no authority from its next message on. */
export declare function ownerVoiceTick(node: MbxNode, deps?: NexusDeps): Promise<void>;
export {};
