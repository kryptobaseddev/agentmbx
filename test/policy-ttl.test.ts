// T817 (owner decision D055, superseding D045/T639): every level, yolo included, accepts an explicit
// --ttl never (makePolicy is the single choke point for `policy set` and `policy renew`). A finite yolo
// keeps its 8 h default and 168 h max. Doctor reports a stored permanent yolo grant as a standing warn
// with its id and the revoke command, and never revokes it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonical, fingerprint, generateKeyPair, signData } from "../src/crypto.ts";
import { MbxNode } from "../src/node.ts";
import { acceptSigned, makePolicy, makeRevocation, type AnyRecord, type PolicyRecord } from "../src/policy.ts";
import { nonExpiringYoloPolicies } from "../src/doctor.ts";

const H = 3_600_000;
const ownerKey = generateKeyPair();

function fixture(t: { after(fn: () => void): void }) {
  const home = mkdtempSync(join(tmpdir(), "mbx-t639-"));
  writeFileSync(join(home, "owner.json"), JSON.stringify({ backend: "keychain", public_key: ownerKey.publicKey }), { mode: 0o600 });
  const n = new MbxNode(home, { host: "alpha" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  const accept = (rec: AnyRecord) => acceptSigned(n.store.db, { rec, sig: signData(ownerKey.privateKey, canonical(rec)) }, "alpha");
  return { n, accept };
}

const base = (level: PolicyRecord["level"], exp: string | null): PolicyRecord =>
  ({ v: 1, type: "policy", id: `ttl-${level}-${exp === null ? "never" : "finite"}-${Math.random().toString(36).slice(2, 8)}`,
    level, classes: level === "yolo" ? ["permissions"] : ["read"],
    to: { agents: ["trusted-worker"], hosts: ["alpha"] }, from: { hosts: ["local"], agents: ["*"] },
    iat: new Date().toISOString(), exp, owner_fp: fingerprint(ownerKey.publicKey) });

test("makePolicy accepts a non-expiring yolo policy (D055); finite yolo keeps its 8 h default and 168 h cap", () => {
  const grab = (fn: () => unknown): Error => { try { fn(); } catch (e) { return e as Error; } throw new Error("expected a refusal"); };
  for (const level of ["ask", "collaborate", "autonomous", "yolo"] as const) {
    const rec = makePolicy({ level, agents: ["w"], hosts: ["alpha"], ownerPub: ownerKey.publicKey, ttlMs: null });
    assert.equal(rec.exp, null, `${level} may never expire`);
  }
  for (const ttlMs of [169 * H, 200 * H]) {
    const yoloErr = grab(() => makePolicy({ level: "yolo", agents: ["w"], hosts: ["alpha"], ownerPub: ownerKey.publicKey, ttlMs }));
    assert.match(yoloErr.message, /yolo policies last at most 168 h \(or use --ttl never\)/);
  }
  const askErr = grab(() => makePolicy({ level: "ask", agents: ["w"], hosts: ["alpha"], ownerPub: ownerKey.publicKey, ttlMs: 721 * H }));
  assert.match(askErr.message, /or use --ttl never/);
  const now = new Date("2026-12-16T00:00:00Z");
  const dflt = makePolicy({ level: "yolo", agents: ["w"], hosts: ["alpha"], ownerPub: ownerKey.publicKey, now });
  assert.equal(Date.parse(dflt.exp!) - now.getTime(), 8 * H, "yolo without an explicit ttl keeps its 8 h default");
});

test("a stored non-expiring yolo verifies; doctor reports it as a standing warn with its id and the revoke command", async t => {
  const { n, accept } = fixture(t);
  const rec = base("yolo", null);
  assert.equal(accept(rec), null, "acceptSigned stores and verifies an exp:null yolo record");
  const [check] = nonExpiringYoloPolicies(n);
  assert.equal(check?.id, "yolo-policy-no-expiry");
  assert.equal(check.level, "warn");
  assert.equal(check.subject, rec.id);
  assert.match(check.label, new RegExp(`permanent YOLO grant ${rec.id} never expires`));
  assert.match(check.label, /D055/);
  assert.match(check.fix!, new RegExp(`agentmbx policy revoke ${rec.id} `));
  assert.match(check.fix!, /agentmbx policy revoke --all/);
});

test("doctor stays silent for a never-expiring non-yolo record, a finite yolo, a revoked one and a non-current-owner one", async t => {
  const { n, accept } = fixture(t);
  const askNever = base("ask", null), yoloFinite = base("yolo", new Date(Date.now() + H).toISOString());
  assert.equal(accept(askNever), null);
  assert.equal(accept(yoloFinite), null);
  const yoloNever = base("yolo", null);
  assert.equal(accept(yoloNever), null);
  assert.equal(accept(makeRevocation(yoloNever.id, ownerKey.publicKey)), null);
  // a record this host keeps only as evidence (its owning principal is no longer the current owner)
  const evidence = base("yolo", null);
  assert.equal(accept(evidence), null);
  n.store.db.prepare("UPDATE principals SET role='peer-owner' WHERE role='owner'").run();
  assert.deepEqual(nonExpiringYoloPolicies(n), []);
});
