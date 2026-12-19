import { test } from "node:test";
import assert from "node:assert/strict";
import { taskScopeLine } from "../src/node.ts";
import { canonical, fingerprint, generateKeyPair, ulid } from "../src/crypto.ts";
import { buildEnvelope, checkShape, parseMeta, signEnvelope, verifyEnvelope, type Envelope } from "../src/envelope.ts";

test("canonical JSON sorts keys and drops undefined", () => {
  assert.equal(canonical({ b: 1, a: [1, { d: 2, c: undefined }], z: null }), '{"a":[1,{"d":2}],"b":1,"z":null}');
});

test("ulid is 26 chars and sortable within a millisecond", () => {
  const ids = Array.from({ length: 50 }, () => ulid(1_700_000_000_000));
  assert.ok(ids.every((i) => i.length === 26));
  assert.deepEqual([...ids].sort(), ids);
});

test("signed envelope verifies; tampering or wrong key fails", () => {
  const host = generateKeyPair(), other = generateKeyPair();
  const e = signEnvelope(buildEnvelope({ from: "a@h1", to: ["b@h2"], subject: "hi", body: "hello @b /claim T123 #infra" }), "h1", host.publicKey, host.privateKey);
  assert.equal(checkShape(e), null);
  assert.ok(verifyEnvelope(e, host.publicKey));
  assert.ok(!verifyEnvelope({ ...e, body: "hello (edited)" }, host.publicKey));
  assert.ok(!verifyEnvelope({ ...e, from: "mallory@h1" }, host.publicKey));
  assert.ok(!verifyEnvelope(e, other.publicKey));
  assert.equal(e.sig!.key, fingerprint(host.publicKey));
});

test("metadata parser", () => {
  const m = parseMeta("@web-dev please /claim T1925 and /done T1902 #Release (cc @api-dev@linuxbox)");
  assert.deepEqual(m.mentions, ["web-dev", "api-dev@linuxbox"]);
  assert.deepEqual(m.directives, ["claim", "done"]);
  assert.deepEqual(m.tags, ["release"]);
  assert.deepEqual(m.task_refs, ["T1925", "T1902"]);
});

test("T894: task refs carry their project; a bare ref is the sender's and labelled so", () => {
  const body = "agentmbx T894 binds to cleocode T15150; see cleo-nexus:T263 and T15150 again, then T893.";
  const m = parseMeta(body, { project: "github.com/kryptobaseddev/agentmbx.git", known: ["cleocode", "agentmbx"] });
  assert.deepEqual(m.task_refs, ["T894", "T15150", "T263", "T893"]);
  assert.deepEqual(m.task_scopes, [
    { ref: "T894", project: "agentmbx", via: "named" },
    { ref: "T15150", project: "cleocode", via: "named" },
    { ref: "T263", project: "cleo-nexus", via: "qualified" },
    { ref: "T15150", project: "agentmbx", via: "sender" },
    { ref: "T893", project: "agentmbx", via: "sender" },
  ]);
  // an unknown word before a ref never qualifies it; no sender project leaves it unnamed
  assert.deepEqual(parseMeta("please do T12").task_scopes, [{ ref: "T12", via: "sender" }]);
  assert.equal(parseMeta("no refs here").task_scopes, undefined);
  // the scopes are signed meta and the shape check refuses forged ones
  const e = buildEnvelope({ from: "a@h", to: ["b@h"], subject: "s", body, project: "/x/axiom-app", known_projects: ["cleocode"] });
  assert.equal(e.meta.task_scopes?.[0]?.project, "axiom-app");
  assert.equal(checkShape(e), null);
  assert.equal(taskScopeLine(e), "tasks: axiom-app:T894 (sender's project), cleocode:T15150, cleo-nexus:T263, axiom-app:T15150 (sender's project), axiom-app:T893 (sender's project)");
  assert.equal(checkShape({ ...e, meta: { ...e.meta, task_scopes: [{ ref: "X1", via: "sender" }] } } as unknown as Envelope), "bad meta.task_scopes");
  assert.equal(checkShape({ ...e, meta: { ...e.meta, task_scopes: [{ ref: "T12", project: "a b", via: "named" }] } } as unknown as Envelope), "bad meta.task_scopes");
});

test("oversized body and missing subject are rejected", () => {
  assert.throws(() => buildEnvelope({ from: "a@h", to: ["b@h"], subject: "", body: "x" }));
  assert.throws(() => buildEnvelope({ from: "a@h", to: ["b@h"], subject: "s", body: "x".repeat(300_000) }));
});
