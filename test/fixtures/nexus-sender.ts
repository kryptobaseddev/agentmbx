import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprint, generateKeyPair, verifyData } from "../../src/crypto.ts";
import { hostRequestMessage, PRESENCE_PATH, writeNexusLink } from "../../src/nexus-presence.ts";
import { connectNexusSender } from "../../src/nexus-sender.ts";
import { MbxNode } from "../../src/node.ts";
import type { NexusDeps } from "../../src/owner-approval-nexus.ts";
import { requestHash, type ApprovalRequest } from "../../src/owner-approval.ts";
import { createOwnerKey } from "../../src/owner.ts";
import { buildStatelessEnvelope, sealStatelessEnvelope, type BuildEnvelopeInput } from "../../src/relay-stateless.ts";
import { phone, SITE } from "./phone.ts";

/** The enrolled test computer and the host-signed sender route. */
export const ENROLMENT = "0f0e0d0c-1111-4222-8333-000000000001", API = "https://nexus.example.test", ROUTE = `/v1/host/enrolments/${ENROLMENT}/mail-sender`;
type Upload = { request: ApprovalRequest; sig: string };
type After = { after: (f: () => unknown) => void };
/** This computer ("beta"), its owner's phone and a stand-in Nexus whose answers each test changes. */
export function setup(t: After, api = API, site = SITE, owner = true) {
  const home = mkdtempSync(join(tmpdir(), "mbx-nexus-sender-")), node = new MbxNode(home, { host: "beta" });
  t.after(() => { node.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  if (owner) createOwnerKey(home, "test-only-passphrase");
  node.registerAgent("bob");
  writeNexusLink(home, ENROLMENT, api);
  const cloud = generateKeyPair(), p = phone(), uploads: Upload[] = [], calls: string[] = [], unsigned: string[] = [];
  const named = (key = cloud.publicKey, org = "acme") => ({ organizationSlug: org, senderHost: `nexus-${org}`, publicKey: key, fingerprint: fingerprint(key) });
  const yes = (u: Upload) => ({ status: "approved", proof: p.answer({ id: u.request.id, hash: requestHash(u.request) }, { client: { origin: site.origin }, rpId: site.rpId }) as unknown });
  const n = { voice: 404 as unknown, account: "acct-1", approversDown: false, grant: () => new Response(null, { status: 404 }), sender: named() as unknown | number, post: 201, missing: 404, respond: yes as (u: Upload) => { status: string; proof: unknown } };
  const fake = (async (url: string | URL | Request, init?: RequestInit) => {
    const target = String(url).slice(api.length), method = init?.method ?? "GET", h = init?.headers as Record<string, string>;
    const send = (status: number, data?: unknown) => new Response(JSON.stringify({ success: status < 300, data }), { status });
    calls.push(`${method} ${target}`);
    const message = hostRequestMessage({ method, target, timestamp: h["x-nexus-host-timestamp"]!, nonce: h["x-nexus-host-nonce"]! });
    if (!String(url).startsWith(api + "/") || h["x-nexus-host-enrolment"] !== ENROLMENT || init?.redirect !== "manual"
      || !verifyData(node.key.publicKey, Buffer.from(message), Buffer.from(h["x-nexus-host-signature"]!, "base64url").toString("base64"))) { unsigned.push(target); return send(401); }
    if (target === PRESENCE_PATH) return send(200, {});
    if (target === `/v1/host/enrolments/${ENROLMENT}/mail-grant`) return n.grant();
    if (target === "/v1/host/owner-voice-keys") return typeof n.voice === "number" ? send(n.voice) : send(200, n.voice);
    if (target === ROUTE) return n.sender instanceof Response ? n.sender : typeof n.sender === "number" ? send(n.sender) : send(200, n.sender);
    if (target === "/v1/host/owner-authenticators") return n.approversDown ? send(503) : send(200, { account_id: n.account, origin: site.origin, rp_id: site.rpId, approvers: [{ id: p.approver.id, raw_id: p.approver.credential_id, public_key_spki: p.approver.public_key }] });
    if (method === "POST" && target === "/v1/host/owner-approvals") {
      if (n.post >= 300) return send(n.post);
      uploads.push(JSON.parse(String(init?.body)) as Upload);
      return send(n.post, {});
    }
    const u = uploads.find(u => target === "/v1/host/owner-approvals/" + u.request.id);
    if (!u) return send(n.missing);
    return send(200, { account_id: n.account, id: u.request.id, request_hash: requestHash(u.request), ...n.respond(u) });
  }) as typeof fetch;
  let clock = Date.now();
  const deps: NexusDeps = { fetch: fake, sites: { [api]: site }, now: () => clock, sleep: async (ms) => { clock += ms; } };
  const connect = (o: { again?: boolean } = {}) => connectNexusSender(node, { ...o, ttlMs: 30_000 }, deps);
  /** Mail as Nexus signs it: sealed for this computer and signed with `key` under `host`. */
  const mail = (o: Partial<BuildEnvelopeInput> & { host?: string; key?: typeof cloud } = {}) => {
    const { host = "nexus-acme", key = cloud, ...rest } = o;
    return sealStatelessEnvelope(buildStatelessEnvelope(host, { from: `kimi-dev@${host}`, to: ["bob@beta"], subject: "from the cloud", body: "hello", ...rest }), node.encKey.publicKey, host, key);
  };
  return { node, cloud, p, n, named, yes, uploads, calls, unsigned, deps, connect, mail };
}
