// T1195: address-v1. The vectors are the shared file of AgentMBX, Nexus and CLEO; change them only together with the spec.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { formatAddress, parseAddress, type CleoAddress } from "../src/address.ts";

const vectors = JSON.parse(readFileSync(new URL("./fixtures/address-v1-vectors.json", import.meta.url), "utf8")) as { valid: [string, ...string[]][]; invalid: string[] };
/** The parts in the order of the shared file: kind, owner, device, then agent or project, role and instance. */
const tuple = (a: CleoAddress): string[] => [a.kind, a.owner, ..."device" in a ? [a.device] : [], ..."agent" in a ? [a.agent] : "project" in a ? [a.project, a.role, ..."instance" in a && a.instance !== undefined ? [a.instance] : []] : []];

test("T1195: every shared vector is read as agreed, and written back as the same text", () => {
  assert.deepEqual([vectors.valid.length, vectors.invalid.length], [19, 112]);
  for (const [text, ...parts] of vectors.valid) {
    const a = parseAddress(text);
    assert.ok(a, text);
    assert.deepEqual(tuple(a), parts, text);
    assert.equal(formatAddress(a), text);
  }
  for (const text of vectors.invalid) assert.equal(parseAddress(text), null, JSON.stringify(text));
});

test("T1195: the addresses AgentMBX uses today are not Cleo addresses, and no parts are written that could not be read back", () => {
  for (const old of ["agentmbx-lead@macbook", "claude@nexus-acme", "pm-0123456789abcdef0123456789abcdef@macbook", "role:lead", "task:T12", "*", "owner@macbook"]) assert.equal(parseAddress(old), null, old);
  for (const bad of [{ kind: "cloud-agent", owner: "keaton", agent: "a.b" }, { kind: "cloud-agent", owner: "mini.keaton", agent: "ab" }, { kind: "namespace", owner: "Keaton" },
    { kind: "device-agent", owner: "keaton", device: "mini", agent: "owner" }, { kind: "device-project-role", owner: "keaton", device: "mini", project: "ab", role: "cd", instance: "" },
    // a dot inside a part would read back as other parts
    { kind: "device-project-role", owner: "keaton", device: "mini", project: "cleocode", role: "lead.dev" }, { kind: "device-project-role", owner: "keaton", device: "mini", project: "cleo.code", role: "lead" },
    { kind: "cloud-agent", owner: "keaton" }, { kind: "cloud-agent", owner: "keaton", agent: null }, { kind: "cloud-agent", owner: "keaton", agent: "ab", device: undefined, more: "x" }] as unknown as CleoAddress[])
    assert.throws(() => formatAddress(bad), /do not form a Cleo address/);
  assert.equal(parseAddress(undefined as unknown as string), null);
  // Beside the shared file: reserved agent names as project or device, and edges of the left side.
  for (const good of ["owner.dev@xy.nexus", "ab@nexus.xy.nexus", "ab@owner.xy.nexus", "ab.admin@xy.nexus"]) assert.equal(formatAddress(parseAddress(good)!), good);
  for (const bad of ["ab.cd@nexus.nexus", "ab.cd@ef.cleo.nexus", "ab.cd.a-@ef.xy.nexus", ".ab@xy.nexus", "ab.@xy.nexus", "ab@xy.nexus\r"]) assert.equal(parseAddress(bad), null, bad);
});

test("T1195: the package exports it as agentmbx/address, built and without any import", async () => {
  const pkg = JSON.parse(readFileSync("package.json", "utf8")) as { exports: Record<string, unknown> };
  assert.deepEqual(pkg.exports["./address"], { types: "./dist/types/address.d.ts", default: "./dist/address.js" });
  assert.ok(existsSync("dist/address.js") && existsSync("dist/types/address.d.ts"), "run npm run build first");
  assert.doesNotMatch(readFileSync("dist/address.js", "utf8"), /^import /m);
  const built = await import(pathToFileURL(resolve("dist/address.js")).href) as typeof import("../src/address.ts");
  assert.equal(built.parseAddress("claude@keaton.nexus")?.kind, "cloud-agent");
});
