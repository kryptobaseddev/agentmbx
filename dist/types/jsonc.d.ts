export interface JNode {
    kind: "object" | "array" | "value";
    start: number;
    end: number;
    members: JMember[];
}
export interface JMember {
    key: string;
    keyStart: number;
    value: JNode;
}
export declare function parseJsonc(text: string): JNode;
export declare const member: (n: JNode | undefined, key: string) => JMember | undefined;
/** Plain JS value of a node (comments stripped). */
export declare function valueOf(text: string, n: JNode): unknown;
/** Insert `"key": <valueSrc>` as the first member of object `obj`. */
export declare function insertMember(text: string, obj: JNode, key: string, valueSrc: string): string;
export declare function replaceValue(text: string, m: JMember, valueSrc: string): string;
/** Remove member `key` from `obj`, along with its comma and (when it sits on its own line) its line. */
export declare function removeMember(text: string, obj: JNode, key: string): string;
