import { type MbxNode, type MessageReadView } from "./node.ts";
import { type InboxReadMode } from "./policy.ts";
export interface OwnerGrant {
    id: string;
    mode: InboxReadMode;
    exp: string | null;
}
export interface OwnerInboxItem {
    id: string;
    ts: string;
    from: string;
    kind: string;
    thread: string;
    reply_to: string | null;
    needs_reply: boolean;
    state: string;
    trust: string;
    body_bytes: number;
    subject?: string;
    to?: string[];
    refs?: string[];
}
export type OwnerReadView = (MessageReadView & {
    owner_grant: OwnerGrant;
    marked_read: false;
}) | (Omit<MessageReadView, "mode"> & {
    mode: "full";
    subject: string;
    body: string;
    to: string[];
    refs: string[];
    owner_grant: OwnerGrant;
    marked_read: false;
    warning: string;
});
/** The grant that covers `agent` here, or a typed refusal. `need` full refuses a metadata-only grant. */
export declare function ownerGrantFor(node: MbxNode, agent: string, cwd: string | null, need?: InboxReadMode): OwnerGrant;
/** List `agent`'s unacked (or, with all, every) delivered mail under an owner inbox-read grant. Metadata grants omit subjects. */
export declare function ownerGrantInbox(node: MbxNode, o: {
    agent: string;
    cwd: string | null;
    via: string;
    all?: boolean;
    limit?: number;
    needsReply?: boolean;
    from?: string;
}): {
    agent: string;
    host: string;
    owner_grant: OwnerGrant;
    marked_read: false;
    messages: OwnerInboxItem[];
};
/** Read one message delivered to `agent` under an owner inbox-read grant. Never marks it read. Declared outside content is quarantined. */
export declare function ownerGrantRead(node: MbxNode, o: {
    agent: string;
    id: string;
    cwd: string | null;
    via: string;
    mode?: InboxReadMode;
}): OwnerReadView;
