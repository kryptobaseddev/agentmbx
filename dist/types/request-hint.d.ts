/** The first sentence of `body` that asks its reader for an approval, a decision or an answer, or null. */
export declare function asksReader(body: string): string | null;
/** What the sender hears when `e` asks for something and will close itself when it is read; null when it is marked or asks for nothing. */
export declare function hiddenRequestHint(e: {
    kind: string;
    needs_reply: boolean;
    body: string;
}): string | null;
