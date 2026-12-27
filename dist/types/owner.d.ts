import { type KeyPair } from "./crypto.ts";
import type { SessionClearance } from "./session-taint.ts";
export type OwnerBackend = "keychain" | "file";
/** File backend: the encrypted key. */
export declare const ownerPath: (home: string) => string;
/** Keychain backend: the backend and the public key only (the private key never leaves the Keychain helper). */
export declare const ownerJsonPath: (home: string) => string;
export declare function ownerInfo(home: string): {
    backend: OwnerBackend;
    public_key: string;
    path: string;
} | null;
export declare function ownerPublicKey(home: string): string | null;
export declare const AUTH_HELPER = "agentmbx-auth";
/** The Keychain helper inside the installed AgentMBX.app (MBX_AUTH_HELPER overrides it, e.g. for tests), or null. */
export declare function authHelperPath(env?: NodeJS.ProcessEnv, home?: string, platform?: string): string | null;
/** Keychain when the helper is available (macOS with AgentMBX.app, or MBX_AUTH_HELPER), otherwise the passphrase file. */
export declare const defaultOwnerBackend: (env?: NodeJS.ProcessEnv, home?: string, platform?: string) => OwnerBackend;
export declare const HELPER_NO_GUI = 9;
export interface HelperResult {
    code: number;
    stdout: string;
    stderr: string;
}
/** Run the Keychain helper. It may wait for the human at a Touch ID / password prompt, hence the long timeout.
 *  Never throws for a helper failure: a cancel, a Keychain denial or a timeout comes back as a nonzero `code`. */
export declare function runAuthHelper(helper: string, args: string[], timeoutMs?: number): Promise<HelperResult>;
/** A helper failure as an Error with `helperExit` set (e.g. HELPER_NO_GUI), so callers can suggest the file backend. */
export declare const helperError: (what: string, r: HelperResult) => Error & {
    helperExit: number;
};
/**
 * Create (or adopt) the owner key in the macOS Keychain through the helper, and record it in owner.json. When the Keychain
 * already holds an AgentMBX owner key (e.g. a second MBX_HOME on this Mac), it is adopted without a prompt; otherwise the
 * helper shows a Touch ID / password prompt and creates it.
 */
export declare function createKeychainOwner(home: string, helper?: string | null, initTimeoutMs?: number): Promise<{
    publicKey: string;
    adopted: boolean;
}>;
/** Can the helper show a Touch ID / password prompt in this session? False over SSH or without a GUI login. No prompt. */
export declare function canPrompt(helper: string): Promise<{
    ok: boolean;
    reason: string;
}>;
/** Doctor check for the keychain backend: is the helper there, and does its key match owner.json? (No prompt.) */
export declare function keychainOwnerStatus(home: string, helper?: string | null): Promise<{
    ok: boolean;
    detail: string;
    trusted?: boolean | null;
}>;
/** T760: the Keychain helper's owner session. start prompts once; end and status never prompt. Keychain backend only. */
export declare function ownerSession(action: "start" | "end" | "status"): Promise<{
    until: string | null;
}>;
/** T831: owner autonomy. on prompts once; then every recognised owner request signs with no prompt until off. Never prompts for off or status. */
export declare function ownerAutonomy(action: "on" | "off" | "status"): Promise<{
    on: boolean;
    trusted?: boolean | null;
}>;
/**
 * T903: does the owner key's Keychain item let agentmbx-auth read it with no macOS dialog ("check", no prompt)?
 * "set" (T908) shows the macOS dialog once per item that still asks; true only when a no-dialog read then succeeds,
 * which needs "Always Allow". null when the helper predates these commands or has no key.
 */
export declare function ownerKeyTrust(action: "check" | "set", helper?: string | null): Promise<boolean | null>;
/** T903: what is about to read the owner key, for the notice shown before a macOS dialog. T1117: the CLI's command word only; its
 *  arguments can hold private values, and the request's own summary already says what is signed. */
export declare function signRequester(): string;
/** T1117: the desktop notice's text. A notice outlives the terminal and can show on a locked screen, so it names the kind of
 *  request only; the full summary (recipients, subject) stays in the terminal and the helper's own prompt. */
export declare function signNotice(canonicalJson: string): string;
export declare function createOwnerKey(home: string, passphrase: string): string;
export declare function unlockOwnerKey(home: string, passphrase: string): KeyPair;
/** Read a passphrase from the controlling terminal with echo off. Throws when there is no terminal
 *  (e.g. an agent's Bash tool), which is the point: only a human at a keyboard can unlock the owner key. */
export declare function readPassphraseFromTTY(prompt: string): string;
export declare const ownerFingerprint: (home: string) => string | null;
/** Plain signing preview of the exact current session snapshot; no body, filenames or future-root wildcard. */
export declare function sessionClearanceSummary(r: SessionClearance): string;
/**
 * The one way to get an owner signature: sign `canonicalJson` (the exact bytes receivers verify) after the human
 * approves. The file backend asks for the passphrase on /dev/tty; the macOS keychain backend shows a Touch ID / password
 * prompt whose text the helper derives from `canonicalJson` itself. `summary` is shown on the terminal so the human
 * knows what they are signing.
 */
export declare function ownerSignCanonical(home: string, canonicalJson: string, summary: string): Promise<{
    sig: string;
    pub: string;
    fp: string;
}>;
