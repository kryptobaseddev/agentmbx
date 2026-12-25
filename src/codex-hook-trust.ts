import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  closeSync, constants, fsyncSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync,
  readSync, realpathSync, renameSync, writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { StringDecoder } from "node:string_decoder";
import { clearTimeout, setTimeout } from "node:timers";
import { hookCommand, resolveCommand, SETUP_HOOK_TIMEOUT_SEC, STOP_EVENTS } from "./setup.ts";
import { version } from "./version.ts";

/** Codex releases whose native hook trust was reviewed against the openai/codex source. 0.172.0 and 0.178.0 share one
 *  format: hooks/list keys are `<absolute hooks.json>:<snake_event>:<group>:<handler>`, currentHash is `sha256:` over the
 *  normalized declaration (0.178.0's new onFailure/includeWorkspaceRoots fields are omitted at their defaults), and
 *  config/batchWrite splits composite plugin `declaration/content` hashes. 0.179.0 (T920) leaves hook_key, declarations,
 *  plugin trust/fingerprint and the config write service unchanged; discovery only adds a managed-only mode and file-error
 *  warnings. 0.180.0 (T1028) also leaves them unchanged; config/batchWrite only adds a host feature-policy filter on
 *  `features.*` keys, and hooks gain slow/failed timing logs. Any other version is refused, never trusted. */
export const CODEX_VERSIONS: readonly string[] = ["0.172.0", "0.178.0", "0.179.0", "0.180.0"];
const MAX_FRAME = 8 * 1024 * 1024;
const MAX_MANIFEST = 64 * 1024;
const MAX_AGE = 30 * 60 * 1000;
const MANUAL = "Review hooks in Codex's native UI. Where native hooks are unavailable, use MCP mbx_whoami and mbx_catchup.";
const NATIVE_HASH = /^sha256:[a-f0-9]{64}$/;
const TRUST = ["managed", "untrusted", "trusted", "modified"];

type RecordValue = Record<string, unknown>;
const object = (value: unknown): value is RecordValue => !!value && typeof value === "object" && !Array.isArray(value);
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const canonical = (value: unknown): string => JSON.stringify(value, (_, item: unknown) =>
  object(item) ? Object.fromEntries(Object.keys(item).sort().map(key => [key, item[key]])) : item);
const digest = (value: unknown) => sha(canonical(value));

class NativeError extends Error {
  readonly conflict: boolean;
  constructor(method: string, error: RecordValue) {
    const conflict = error.code === -32600 && object(error.data) &&
      error.data.config_write_error_code === "configVersionConflict";
    const code = Number.isSafeInteger(error.code) ? String(error.code) : "unknown";
    super(`Codex ${method} rejected the request (RPC ${code}${conflict ? ", configVersionConflict" : ""}).${code === "-32601" ? ` ${MANUAL}` : ""}`);
    this.conflict = conflict;
  }
}

/** Requests are serial, with a byte limit, a deadline and bounded child cleanup. */
async function withServer<T>(options: Options, use: (rpc: Rpc, codexVersion: string) => Promise<T>): Promise<T> {
  const child = spawn(options.bin, ["app-server", "--listen", "stdio://"], {
    cwd: options.cwd, env: { ...process.env, CODEX_HOME: options.home }, stdio: ["pipe", "pipe", "ignore"],
  });
  const closed = new Promise<number | null>(done => child.once("close", done));
  const decoder = new StringDecoder("utf8");
  let buffer = "";
  let nextId = 0;
  let failure: Error | undefined;
  let pending: { id: number; method: string; resolve: (value: RecordValue) => void; reject: (error: Error) => void } | undefined;
  const fail = (message: string) => {
    failure ??= new Error(message);
    pending?.reject(failure);
  };
  child.on("error", () => fail("Could not launch Codex app-server."));
  child.stdin.on("error", () => fail("Codex app-server input closed."));
  child.stdout.on("error", () => fail("Codex app-server output failed."));
  child.stdout.on("end", () => { if (pending) fail("Codex app-server closed before replying (EOF)."); });
  child.stdout.on("data", (chunk: Buffer) => {
    if (failure) return;
    buffer += decoder.write(chunk);
    if (Buffer.byteLength(buffer) > MAX_FRAME) return fail("Codex app-server response exceeded the size limit.");
    let end: number;
    while ((end = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      if (!line.trim()) continue;
      let message: unknown;
      try { message = JSON.parse(line); }
      catch { return fail("Invalid JSON from Codex app-server."); }
      if (!object(message)) return fail("Invalid Codex app-server message.");
      if (typeof message.method === "string" && !("id" in message)) continue;
      if (!pending || message.id !== pending.id) return fail("Unexpected Codex app-server message.");
      const request = pending;
      pending = undefined;
      if (object(message.error) && Number.isSafeInteger(message.error.code) && !("result" in message))
        request.reject(new NativeError(request.method, message.error));
      else if (object(message.result) && !("error" in message)) request.resolve(message.result);
      else request.reject(new Error("Malformed Codex app-server reply."));
    }
  });

  const timeout = options.timeoutMs;
  const rpc: Rpc = async (method, params) => {
    if (failure) throw failure;
    const id = ++nextId;
    const timer = setTimeout(() => fail(`Codex ${method} timed out.`), timeout);
    try {
      return await new Promise<RecordValue>((resolve, reject) => {
        pending = { id, method, resolve, reject };
        child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
      });
    } finally {
      clearTimeout(timer);
      pending = undefined;
    }
  };

  try {
    const init = await rpc("initialize", {
      clientInfo: { name: "agentmbx", version: version() }, capabilities: { experimentalApi: true },
    });
    const codexVersion = typeof init.userAgent === "string" ? /^agentmbx\/(\S+) /.exec(init.userAgent)?.[1] : undefined;
    if (init.codexHome !== options.home || !codexVersion || !CODEX_VERSIONS.includes(codexVersion)) {
      throw new Error(`Unsupported Codex version${codexVersion ? ` ${codexVersion}` : ""} or Codex home mismatch. Native enrollment supports Codex ${CODEX_VERSIONS.join(", ")}. ${MANUAL}`);
    }
    child.stdin.write('{"method":"initialized"}\n');
    const result = await use(rpc, codexVersion);
    if (failure) throw failure;
    child.stdin.end();
    const code = await new Promise<number | null | undefined>(done => {
      const timer = setTimeout(() => done(undefined), timeout);
      void closed.then(code => { clearTimeout(timer); done(code); });
    });
    if (code !== 0 || failure) throw new Error("Codex app-server did not close cleanly.");
    return result;
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    child.stdin.destroy();
    child.stdout.destroy();
  }
}

type Rpc = (method: string, params: RecordValue) => Promise<RecordValue>;
type Options = { bin: string; home: string; cwd: string; command: string[]; timeoutMs: number };
type Hook = {
  key: string; eventName: string; source: "user"; sourcePath: string; handlerType: "command";
  command: string; timeoutSec: number; matcher: null; async: false; enabled: true; isManaged: false;
  currentHash: string; trustStatus: string;
};
type Manifest = {
  schema: 1; reviewedProtocol: "codex-app-server-experimental"; codexVersion: string; agentmbxVersion: string;
  codexHome: string; cwd: string; inspectedAt: string; configVersion: string; hooks: Hook[];
  manualReviewRequired: boolean; otherHooksNeedingReview: number;
};

function definition(hook: Hook) {
  const { trustStatus: _trustStatus, ...rest } = hook;
  return rest;
}

async function inventory(rpc: Rpc, options: Options, codexVersion: string) {
  const { home, cwd, command } = options;
  const configPath = join(home, "config.toml");
  const sourcePath = join(home, "hooks.json");
  const config = await rpc("config/read", { cwd, includeLayers: true });
  const listed = await rpc("hooks/list", { cwds: [cwd] });
  if (!object(config.config) || !Array.isArray(config.layers) || !Array.isArray(listed.data) || listed.data.length !== 1)
    throw new Error(`Unsupported Codex inventory response. ${MANUAL}`);
  if (object(config.config.features) && config.config.features.hooks === false)
    throw new Error(`Native hooks are disabled. ${MANUAL}`);
  const entry: unknown = listed.data[0];
  if (!object(entry) || entry.cwd !== cwd || !Array.isArray(entry.hooks) ||
      !Array.isArray(entry.errors) || entry.errors.length || !Array.isArray(entry.warnings) || entry.warnings.length)
    throw new Error(`Codex hook inventory is incomplete or reported diagnostics. ${MANUAL}`);

  const layers: unknown[] = config.layers;
  const validated = layers.map(layer => {
    if (!object(layer) || !object(layer.name) || typeof layer.name.type !== "string" ||
        typeof layer.version !== "string" || !object(layer.config))
      throw new Error(`Unsupported Codex config layer. ${MANUAL}`);
    return { name: layer.name, version: layer.version, disabledReason: layer.disabledReason, config: layer.config };
  });
  const userLayers = validated.filter(layer => layer.name.type === "user");
  const user = userLayers[0];
  if (userLayers.length !== 1 || user.name.file !== configPath || user.name.profile != null ||
      user.disabledReason != null || !NATIVE_HASH.test(user.version) || realpathSync(configPath) !== configPath ||
      realpathSync(sourcePath) !== sourcePath)
    throw new Error(`Codex inventory is outside the base user config and hooks scope. ${MANUAL}`);

  const keys = new Set<string>();
  const rows = (entry.hooks as unknown[]).map(row => {
    if (!object(row) || typeof row.key !== "string" || keys.has(row.key) ||
        typeof row.currentHash !== "string" || !row.currentHash ||
        typeof row.trustStatus !== "string" || !TRUST.includes(row.trustStatus))
      throw new Error(`Malformed Codex hook metadata. ${MANUAL}`);
    keys.add(row.key);
    return { ...row, key: row.key, currentHash: row.currentHash, trustStatus: row.trustStatus };
  });
  const hooks: Hook[] = STOP_EVENTS.map(([event, subcommand]) => {
    const eventName = event[0].toLowerCase() + event.slice(1);
    const expected = hookCommand(command, subcommand, "codex");
    const matching = rows.filter(row => Reflect.get(row, "eventName") === eventName && Reflect.get(row, "command") === expected);
    const row: RecordValue & { key: string; currentHash: string; trustStatus: string } = matching[0];
    const nativeEvent = eventName.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);
    const prefix = `${sourcePath}:${nativeEvent}:`;
    if (matching.length !== 1 || row.source !== "user" || row.sourcePath !== sourcePath ||
        !row.key.startsWith(prefix) || !/^\d+:\d+$/.test(row.key.slice(prefix.length)) ||
        row.handlerType !== "command" || row.matcher !== null || row.async !== false || row.enabled !== true ||
        row.isManaged !== false || row.pluginId !== null || row.environmentId !== null ||
        row.statusMessage !== null || row.additionalContextLimit !== null ||
        row.timeoutSec !== SETUP_HOOK_TIMEOUT_SEC || !NATIVE_HASH.test(row.currentHash) || row.trustStatus === "managed")
      throw new Error(`Expected one unchanged AgentMBX ${event} definition in the Codex user hooks file. ${MANUAL}`);
    return {
      key: row.key, eventName, source: "user", sourcePath, handlerType: "command", command: expected,
      timeoutSec: SETUP_HOOK_TIMEOUT_SEC, matcher: null, async: false, enabled: true, isManaged: false,
      currentHash: row.currentHash, trustStatus: row.trustStatus,
    };
  });
  const selected = new Set(hooks.map(hook => hook.key));
  const other = rows.filter(row => !selected.has(row.key));
  const otherHooksNeedingReview = other.filter(row => row.trustStatus === "untrusted" || row.trustStatus === "modified").length;
  const edits = Object.fromEntries(hooks.map(hook => [hook.key, { trusted_hash: hook.currentHash }]));
  const hookConfig = user.config.hooks ?? {};
  const state = object(hookConfig) ? hookConfig.state ?? {} : undefined;
  if (!object(hookConfig) || !object(state)) throw new Error("Unexpected shape for native hooks.state.");
  const nextState = { ...state };
  for (const [key, value] of Object.entries(edits)) {
    if (key in state && !object(state[key])) throw new Error("Unexpected shape for a selected native hooks.state entry.");
    nextState[key] = { ...(object(state[key]) ? state[key] : {}), ...value };
  }
  const layerDigest = (next: boolean) => digest(validated.map(layer => layer === user
    ? { ...layer, version: undefined, config: next ? { ...user.config, hooks: { ...hookConfig, state: nextState } } : user.config }
    : layer));
  return {
    hooks, codexVersion, configVersion: user.version, otherHooksNeedingReview, edits,
    otherDigest: digest(other), configDigest: layerDigest(false), expectedConfigDigest: layerDigest(true),
    trusted: hooks.every(hook => hook.trustStatus === "trusted"),
    // Codex 0.172.0 and 0.178.0 split legacy composite hashes anywhere in the table on write.
    wouldMigrateHookState: Object.values(state).some(entry =>
      object(entry) && typeof entry.trusted_hash === "string" && entry.trusted_hash.includes("/")),
    persisted: hooks.every(hook => {
      const entry = state[hook.key];
      return object(entry) && entry.trusted_hash === hook.currentHash;
    }),
  };
}

type Inventory = Awaited<ReturnType<typeof inventory>>;

function manifestFor(options: Options, current: Inventory): Manifest {
  return {
    schema: 1, reviewedProtocol: "codex-app-server-experimental", codexVersion: current.codexVersion,
    agentmbxVersion: version(), codexHome: options.home, cwd: options.cwd, inspectedAt: new Date().toISOString(),
    configVersion: current.configVersion, hooks: current.hooks,
    manualReviewRequired: !current.trusted || current.otherHooksNeedingReview > 0,
    otherHooksNeedingReview: current.otherHooksNeedingReview,
  };
}

function readJson(path: string, privateFile = false): { bytes: Buffer; value: RecordValue } {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (privateFile ? constants.O_NOFOLLOW : 0));
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_MANIFEST || (privateFile && (stat.mode & 0o077 || stat.uid !== process.getuid?.())))
      throw new Error("Expected a regular, bounded manifest or private receipt file.");
    const raw = Buffer.alloc(MAX_MANIFEST + 1);
    let size = 0;
    while (size < raw.length) {
      const count = readSync(fd, raw, size, raw.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > MAX_MANIFEST) throw new Error("Manifest or receipt exceeded the size limit.");
    const bytes = raw.subarray(0, size);
    let value: unknown;
    try { value = JSON.parse(bytes.toString("utf8")); }
    catch { throw new Error("Invalid manifest or receipt JSON."); }
    if (!object(value)) throw new Error("Invalid manifest or receipt object.");
    return { bytes, value };
  } finally { closeSync(fd); }
}

type Receipt = {
  schema: 1; id: string; state: "prepared" | "applied" | "verified" | "refused" | "outcome-unknown";
  at: string; manifestSha256: string; configVersion: string; expectedConfigDigest: string; configDigest: string; otherDigest: string;
  nativeVersion?: string; error?: string; concurrentDrift?: boolean;
};

function syncDir(path: string) {
  const fd = openSync(path, "r");
  try { fsyncSync(fd); } finally { closeSync(fd); }
}

function saveReceipt(dir: string, receipt: Receipt, first = false) {
  const pending = join(dir, "pending.json");
  const file = first ? pending : join(dir, `${randomUUID()}.tmp`);
  const fd = openSync(file, "wx", 0o600);
  try {
    writeFileSync(fd, JSON.stringify(receipt, null, 2) + "\n");
    fsyncSync(fd);
  } finally { closeSync(fd); }
  if (!first) renameSync(file, pending);
  syncDir(dir);
}

function finishReceipt(dir: string, receipt: Receipt) {
  saveReceipt(dir, receipt);
  const path = join(dir, `${receipt.id}.json`);
  renameSync(join(dir, "pending.json"), path);
  syncDir(dir);
  return path;
}

function priorReceipt(dir: string) {
  try { return readJson(join(dir, "pending.json"), true).value; }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

function verifyPrivateDir(dir: string, create = false) {
  if (create) {
    try { mkdirSync(dir, { mode: 0o700 }); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  }
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (stat && (!stat.isDirectory() || stat.mode & 0o077 || stat.uid !== process.getuid?.()))
    throw new Error("Expected a private, user-owned Codex enrollment receipt directory.");
}

function matchesManifest(reviewed: RecordValue, current: Inventory, options: Options) {
  const { schema, reviewedProtocol, codexVersion, agentmbxVersion, codexHome, cwd } = manifestFor(options, current);
  if (reviewed.schema !== schema || reviewed.reviewedProtocol !== reviewedProtocol ||
      reviewed.codexVersion !== codexVersion || reviewed.agentmbxVersion !== agentmbxVersion ||
      reviewed.codexHome !== codexHome || reviewed.cwd !== cwd ||
      typeof reviewed.configVersion !== "string" || !NATIVE_HASH.test(reviewed.configVersion) ||
      typeof reviewed.inspectedAt !== "string" || !Number.isFinite(Date.parse(reviewed.inspectedAt)) ||
      !Array.isArray(reviewed.hooks) || reviewed.hooks.length !== current.hooks.length)
    return false;
  return current.hooks.every((hook, i) => {
    const row: unknown = (reviewed.hooks as unknown[])[i];
    if (!object(row) || typeof row.trustStatus !== "string" || !TRUST.includes(row.trustStatus) || row.trustStatus === "managed")
      return false;
    const { trustStatus: _trustStatus, ...rest } = row;
    return digest(rest) === digest(definition(hook));
  });
}

function readiness(current: Inventory) {
  return {
    agentmbxHooksTrusted: current.trusted,
    manualReviewRequired: !current.trusted || current.otherHooksNeedingReview > 0,
    otherHooksNeedingReview: current.otherHooksNeedingReview,
  };
}

function preservation(current: Inventory, expected: RecordValue, uncertain = false) {
  return {
    otherHooksChanged: current.otherDigest !== expected.otherDigest,
    configChanged: (current.configDigest !== expected.expectedConfigDigest &&
      !(uncertain && current.configDigest === expected.configDigest)) ||
      (!uncertain && expected.nativeVersion !== undefined && expected.nativeVersion !== current.configVersion),
  };
}

/** Inspect or enroll exactly the four AgentMBX user hooks through native Codex RPC. */
export async function codexHooks(
  action: { inspect: true } | { manifest: string; sha256: string },
  overrides: Partial<Options> = {},
) {
  const reviewed = "manifest" in action ? readJson(action.manifest) : undefined;
  const reviewedHash = reviewed && sha(reviewed.bytes);
  if ("sha256" in action && (!/^[a-f0-9]{64}$/.test(action.sha256) || action.sha256 !== reviewedHash))
    throw new Error("Reviewed manifest SHA-256 does not match.");
  const options: Options = {
    bin: "codex", home: process.env.CODEX_HOME?.trim() || join(homedir(), ".codex"),
    cwd: process.cwd(), command: resolveCommand(), timeoutMs: 5000, ...overrides,
  };
  if (!isAbsolute(options.home)) throw new Error("CODEX_HOME must be absolute for native hook review.");
  options.home = realpathSync(options.home);
  options.cwd = realpathSync(resolve(options.cwd));
  const scan = () => withServer(options, (rpc, codexVersion) => inventory(rpc, options, codexVersion));
  const dir = join(options.home, "agentmbx-hook-enrollment");
  const pending = join(dir, "pending.json");
  if (!reviewed || !reviewedHash) return manifestFor(options, await scan());

  verifyPrivateDir(dir);
  let receipt: Receipt | undefined;
  let nativeRefusal: NativeError | undefined;
  try {
    const result = await withServer(options, async (rpc, codexVersion) => {
      const prior = priorReceipt(dir);
      let current: Inventory;
      try { current = await inventory(rpc, options, codexVersion); }
      catch (error) {
        if (!prior) throw error;
        return {
          status: "outcome-unknown", operation: "read-only-reconciliation", receipt: pending,
          detail: `The pending receipt was retained because fresh inventory failed. ${(error as Error).message}`,
        } as const;
      }
      if (prior) {
        const sameReview = prior.manifestSha256 === reviewedHash && matchesManifest(reviewed.value, current, options);
        const status = sameReview && current.trusted && current.persisted ? "verified" : "outcome-unknown";
        const changes = sameReview ? preservation(current, prior, status !== "verified") : undefined;
        return {
          status, operation: "read-only-reconciliation", receipt: pending, ...readiness(current),
          ...changes, concurrentDrift: !!(changes?.otherHooksChanged || changes?.configChanged),
          detail: "The pending receipt was retained. Review it before further enrollment.",
        } as const;
      }
      if (!matchesManifest(reviewed.value, current, options))
        throw new Error("Reviewed manifest identity or exact hook definitions changed. Inspect and review again.");
      if (current.trusted) return { status: "verified", operation: "no-op", ...readiness(current) } as const;
      if (current.wouldMigrateHookState)
        throw new Error(`Codex would also migrate existing hook state during the write. ${MANUAL}`);
      const age = Date.now() - Date.parse(String(reviewed.value.inspectedAt));
      if (age < 0 || age > MAX_AGE || current.configVersion !== reviewed.value.configVersion ||
          digest(current.hooks) !== digest(reviewed.value.hooks))
        throw new Error("Reviewed inventory is stale. Inspect and review again.");

      verifyPrivateDir(dir, true);
      syncDir(options.home);
      const prepared: Receipt = {
        schema: 1, id: randomUUID(), state: "prepared", at: new Date().toISOString(),
        manifestSha256: reviewedHash, configVersion: current.configVersion,
        expectedConfigDigest: current.expectedConfigDigest, configDigest: current.configDigest, otherDigest: current.otherDigest,
      };
      saveReceipt(dir, prepared, true);
      receipt = prepared;
      let native: RecordValue;
      try {
        native = await rpc("config/batchWrite", {
          edits: [{ keyPath: "hooks.state", value: current.edits, mergeStrategy: "upsert" }],
          filePath: null, expectedVersion: current.configVersion, reloadUserConfig: true,
        });
      } catch (error) {
        if (error instanceof NativeError && error.conflict) nativeRefusal = error;
        throw error;
      }
      if ((native.status !== "ok" && native.status !== "okOverridden") ||
          native.filePath !== join(options.home, "config.toml") ||
          typeof native.version !== "string" || !NATIVE_HASH.test(native.version))
        throw new Error("Malformed Codex config/batchWrite acknowledgement.");
      receipt = { ...receipt, state: "applied", nativeVersion: native.version };
      saveReceipt(dir, receipt);
    });
    if (result) return result;
    if (!receipt) throw new Error("Missing enrollment receipt.");
    const fresh = await scan();
    if (!matchesManifest(reviewed.value, fresh, options) || !fresh.trusted || !fresh.persisted)
      throw new Error("Fresh Codex inventory could not verify the reviewed hooks as trusted.");
    const changes = preservation(fresh, { ...receipt });
    const concurrentDrift = changes.otherHooksChanged || changes.configChanged;
    const path = finishReceipt(dir, { ...receipt, state: "verified", concurrentDrift });
    return { status: "verified", operation: "enrolled", receipt: path, ...readiness(fresh), ...changes, concurrentDrift } as const;
  } catch (error) {
    if (!receipt) throw error;
    const reason = error instanceof Error ? error.message : "Unknown enrollment failure.";
    if (nativeRefusal) {
      const path = finishReceipt(dir, { ...receipt, state: "refused", error: nativeRefusal.message });
      return { status: "refused", receipt: path, detail: nativeRefusal.message } as const;
    }
    // A failed receipt update leaves the earlier durable receipt in place.
    try { saveReceipt(dir, { ...receipt, state: "outcome-unknown", error: reason }); }
    catch { /* preserve the durable prepared or applied receipt */ }
    return {
      status: "outcome-unknown", receipt: pending,
      detail: `${reason} Run enrollment with the original reviewed manifest for read-only reconciliation.`,
    } as const;
  }
}
