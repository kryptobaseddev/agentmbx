// H2 (relay-cf CLIENT-HOOKS.md): relay-issued identity leases. A remote agent's owner-enrolled key renews a short lease from
// the relay; sends attach it with a session signature; receivers verify owner -> enrolment -> relay -> lease -> session offline.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, statSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { execFile, spawnSync } from "node:child_process";
import { createServer, type Server } from "node:http";
import { promisify } from "node:util";
import type { AddressInfo } from "node:net";
import { MbxNode } from "../src/node.ts";
import { canonical, generateKeyPair, signData, verifyData, type KeyPair } from "../src/crypto.ts";
import { acceptSigned, makePolicy } from "../src/policy.ts";
import { checkShape, signEnvelope, type Envelope } from "../src/envelope.ts";
import { createOwnerKey, ownerPublicKey, unlockOwnerKey } from "../src/owner.ts";
import { flushOutbox, startServer } from "../src/http.ts";
import { agentKeyInit, attachRelayLease, checkRelayLease, currentLease, makeEnrolment, pinnedRelayKey, renewDueLeases, renewLease, saveLease, storedLease, verifyLeaseChain, type RelayIdentityLease, type StoredLease } from "../src/relay-lease.ts";

process.env.MBX_NO_DESKTOP = "1";
const CLI = resolve("bin/agentmbx.js");
const PASS = "test-only-passphrase";
const RELAY = "https://relay.example/p/vida";

/** A relay-cf lease for an enrolment, signed by a relay key (what POST /v2/agents/lease answers). */
function mintLease(relayKey: KeyPair, enr: { rec: ReturnType<typeof makeEnrolment>; sig: string }, session: string, o: { iat?: number; ttlS?: number } = {}) {
  const iat = o.iat ?? Date.now();
  const lease: RelayIdentityLease = { v: 1, type: "relay-identity-lease", project: enr.rec.project, relay_pubkey: relayKey.publicKey, enrolment_id: enr.rec.id, owner_fp: enr.rec.iss,
    agent: enr.rec.agent, host: enr.rec.host, agent_pub: enr.rec.agent_pub, session_pub: session, caps: [...enr.rec.caps].sort(), iat: new Date(iat).toISOString(), exp: new Date(iat + (o.ttlS ?? 900) * 1000).toISOString(), nonce: "n" + iat };
  return { lease, sig: signData(relayKey.privateKey, canonical(lease)) };
}

async function world(t: { after: (fn: () => unknown) => void }) {
  const up = async (host: string) => {
    const home = mkdtempSync(join(tmpdir(), "mbx-rlease-"));
    const n = new MbxNode(home, { host, bind: "127.0.0.1", port: 0 });
    const s: Server = await startServer(n, 0, "127.0.0.1");
    t.after(async () => { await new Promise<void>((r) => s.close(() => r())); n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
    return { n, home, addr: "127.0.0.1:" + (s.address() as AddressInfo).port };
  };
  const mac = await up("mac"), box = await up("box");
  createOwnerKey(mac.home, PASS); mac.n.syncOwner();
  const owner = unlockOwnerKey(mac.home, PASS);
  box.n.addApprovedPeer({ host: "mac", pubkey: mac.n.key.publicKey, owner_pubkey: owner.publicKey, addr: mac.addr }, "fixture");
  mac.n.addApprovedPeer({ host: "box", pubkey: box.n.key.publicKey, owner_pubkey: null, addr: box.addr }, "fixture");
  mac.n.registerAgent("vida-lead", { cli: "cli" });
  const relayKey = generateKeyPair();
  mac.n.store.set("relay-key:" + RELAY, relayKey.publicKey); // pinned by relay set --key
  const agentPub = agentKeyInit(box.home, "vida-dev").publicKey;
  const rec = makeEnrolment({ project: "vida", ownerPub: owner.publicKey, agent: "vida-dev", host: "box", agentPub, caps: ["task.assign", "wake.request", "inbox.read"], days: 30, maxLeaseS: 900 });
  const enr = { rec, sig: signData(owner.privateKey, canonical(rec)) };
  const install = (o: { iat?: number; ttlS?: number } = {}) => {
    const session = generateKeyPair();
    const m = mintLease(relayKey, enr, session.publicKey, o);
    const s: StoredLease = { relay: RELAY, enrolment: enr, lease: m.lease, lease_sig: m.sig, session, renewed_at: new Date().toISOString() };
    saveLease(box.home, "vida-dev", s);
    return s;
  };
  const deliver = async (body: string, kind?: "request") => {
    const sent = box.n.send({ from: "vida-dev", to: ["vida-lead@mac"], subject: "report", body, unverifiedSender: true, ...(kind ? { kind } : {}) });
    assert.deepEqual(await flushOutbox(box.n), { sent: 1, failed: 0 });
    return sent.envelope.id;
  };
  return { mac, box, owner, relayKey, enr, install, deliver };
}

test("H2 AC1 a send with a current relay lease attaches it; the envelope stays wire-compatible with stock receivers", async (t) => {
  const { box, mac, install, deliver } = await world(t);
  install();
  const id = await deliver("hello");
  const local = JSON.parse((box.n.store.db.prepare("SELECT envelope FROM messages WHERE id=?").get(id) as { envelope: string }).envelope) as Envelope;
  assert.equal(local.meta.sender_verification, "unverified", "stock 0.5.59 receivers only accept unverified | leased");
  assert.ok((local.meta as { relay_lease?: unknown }).relay_lease, "relay_lease attached");
  assert.equal(checkShape(local), null, "passes the stock envelope shape check");
  const row = mac.n.store.db.prepare("SELECT envelope FROM messages WHERE id=?").get(id) as { envelope: string } | undefined;
  assert.ok(row, "the receiving host accepted it");
});

test("H2 AC2 the receiver verifies owner -> enrolment -> relay -> lease -> session and treats the sender as verified", async (t) => {
  const { mac, install, deliver } = await world(t);
  install();
  const id = await deliver("verified report", "request");
  const m = mac.n.message(id)!;
  const sealed = JSON.parse(m.envelope) as Envelope;
  assert.ok(sealed.enc, "cross-host copies are sealed");
  const e = { ...sealed, body: m.body };
  assert.equal(mac.n.relayLeaseCheck(sealed, "box").ok, true, "the stored sealed copy checks too (enc reads as the null it was signed with)");
  const chk = mac.n.relayLeaseCheck(e, "box");
  assert.deepEqual(chk.ok && [chk.caps, chk.project], [["inbox.read", "task.assign", "wake.request"], "vida"]);
  const p = mac.n.policyFor(m, "vida-lead");
  assert.ok(!p.notes.some((x) => /unverified-sender/.test(x)), JSON.stringify(p.notes));
});

test("H2 AC3 tampering, an unpinned relay, a wrong owner, another sender name and an expired lease all fail closed (unverified)", async (t) => {
  const { mac, box, install, deliver, enr, owner } = await world(t);
  install();
  const id = await deliver("original");
  const e = { ...(JSON.parse(mac.n.message(id)!.envelope) as Envelope), body: mac.n.message(id)!.body };
  const pins = { owner_pubs: [owner.publicKey], relay_pubs: [mac.n.store.get("relay-key:" + RELAY)!] };
  assert.equal(checkRelayLease(e, pins).ok, true);
  assert.match(String((checkRelayLease({ ...e, body: "edited" }, pins) as { reason: string }).reason), /session signature invalid/);
  assert.match(String((checkRelayLease(e, { ...pins, relay_pubs: [generateKeyPair().publicKey] }) as { reason: string }).reason), /pinned relay/);
  assert.match(String((checkRelayLease(e, { ...pins, owner_pubs: [generateKeyPair().publicKey] }) as { reason: string }).reason), /enrolment does not verify/);
  assert.match(String((checkRelayLease({ ...e, from: "someone@box" }, pins) as { reason: string }).reason), /lease is for vida-dev@box/);
  // caps beyond the enrolment
  const l = (e.meta as unknown as { relay_lease: { lease: RelayIdentityLease; lease_sig: string; enrolment: typeof enr } }).relay_lease;
  assert.equal(verifyLeaseChain({ ...l, lease: { ...l.lease, caps: [...l.lease.caps, "decision"] } }, pins), "lease signature invalid");
  // an expired lease is not attached: the send is plain unverified
  install({ iat: Date.now() - 2_000_000, ttlS: 900 });
  assert.equal(currentLease(box.home, "vida-dev", "box"), null);
  const id2 = await deliver("after expiry");
  const e2 = JSON.parse(mac.n.message(id2)!.envelope) as Envelope;
  assert.equal((e2.meta as { relay_lease?: unknown }).relay_lease, undefined);
  assert.ok(mac.n.policyFor(mac.n.message(id2)!, "vida-lead").notes.some((x) => /unverified-sender/.test(x)));
});

test("H2 AC4 renewLease signs the hop with the agent key, takes a fresh session key, checks the pinned relay, and stops on 403", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-rlease-r-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const owner = generateKeyPair(), relayKey = generateKeyPair();
  const agentPub = agentKeyInit(home, "vida-dev").publicKey;
  assert.equal(statSync(join(home, "agent-keys", "vida-dev.key")).mode & 0o777, 0o600);
  const rec = makeEnrolment({ project: "vida", ownerPub: owner.publicKey, agent: "vida-dev", host: "box", agentPub, caps: ["wake.request"], days: 30, maxLeaseS: 600 });
  const enr = { rec, sig: signData(owner.privateKey, canonical(rec)) };
  let revoked = false;
  const seen: string[] = [];
  const f: typeof fetch = async (input, init) => {
    const url = new URL(String(input)), h = init!.headers as Record<string, string>, body = String(init!.body);
    seen.push(url.pathname);
    const path = "/v2/agents/lease";
    assert.equal(url.pathname, "/p/vida" + path);
    assert.ok(verifyData(h["x-mbx-key"], canonical({ method: "POST", path, ts: h["x-mbx-ts"], body: "POST:" + path + ":" + h["x-mbx-ts"] + ":" + body }), h["x-mbx-sig"]), "hop signed by the agent key over the relative path");
    assert.equal(h["x-mbx-key"], agentPub);
    if (revoked) return new Response(JSON.stringify({ error: "this agent enrolment was revoked" }), { status: 403 });
    const j = JSON.parse(body) as { enrolment_id: string; session_pub: string };
    assert.equal(j.enrolment_id, rec.id);
    const m = mintLease(relayKey, enr, j.session_pub, { ttlS: 600 });
    return new Response(JSON.stringify({ lease: m.lease, sig: m.sig, enrolment: enr }), { status: 200 });
  };
  const a = await renewLease(home, "vida-dev", { relay: RELAY, enrolmentId: rec.id, pinnedRelayPub: relayKey.publicKey, f });
  const b = await renewLease(home, "vida-dev", { relay: RELAY, pinnedRelayPub: relayKey.publicKey, f });
  assert.notEqual(a.session.publicKey, b.session.publicKey, "a new session key per lease");
  assert.equal(statSync(join(home, "agent-leases", "vida-dev.json")).mode & 0o777, 0o600);
  assert.ok(!readFileSync(join(home, "agent-leases", "vida-dev.json"), "utf8").includes(JSON.parse(readFileSync(join(home, "agent-keys", "vida-dev.key"), "utf8")).privateKey), "the agent's long-term key is not copied into the lease file");
  await assert.rejects(renewLease(home, "vida-dev", { relay: RELAY, pinnedRelayPub: generateKeyPair().publicKey, f }), /pinned relay key/);
  revoked = true;
  await assert.rejects(renewLease(home, "vida-dev", { relay: RELAY, f }), /revoked/);
  assert.match(storedLease(home, "vida-dev")!.stopped ?? "", /revoked/);
  assert.equal(currentLease(home, "vida-dev", "box"), null, "a stopped lease is never attached");
});

test("H2 AC5 CLI: agent-key init prints only the public key; agent-lease show reports none; owner enrol-agent refuses a URL/project mismatch", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-rlease-c-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  { const n0 = new MbxNode(home, { host: "box" }); n0.close(); }
  const cli = (...args: string[]) => spawnSync(process.execPath, [CLI, ...args], { encoding: "utf8", input: "", env: { ...process.env, AGENTMBX_DEV: "1", MBX_HOME: home, MBX_NO_DESKTOP: "1" } });
  const k = cli("agent-key", "init", "--as", "vida-dev");
  assert.equal(k.status, 0, k.stderr);
  assert.match(k.stdout.trim(), /^[A-Za-z0-9+/]{43}=$/);
  assert.equal(cli("agent-key", "init", "--as", "vida-dev").stdout, k.stdout, "idempotent");
  const s = cli("agent-lease", "show", "--as", "vida-dev", "--json");
  assert.equal(s.status, 0, s.stderr); assert.equal(s.stdout.trim(), "null");
  const bad = cli("owner", "enrol-agent", "--relay", RELAY, "--project", "other", "--agent", "vida-dev", "--host", "box", "--agent-key", k.stdout.trim());
  assert.equal(bad.status, 2, bad.stderr);
  assert.match(bad.stderr, /--project other does not match the relay URL/);
  const multiple = cli("owner", "revoke-agent", "example", "--relay", RELAY, "--project", "vida", "--project", "other");
  assert.equal(multiple.status, 2, multiple.stderr);
  assert.match(multiple.stderr, /single --project/);
  // T1044 AC2: an existing id that starts with '-' is passed after --; without it parseArgs reads it as an option.
  const dashed = cli("owner", "revoke-agent", "--relay", RELAY, "-TLzh0123abcd");
  assert.equal(dashed.status, 2, dashed.stderr);
  assert.match(dashed.stderr, /Unknown option '-T'/);
  const ended = cli("owner", "revoke-agent", "--relay", RELAY, "--", "-TLzh0123abcd");
  assert.equal(ended.status, 2, ended.stderr);
  assert.match(ended.stderr, /no owner key on this machine/, "the id reached revoke-agent as a positional");
  assert.match(cli("help").stdout, /owner revoke-agent --relay <url> \[--project <id>\] \[--\] <enrolment id>.*put -- before an id that starts with '-'/);
});

test("T1044 AC1: makeEnrolment never mints an id that starts with '-'", () => {
  const owner = generateKeyPair(), agentPub = generateKeyPair().publicKey;
  const random = (n: number) => Buffer.alloc(n, 0xf8); // base64url "-Pj4-Pj4..." (a leading '-')
  assert.equal(random(12).toString("base64url")[0], "-");
  const rec = makeEnrolment({ project: "vida", ownerPub: owner.publicKey, agent: "vida-dev", host: "box", agentPub, caps: ["wake.request"], days: 30, maxLeaseS: 900, random });
  assert.equal(rec.id, "APj4-Pj4-Pj4-Pj4");
  assert.equal(rec.id.length, 16);
});

test("T858 CLI: a fresh host enrols, reuses and renews a lease, then retains the relay's revocation", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-relay-cli-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const options = {
    cwd: home, timeout: 30_000, encoding: "utf8" as const,
    env: { PATH: process.env.PATH, HOME: home, MBX_HOME: home, AGENTMBX_DEV: "1", MBX_NO_DESKTOP: "1" },
  };
  const exec = promisify(execFile);
  const cli = async (...args: string[]) => (await exec(process.execPath, [CLI, ...args], options)).stdout.trim();
  const initialized = await cli("init", "--host", "box", "--bind", "127.0.0.1", "--port", "7431");
  assert.match(initialized, /host: box .*listens on 127\.0\.0\.1:7431/);
  assert.equal(await cli("init"), initialized, "a new CLI process keeps the same host identity and settings");
  createOwnerKey(home, PASS);
  const owner = ownerPublicKey(home)!;
  const agent = "vida-dev", pub = await cli("agent-key", "init", "--as", agent);
  const relayKey = generateKeyPair();
  let enrolled: Parameters<typeof mintLease>[1] | undefined;
  let revoked = false;
  const sessions: string[] = [];
  const server = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      let raw = "";
      for await (const chunk of req) raw += chunk;
      const body = JSON.parse(raw);
      if (req.url === "/p/vida/v2/agents/lease") {
        assert.ok(enrolled);
        assert.equal(body.enrolment_id, enrolled.rec.id);
        assert.equal(req.headers["x-mbx-key"], pub);
        if (revoked) {
          res.writeHead(403).end(JSON.stringify({ error: "enrolment revoked" }));
          return;
        }
        sessions.push(body.session_pub);
        const { lease, sig } = mintLease(relayKey, enrolled, body.session_pub, { ttlS: body.ttl_s ?? 600 });
        res.end(JSON.stringify({ lease, sig, enrolment: enrolled }));
        return;
      }
      assert.equal(body.rec.project, "vida");
      assert.ok(verifyData(owner, canonical(body.rec), body.sig));
      if (req.url === "/p/vida/v2/agents/enrol") {
        assert.equal(body.rec.agent_pub, pub);
        assert.equal(body.rec.agent, agent);
        assert.equal(body.rec.host, "box");
        enrolled = body;
      } else {
        assert.equal(req.url, "/p/vida/v2/agents/revoke");
        assert.ok(enrolled);
        assert.equal(body.rec.enrolment_id, enrolled.rec.id);
        revoked = true;
      }
      res.end("{}");
    } catch (e) { res.writeHead(400).end(JSON.stringify({ error: String(e) })); }
  });
  await new Promise<void>((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
  t.after(() => new Promise<void>(ok => { server.closeAllConnections(); server.close(() => ok()); }));
  const relay = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/p/vida";
  // The real file-owner prompt requires a terminal. Only the disposable owner above signs for this loopback fixture.
  const sign = async (sub: "enrol-agent" | "revoke-agent", ...args: string[]) => {
    const command = [process.execPath, CLI, "owner", sub, "--relay", relay, "--json", ...args];
    // macOS script(1) requires a terminal even on its parent side. CI and node:test use pipes.
    const job = exec("python3", ["-c", "import os,pty,sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))", ...command], options);
    let screen = "", answered = false;
    job.child.stdout!.on("data", chunk => {
      screen += chunk;
      if (!answered && screen.includes("Owner passphrase:")) {
        answered = true;
        job.child.stdin!.write(PASS + "\n");
      }
    });
    const { stdout } = await job;
    assert.ok(answered);
    return JSON.parse(stdout.split(/\r?\n/).find(line => line.startsWith("{")) ?? "null");
  };
  const result = await sign("enrol-agent", "--agent", agent, "--host", "box", "--agent-key", pub, "--caps", "wake.request");
  assert.ok(enrolled);
  assert.equal(result.enrolment_id, enrolled.rec.id);
  const renew = (...args: string[]) => cli("agent-lease", "renew", "--as", agent, "--json", ...args);
  const first = JSON.parse(await renew("--relay", relay, `--enrolment=${result.enrolment_id}`));
  assert.equal(first.current, true);
  assert.equal(first.project, "vida");
  assert.deepEqual(first.caps, ["wake.request"]);
  assert.deepEqual(JSON.parse(await renew()), first);
  assert.deepEqual(JSON.parse(await renew("--relay", relay + "/")), first);
  await assert.rejects(renew("--ttl", "59"), /--ttl must be 60-3600/);
  await assert.rejects(renew("--relay", relay + "-other"), /--enrolment/);
  await assert.rejects(renew("--force", "--relay", relay + "-other"), /--enrolment/);
  assert.equal(sessions.length, 1, "fresh process reuses a current lease without a network round trip");
  assert.equal(JSON.parse(await renew("--force")).current, true);
  assert.equal(sessions.length, 2);
  assert.notEqual(sessions[0], sessions[1]);
  const shorter = JSON.parse(await renew("--ttl", "180", "--relay", relay + "/"));
  assert.equal(shorter.relay, relay);
  assert.equal(Date.parse(shorter.exp) - Date.parse(shorter.iat), 180_000);
  assert.equal(sessions.length, 3);
  const capped = JSON.parse(await renew("--ttl", "3600"));
  assert.equal(enrolled.rec.max_lease_s, 900);
  assert.equal(Date.parse(capped.exp) - Date.parse(capped.iat), 900_000);
  assert.equal(sessions.length, 4);
  assert.deepEqual(await sign("revoke-agent", "--", result.enrolment_id), { revoked: result.enrolment_id });
  assert.equal(revoked, true);
  await assert.rejects(renew("--force"), /revoked/i);
  const stopped = JSON.parse(await cli("agent-lease", "show", "--as", agent, "--json"));
  assert.equal(stopped.current, false);
  assert.match(stopped.stopped, /revoked/i);
});

test("T1012 CLI: renew --enrolment with a trailing-slash relay URL checks the pin, and a wrong relay key is refused", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-relay-pin-"));
  t.after(() => rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }));
  const options = { cwd: home, timeout: 30_000, encoding: "utf8" as const, env: { PATH: process.env.PATH, HOME: home, MBX_HOME: home, AGENTMBX_DEV: "1", MBX_NO_DESKTOP: "1" } };
  const exec = promisify(execFile);
  const cli = async (...args: string[]) => (await exec(process.execPath, [CLI, ...args], options)).stdout.trim();
  await cli("init", "--host", "box", "--bind", "127.0.0.1", "--port", "7431");
  const agent = "vida-dev", pub = await cli("agent-key", "init", "--as", agent);
  const owner = generateKeyPair(), pinned = generateKeyPair(), wrong = generateKeyPair();
  const rec = makeEnrolment({ project: "vida", ownerPub: owner.publicKey, agent, host: "box", agentPub: pub, caps: ["wake.request"], days: 30, maxLeaseS: 900 });
  // A base64url enrolment id may begin with a dash. Exercise it on every run before signing.
  rec.id = "-123456789abcdef";
  const enr = { rec, sig: signData(owner.privateKey, canonical(rec)) };
  let signer = pinned;
  const server = createServer(async (req, res) => {
    if (req.method === "GET" && req.url === "/p/vida/v2/relay/info") return void res.end(JSON.stringify({ v: 2, relay_pubkey: pinned.publicKey, epoch: "e1", limits: {} }));
    let raw = "";
    for await (const chunk of req) raw += chunk;
    if (req.url !== "/p/vida/v2/agents/lease") return void res.writeHead(404).end("{}");
    const m = mintLease(signer, enr, (JSON.parse(raw) as { session_pub: string }).session_pub);
    res.end(JSON.stringify({ lease: m.lease, sig: m.sig, enrolment: enr }));
  });
  await new Promise<void>((ok, fail) => server.once("error", fail).listen(0, "127.0.0.1", ok));
  t.after(() => new Promise<void>(ok => { server.closeAllConnections(); server.close(() => ok()); }));
  const relay = "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/p/vida";
  assert.match(await cli("relay", "set", relay), /pinned/); // the pin is stored under the URL as typed, with no trailing slash
  const renew = (url = relay + "/") => cli("agent-lease", "renew", "--as", agent, "--json", "--force", "--relay", url, `--enrolment=${rec.id}`);
  assert.equal(JSON.parse(await renew()).current, true, "a lease signed by the pinned key renews over the slashed URL");
  signer = wrong;
  await assert.rejects(renew(), /not signed by the pinned relay key/);
  // Other spellings of the same relay (scheme case, dot segments) find the pin too.
  await assert.rejects(renew(relay.replace("http:", "HTTP:").replace("/p/vida", "/p/./vida")), /not signed by the pinned relay key/);
  // A pin that cannot be checked refuses the renewal instead of skipping the check.
  assert.throws(() => pinnedRelayKey([{ k: `relay-key:${relay}`, v: pinned.publicKey }, { k: `relay-key:${relay}/`, v: wrong.publicKey }], relay + "/"), /more than one pinned key/);
  assert.throws(() => pinnedRelayKey([{ k: `relay-key-expect:${relay}/`, v: "1a2b-3c4d-5e6f-7a8b" }], relay), /not pinned yet/);
  assert.equal(pinnedRelayKey([{ k: `relay-key:${relay}//`, v: pinned.publicKey }], relay), pinned.publicKey);
  const pin = [{ k: "relay-key:https://relay.example/p/vida", v: pinned.publicKey }];
  for (const url of ["HTTPS://Relay.Example/p/vida", "https://relay.example:443/p/vida", "https://relay.example/p/./vida/"]) assert.equal(pinnedRelayKey(pin, url), pinned.publicKey, url);
  assert.throws(() => pinnedRelayKey(pin, "relay.example/p/vida"), /not a valid relay URL/);
});

test("H2 AC6 the daemon hook renews a stored lease at 2/3 of its lifetime, once a minute at most, and never a stopped one", async (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-rlease-d-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const owner = generateKeyPair(), relayKey = generateKeyPair();
  const agentPub = agentKeyInit(home, "vida-dev").publicKey;
  const rec = makeEnrolment({ project: "vida", ownerPub: owner.publicKey, agent: "vida-dev", host: "box", agentPub, caps: ["wake.request"], days: 30, maxLeaseS: 600 });
  const enr = { rec, sig: signData(owner.privateKey, canonical(rec)) };
  let calls = 0, status = 200;
  const f: typeof fetch = async (_i, init) => {
    calls++;
    if (status !== 200) return new Response("{}", { status });
    const m = mintLease(relayKey, enr, (JSON.parse(String(init!.body)) as { session_pub: string }).session_pub, { ttlS: 600 });
    return new Response(JSON.stringify({ lease: m.lease, sig: m.sig, enrolment: enr }), { status: 200 });
  };
  await renewLease(home, "vida-dev", { relay: RELAY, enrolmentId: rec.id, f });
  const t0 = Date.parse(storedLease(home, "vida-dev")!.lease.iat);
  const pin = () => relayKey.publicKey;
  assert.deepEqual((await renewDueLeases(home, pin, t0 + 300_000, f)).renewed, [], "not due at 1/2");
  assert.deepEqual((await renewDueLeases(home, pin, t0 + 401_000, f)).renewed, ["vida-dev"], "due at 2/3");
  status = 500;
  const before = calls;
  assert.equal((await renewDueLeases(home, pin, t0 + 470_000, f)).failed.length, 1);
  assert.equal((await renewDueLeases(home, pin, t0 + 500_000, f)).failed.length, 0, "one try a minute");
  status = 403;
  await renewDueLeases(home, pin, t0 + 540_000, f);
  assert.match(storedLease(home, "vida-dev")!.stopped ?? "", /revoked/);
  assert.equal((await renewDueLeases(home, pin, t0 + 700_000, f)).failed.length + calls - before, 2, "stopped: no more calls");
});

test("review #418 B2 a backdated ts cannot revive an expired relay lease", async (t) => {
  const { mac, box, install, deliver, owner, relayKey, enr } = await world(t);
  const s = install();
  const id = await deliver("dated");
  const m = mac.n.message(id)!;
  const e = { ...(JSON.parse(m.envelope) as Envelope), body: m.body };
  const pins = { owner_pubs: [owner.publicKey], relay_pubs: [mac.n.store.get("relay-key:" + RELAY)!] };
  assert.equal(checkRelayLease(e, pins, Date.parse(m.received_at)).ok, true, "honest message, current lease");
  // a lease that expired 1 h ago, carried by a message the sender dated inside that lease's window (1.5 h ago)
  const old = mintLease(relayKey, enr, s.session.publicKey, { iat: Date.now() - 2 * 3600_000, ttlS: 3600 });
  const backdatedAt = new Date(Date.now() - 1.5 * 3600_000).toISOString();
  let forged = { ...e, ts: backdatedAt } as Envelope;
  forged = attachRelayLease(forged, { ...s, lease: old.lease, lease_sig: old.sig });
  forged = signEnvelope(forged, "box", box.n.key.publicKey, box.n.key.privateKey);
  const atSend = checkRelayLease(forged, pins, Date.parse(backdatedAt));
  assert.equal(atSend.ok, false, "judged at receipt = now: " + JSON.stringify(atSend));
  const live = checkRelayLease(forged, pins);
  assert.equal(live.ok, false, "live check uses now: " + JSON.stringify(live));
  assert.match((live as { reason: string }).reason, /more than 5 min from when it was received/);
});

test("review #418 B1 a relay lease only stands in for a local lease within its caps", async (t) => {
  const { mac, box, owner, relayKey } = await world(t);
  const agentPub = agentKeyInit(box.home, "vida-dev").publicKey;
  const rec = makeEnrolment({ project: "vida", ownerPub: owner.publicKey, agent: "vida-dev", host: "box", agentPub, caps: ["inbox.read"], days: 30, maxLeaseS: 900 });
  const enr = { rec, sig: signData(owner.privateKey, canonical(rec)) };
  const session = generateKeyPair();
  const ml = mintLease(relayKey, enr, session.publicKey);
  saveLease(box.home, "vida-dev", { relay: RELAY, enrolment: enr, lease: ml.lease, lease_sig: ml.sig, session, renewed_at: new Date().toISOString() });
  const pol = makePolicy({ level: "collaborate", agents: ["vida-lead"], hosts: ["mac"], from: ["*"], ownerPub: owner.publicKey });
  assert.equal(acceptSigned(mac.n.store.db, { rec: pol, sig: signData(owner.privateKey, canonical(pol)) }, "mac"), null);
  const send = async (kind: "request" | "message") => {
    const sent = box.n.send({ from: "vida-dev", to: ["vida-lead@mac"], subject: "s", body: "b", kind, unverifiedSender: true });
    assert.deepEqual(await flushOutbox(box.n), { sent: 1, failed: 0 });
    return mac.n.policyFor(mac.n.message(sent.envelope.id)!, "vida-lead");
  };
  const req = await send("request");
  assert.equal(req.level, "ask", JSON.stringify(req.notes));
  assert.ok(req.notes.some((x) => /relay-lease-caps: the sender's relay lease lacks task.assign/.test(x)), JSON.stringify(req.notes));
  const msg = await send("message");
  assert.equal(msg.level, "ask", "an inbox.read-only lease grants nothing on sends, plain messages included: " + JSON.stringify(msg.notes));
});

test("review #418 gap a lease with task.assign lets the owner's collaborate policy apply to a request, but a plain message stays ask", async (t) => {
  const { mac, box, owner, install } = await world(t);
  install(); // enrolment caps: task.assign, wake.request, inbox.read
  const pol = makePolicy({ level: "collaborate", agents: ["vida-lead"], hosts: ["mac"], from: ["*"], ownerPub: owner.publicKey });
  assert.equal(acceptSigned(mac.n.store.db, { rec: pol, sig: signData(owner.privateKey, canonical(pol)) }, "mac"), null);
  const sent = box.n.send({ from: "vida-dev", to: ["vida-lead@mac"], subject: "s", body: "b", kind: "message", unverifiedSender: true });
  assert.deepEqual(await flushOutbox(box.n), { sent: 1, failed: 0 });
  const msg = mac.n.policyFor(mac.n.message(sent.envelope.id)!, "vida-lead");
  assert.equal(msg.level, "ask", "no capability covers a plain message: " + JSON.stringify(msg.notes));
  const req = box.n.send({ from: "vida-dev", to: ["vida-lead@mac"], subject: "s", body: "b", kind: "request", unverifiedSender: true });
  assert.deepEqual(await flushOutbox(box.n), { sent: 1, failed: 0 });
  const rp = mac.n.policyFor(mac.n.message(req.envelope.id)!, "vida-lead");
  assert.equal(rp.level, "collaborate", "task.assign covers a request: " + JSON.stringify(rp.notes));
});

test("review #418 kinds a lease counts as leased only for the message kinds its capabilities cover", async (t) => {
  const cases: { cap: "broadcast" | "alert" | "decision"; own: "alert" | "decision" | null }[] = [
    { cap: "broadcast", own: null }, { cap: "alert", own: "alert" }, { cap: "decision", own: "decision" },
  ];
  for (const c of cases) {
    const { mac, box, owner, relayKey } = await world(t);
    const agentPub = agentKeyInit(box.home, "vida-dev").publicKey;
    const rec = makeEnrolment({ project: "vida", ownerPub: owner.publicKey, agent: "vida-dev", host: "box", agentPub, caps: [c.cap], days: 30, maxLeaseS: 900 });
    const enr = { rec, sig: signData(owner.privateKey, canonical(rec)) };
    const session = generateKeyPair();
    const ml = mintLease(relayKey, enr, session.publicKey);
    saveLease(box.home, "vida-dev", { relay: RELAY, enrolment: enr, lease: ml.lease, lease_sig: ml.sig, session, renewed_at: new Date().toISOString() });
    const pol = makePolicy({ level: "collaborate", agents: ["vida-lead"], hosts: ["mac"], from: ["*"], ownerPub: owner.publicKey });
    assert.equal(acceptSigned(mac.n.store.db, { rec: pol, sig: signData(owner.privateKey, canonical(pol)) }, "mac"), null);
    const level = async (kind: "message" | "alert" | "decision" | "request", to = "vida-lead@mac") => {
      const sent = box.n.send({ from: "vida-dev", to: [to], subject: "s", body: "b", kind, unverifiedSender: true });
      assert.deepEqual(await flushOutbox(box.n), { sent: 1, failed: 0 });
      return mac.n.policyFor(mac.n.message(sent.envelope.id)!, "vida-lead").level;
    };
    assert.equal(await level("message"), "ask", c.cap + "-only lease: a plain message stays ask");
    if (c.own) assert.equal(await level(c.own), "collaborate", c.cap + "-only lease still covers its own kind " + c.own);
    else {
      assert.equal(await level("message", "*"), "ask", "broadcast-only lease: a plain message stays ask even when sent to *");
    }
    assert.equal(await level("request"), "ask", c.cap + "-only lease does not cover a request");
  }
});
