// The owner key: Ed25519. Two backends:
// - "keychain" (macOS with AgentMBX.app): the private key lives in the login Keychain, readable only by
//   AgentMBX.app/Contents/MacOS/agentmbx-auth, which signs after a Touch ID / password prompt whose text it derives from
//   the bytes it signs. owner.json records the backend and the public key.
// - "file": owner.key, encrypted at rest with a passphrase (scrypt + AES-256-GCM). Unlocking needs the passphrase typed
//   on a real terminal (/dev/tty), which agent tool calls do not have.
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, readSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprint, generateKeyPair, signData, verifyData, type KeyPair } from "./crypto.ts";
import { installedAppPath } from "./service.ts";
import type { SessionClearance } from "./session-taint.ts";

const SCRYPT = { N: 1 << 17, r: 8, p: 1, maxmem: 256 * 1024 * 1024 };

export type OwnerBackend = "keychain" | "file";
interface OwnerFile { v: 1; backend?: "file"; public_key: string; kdf: "scrypt"; salt: string; iv: string; tag: string; ciphertext: string }
interface KeychainOwnerFile { v: 1; backend: "keychain"; public_key: string; created_at: string }

/** File backend: the encrypted key. */
export const ownerPath = (home: string) => join(home, "owner.key");
/** Keychain backend: the backend and the public key only (the private key never leaves the Keychain helper). */
export const ownerJsonPath = (home: string) => join(home, "owner.json");

export function ownerInfo(home: string): { backend: OwnerBackend; public_key: string; path: string } | null {
  if (existsSync(ownerPath(home))) return { backend: "file", public_key: (JSON.parse(readFileSync(ownerPath(home), "utf8")) as OwnerFile).public_key, path: ownerPath(home) };
  if (existsSync(ownerJsonPath(home))) {
    const f = JSON.parse(readFileSync(ownerJsonPath(home), "utf8")) as KeychainOwnerFile;
    if (f.backend !== "keychain") throw new Error(`${ownerJsonPath(home)}: unknown owner backend "${String(f.backend)}"`);
    return { backend: "keychain", public_key: f.public_key, path: ownerJsonPath(home) };
  }
  return null;
}

export function ownerPublicKey(home: string): string | null { return ownerInfo(home)?.public_key ?? null; }

// ---- keychain backend (macOS helper) ----------------------------------------------------------------------------
export const AUTH_HELPER = "agentmbx-auth";

/** The Keychain helper inside the installed AgentMBX.app (MBX_AUTH_HELPER overrides it, e.g. for tests), or null. */
export function authHelperPath(env: NodeJS.ProcessEnv = process.env, home = homedir(), platform: string = process.platform): string | null {
  if (env.MBX_AUTH_HELPER) return existsSync(env.MBX_AUTH_HELPER) ? env.MBX_AUTH_HELPER : null;
  if (platform !== "darwin") return null;
  return [join(installedAppPath(home), "Contents/MacOS", AUTH_HELPER), join("/Applications/AgentMBX.app/Contents/MacOS", AUTH_HELPER)]
    .find((p) => existsSync(p)) ?? null;
}

/** Keychain when the helper is available (macOS with AgentMBX.app, or MBX_AUTH_HELPER), otherwise the passphrase file. */
export const defaultOwnerBackend = (env: NodeJS.ProcessEnv = process.env, home = homedir(), platform: string = process.platform): OwnerBackend =>
  authHelperPath(env, home, platform) ? "keychain" : "file";

// helper exit codes (macos/Auth/main.swift)
const HELPER_EXIT: Record<number, string> = {
  2: "bad arguments", 3: "no owner key in the Keychain", 4: "an owner key already exists in the Keychain", 5: "the helper refused to sign this payload",
  6: "not approved (the Touch ID / password prompt was cancelled or failed, or Keychain access was denied)", 7: "Keychain error",
  8: "the Keychain holds a different owner key than this payload names",
  9: "no Touch ID / password prompt can be shown in this session (SSH or no GUI); run it at the Mac, or use: agentmbx owner init --backend file",
  124: "timed out waiting for the Touch ID / password prompt to be approved",
};
export const HELPER_NO_GUI = 9;

export interface HelperResult { code: number; stdout: string; stderr: string }

/** Run the Keychain helper. It may wait for the human at a Touch ID / password prompt, hence the long timeout.
 *  Never throws for a helper failure: a cancel, a Keychain denial or a timeout comes back as a nonzero `code`. */
export function runAuthHelper(helper: string, args: string[], timeoutMs = 5 * 60_000): Promise<HelperResult> {
  return new Promise((resolve) => {
    let p: ReturnType<typeof spawn>;
    try { p = spawn(helper, args, { stdio: ["ignore", "pipe", "pipe"] }); }
    catch (e) { resolve({ code: 127, stdout: "", stderr: `cannot run ${helper}: ${(e as Error).message}` }); return; }
    let stdout = "", stderr = "", timedOut = false, done = false;
    const finish = (r: HelperResult) => { if (!done) { done = true; clearTimeout(t); resolve(r); } };
    p.stdout!.on("data", (d: Buffer) => { stdout += d.toString("utf8"); });
    p.stderr!.on("data", (d: Buffer) => { stderr += d.toString("utf8"); });
    const t = setTimeout(() => { timedOut = true; p.kill("SIGTERM"); }, timeoutMs);
    p.on("error", (e) => finish({ code: 127, stdout, stderr: `cannot run ${helper}: ${e.message}` }));
    p.on("close", (code, signal) => finish(timedOut ? { code: 124, stdout, stderr: "" } : { code: code ?? (signal ? 128 : 1), stdout, stderr }));
  });
}

/** A helper failure as an Error with `helperExit` set (e.g. HELPER_NO_GUI), so callers can suggest the file backend. */
export const helperError = (what: string, r: HelperResult) =>
  Object.assign(new Error(`${what}: ${r.stderr.trim().replace(/^agentmbx-auth: /, "") || HELPER_EXIT[r.code] || `exit ${r.code}`}`), { helperExit: r.code });

const isRawKey = (b64: string) => /^[A-Za-z0-9+/]{43}=$/.test(b64) && Buffer.from(b64, "base64").length === 32;

/**
 * Create (or adopt) the owner key in the macOS Keychain through the helper, and record it in owner.json. When the Keychain
 * already holds an AgentMBX owner key (e.g. a second MBX_HOME on this Mac), it is adopted without a prompt; otherwise the
 * helper shows a Touch ID / password prompt and creates it.
 */
export async function createKeychainOwner(home: string, helper = authHelperPath(), initTimeoutMs = 5 * 60_000): Promise<{ publicKey: string; adopted: boolean }> {
  if (ownerInfo(home)) throw new Error("an owner key already exists on this host");
  if (!helper) throw new Error("the AgentMBX Keychain helper (AgentMBX.app/Contents/MacOS/agentmbx-auth) was not found");
  let adopted = true;
  let r = await runAuthHelper(helper, ["pubkey"], 30_000);
  if (r.code === 3) { adopted = false; r = await runAuthHelper(helper, ["init"], initTimeoutMs); }
  if (r.code !== 0) throw helperError(adopted ? "reading the Keychain owner key failed" : "creating the owner key failed", r);
  const pub = r.stdout.trim();
  if (!isRawKey(pub)) throw new Error(`the Keychain helper returned a malformed public key: ${JSON.stringify(pub.slice(0, 80))}`);
  const f: KeychainOwnerFile = { v: 1, backend: "keychain", public_key: pub, created_at: new Date().toISOString() };
  writeFileSync(ownerJsonPath(home), JSON.stringify(f, null, 1) + "\n", { mode: 0o600, flag: "wx" });
  return { publicKey: pub, adopted };
}

/** Can the helper show a Touch ID / password prompt in this session? False over SSH or without a GUI login. No prompt. */
export async function canPrompt(helper: string): Promise<{ ok: boolean; reason: string }> {
  const r = await runAuthHelper(helper, ["check"], 10_000);
  return r.code === 0 ? { ok: true, reason: "" } : { ok: false, reason: helperError("no prompt possible", r).message.replace(/^no prompt possible: /, "") };
}

/** Doctor check for the keychain backend: is the helper there, and does its key match owner.json? (No prompt.) */
export async function keychainOwnerStatus(home: string, helper = authHelperPath()): Promise<{ ok: boolean; detail: string; trusted?: boolean | null }> {
  const info = ownerInfo(home);
  if (info?.backend !== "keychain") return { ok: false, detail: "not a keychain owner" };
  if (!helper) return { ok: false, detail: "the Keychain helper (AgentMBX.app/Contents/MacOS/agentmbx-auth) is missing" };
  const r = await runAuthHelper(helper, ["pubkey"], 10_000);
  if (r.code !== 0) return { ok: false, detail: helperError("the Keychain helper", r).message };
  const got = r.stdout.trim();
  if (got !== info.public_key) return { ok: false, detail: `the Keychain holds owner key ${isRawKey(got) ? fingerprint(got) : "?"}, not ${fingerprint(info.public_key)}` };
  const trusted = await ownerKeyTrust("check", helper);
  return { ok: true, detail: helper, ...(trusted !== null ? { trusted } : {}) };
}

async function keychainSign(home: string, pub: string, canonicalJson: string, summary: string, quiet: boolean): Promise<string> {
  const helper = authHelperPath();
  if (!helper) throw new Error("the owner key is in the macOS Keychain, but AgentMBX.app's agentmbx-auth helper was not found (reinstall the app: agentmbx daemon install)");
  await requireTrustedKey(helper, "nothing was signed");
  const dir = mkdtempSync(join(tmpdir(), "agentmbx-sign-"));
  try {
    const file = join(dir, "payload.json");
    writeFileSync(file, canonicalJson, { mode: 0o600 });
    if (!quiet) process.stderr.write(`${summary}\nIf a Touch ID / password prompt appears, approve it to sign this (the prompt describes the same request).\n`);
    // T1147: nobody may be at this Mac. With autonomy on, the helper signs without a prompt, so check that last. A helper
    // command of its own would change its build, and macOS would then ask for "Always Allow" again.
    if (quiet && !(await ownerAutonomy("status")).on) throw new Error("owner signature not made: owner autonomy is off, so signing would open a prompt at this Mac");
    const r = await runAuthHelper(helper, ["sign", file]);
    if (r.code !== 0) throw helperError("owner signature not made", r);
    // T760: the helper reports a signature made under, or a session started by, the owner session; pass it on.
    for (const line of r.stderr.split("\n")) if (/^agentmbx-auth: (signed under|owner session started)/.test(line)) process.stderr.write(`${line}\n`);
    const sig = r.stdout.trim();
    if (!verifyData(pub, canonicalJson, sig))
      throw new Error(`the Keychain helper's signature does not verify against owner key ${fingerprint(pub)} (${ownerJsonPath(home)}); run: agentmbx doctor`);
    return sig;
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

/** T760: the Keychain helper's owner session. start prompts once; end and status never prompt. Keychain backend only. */
export async function ownerSession(action: "start" | "end" | "status"): Promise<{ until: string | null }> {
  const helper = authHelperPath();
  if (!helper) throw new Error("owner sessions need AgentMBX.app's agentmbx-auth helper (macOS Keychain owner key)");
  if (action === "status") await requireTrustedKey(helper, "cannot tell whether an owner session is active");
  const r = await runAuthHelper(helper, [`session-${action}`], action === "status" ? 10_000 : undefined);
  if (r.code !== 0) throw helperError(`owner session ${action} failed`, r);
  const out = r.stdout.trim();
  return { until: /^\d+$/.test(out) ? new Date(Number(out) * 1000).toISOString() : null };
}

/** T831: owner autonomy. on prompts once; then every recognised owner request signs with no prompt until off. Never prompts for off or status. */
export async function ownerAutonomy(action: "on" | "off" | "status"): Promise<{ on: boolean; trusted?: boolean | null }> {
  const helper = authHelperPath();
  if (!helper) throw new Error("owner autonomy needs AgentMBX.app's agentmbx-auth helper (macOS Keychain owner key)");
  if (action === "status") await requireTrustedKey(helper, "cannot tell whether owner autonomy is on");
  const r = await runAuthHelper(helper, [`autonomy-${action === "on" ? "start" : action === "off" ? "end" : "status"}`], action === "status" ? 10_000 : undefined);
  if (r.code !== 0) throw helperError(`owner autonomy ${action} failed`, r);
  const on = r.stdout.trim() === "on";
  // T903: autonomy removes the Touch ID step, but each signature still reads the key. Make the key trust the helper now,
  // while the owner is here, so later reads show no "wants to access key" dialog.
  return action === "on" && on ? { on, trusted: await ownerKeyTrust("set", helper) } : { on };
}

/**
 * T903: does the owner key's Keychain item let agentmbx-auth read it with no macOS dialog ("check", no prompt)?
 * "set" (T908) shows the macOS dialog once per item that still asks; true only when a no-dialog read then succeeds,
 * which needs "Always Allow". null when the helper predates these commands or has no key.
 */
export async function ownerKeyTrust(action: "check" | "set", helper = authHelperPath()): Promise<boolean | null> {
  if (!helper) return null;
  const r = await runAuthHelper(helper, [action === "set" ? "trust" : "trusted"], action === "set" ? undefined : 10_000);
  const out = r.stdout.trim();
  if (r.code !== 0) {
    if (action === "set" && !/usage/i.test(r.stderr)) throw helperError("trusting the owner key failed", r);
    return null; // a helper that predates T903 answers with its usage text
  }
  const result = out === "yes" || out === "trusted" ? true : out === "no" || out === "untrusted" ? false : null;
  // T908: a 0.5.86/0.5.87 helper prints "trusted" after rewriting only the access list; believe only a no-dialog read.
  return action === "set" && result === true ? ownerKeyTrust("check", helper) : result;
}

/** T1134: go on only when the helper proves it can read the owner key items with no macOS dialog. A failed, garbled or
 *  unsupported probe stops here too. Dialogs open only in the commands made for them: `owner init`, `owner trust`,
 *  `owner autonomy on` and `owner session start`. The helper itself also reads with dialogs off (quietRead). */
async function requireTrustedKey(helper: string, effect: string): Promise<void> {
  const trusted = await ownerKeyTrust("check", helper);
  if (trusted === true) return;
  throw new Error(trusted === false
    ? `${effect}: macOS no longer lets agentmbx-auth read your owner key without asking (a new helper build, or a locked login Keychain). At the Mac, run once: agentmbx owner trust, and choose "Always Allow"`
    : `${effect}: agentmbx-auth did not confirm that it can read your owner key without a macOS dialog. Run: agentmbx setup, then agentmbx doctor`);
}

// ---- file backend -----------------------------------------------------------------------------------------------
export function createOwnerKey(home: string, passphrase: string): string {
  if (ownerInfo(home)) throw new Error("owner key already exists");
  if (passphrase.length < 12) throw new Error("use a passphrase of at least 12 characters");
  const kp = generateKeyPair();
  const salt = randomBytes(16), iv = randomBytes(12);
  const key = scryptSync(passphrase, salt, 32, SCRYPT);
  const c = createCipheriv("aes-256-gcm", key, iv);
  const ct = Buffer.concat([c.update(kp.privateKey, "utf8"), c.final()]);
  const f: OwnerFile = { v: 1, backend: "file", public_key: kp.publicKey, kdf: "scrypt", salt: salt.toString("base64"), iv: iv.toString("base64"),
    tag: c.getAuthTag().toString("base64"), ciphertext: ct.toString("base64") };
  writeFileSync(ownerPath(home), JSON.stringify(f, null, 1) + "\n", { mode: 0o600, flag: "wx" });
  return kp.publicKey;
}

export function unlockOwnerKey(home: string, passphrase: string): KeyPair {
  const f = JSON.parse(readFileSync(ownerPath(home), "utf8")) as OwnerFile;
  const key = scryptSync(passphrase, Buffer.from(f.salt, "base64"), 32, SCRYPT);
  const d = createDecipheriv("aes-256-gcm", key, Buffer.from(f.iv, "base64"));
  d.setAuthTag(Buffer.from(f.tag, "base64"));
  try {
    const priv = Buffer.concat([d.update(Buffer.from(f.ciphertext, "base64")), d.final()]).toString("utf8");
    return { publicKey: f.public_key, privateKey: priv };
  } catch { throw new Error("wrong passphrase"); }
}

/** Read a passphrase from the controlling terminal with echo off. Throws when there is no terminal
 *  (e.g. an agent's Bash tool), which is the point: only a human at a keyboard can unlock the owner key. */
export function readPassphraseFromTTY(prompt: string): string {
  let fd: number;
  try { fd = openSync("/dev/tty", "r+"); } catch {
    throw new Error("owner commands need an interactive terminal (no /dev/tty). Run this yourself in Terminal, not through an agent.");
  }
  try {
    writeFileSync(fd, prompt);
    spawnSync("stty", ["-echo"], { stdio: [fd, "ignore", "ignore"] });
    const buf = Buffer.alloc(1024); let s = "";
    for (;;) {
      const n = readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      s += buf.subarray(0, n).toString("utf8");
      if (s.includes("\n")) break;
    }
    return s.split("\n")[0].replace(/\r$/, "");
  } finally {
    spawnSync("stty", ["echo"], { stdio: [fd, "ignore", "ignore"] });
    writeFileSync(fd, "\n");
    closeSync(fd);
  }
}

export const ownerFingerprint = (home: string) => { const p = ownerPublicKey(home); return p ? fingerprint(p) : null; };

/** Plain signing preview of the exact current session snapshot; no body, filenames or future-root wildcard. */
export function sessionClearanceSummary(r: SessionClearance): string {
  return `${r.effect === "clear" ? "Clear" : "Attest"} current exposures for ${r.exposure.cli} session ${r.exposure.session_id} on ${r.exposure.host}\n`
    + `Project ${r.project_key}; owner ${r.owner_fp}; generation ${r.exposure.generation}\n`
    + `${r.exposure.roots.length} current roots:\n${r.exposure.roots.map(x => `  ${x.source.message_id} sha256 ${x.source.content_sha256} since ${x.source.since}; raw ${x.raw_at === null ? "none" : new Date(x.raw_at).toISOString()}; derived ${x.derived_at === null ? "none" : new Date(x.derived_at).toISOString()}`).join("\n")}\n`
    + `Reason: ${r.reason}\nExpires ${r.exp}. Session-wide across this session's tasks; covers only this snapshot, never future exposures. No missing action class is granted and historical messages are not changed.`;
}

/**
 * The one way to get an owner signature: sign `canonicalJson` (the exact bytes receivers verify) after the human
 * approves. The file backend asks for the passphrase on /dev/tty; the macOS keychain backend shows a Touch ID / password
 * prompt whose text the helper derives from `canonicalJson` itself. `summary` is shown on the terminal so the human
 * knows what they are signing. `quiet`: the owner already answered elsewhere, so sign only when owner autonomy is on
 * right before. Best effort: if autonomy is switched off in that instant, the helper shows its prompt and signs nothing unanswered.
 */
export async function ownerSignCanonical(home: string, canonicalJson: string, summary: string, quiet = false): Promise<{ sig: string; pub: string; fp: string }> {
  const info = ownerInfo(home);
  if (!info) throw new Error("no owner key on this machine: run 'agentmbx owner init'");
  const pub = info.public_key;
  if (info.backend === "keychain") return { sig: await keychainSign(home, pub, canonicalJson, summary, quiet), pub, fp: fingerprint(pub) };
  if (quiet) throw new Error("this owner key needs its passphrase at this computer; nothing was signed");
  const kp = unlockOwnerKey(home, readPassphraseFromTTY(`${summary}\nOwner passphrase: `));
  return { sig: signData(kp.privateKey, canonicalJson), pub, fp: fingerprint(pub) };
}
