// T791 (T388 Phase 3): the cloud's fleet view, cached per host, max seq per host, echoed, and read by core and mbx_agents.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPair, signData } from "../src/crypto.ts";
import { fleet as coreFleet } from "../src/core.ts";
import { FLEET_KEY, FLEET_SOURCE, applyFleet, fleetRead, parseFleet } from "../src/fleet.ts";
import { MbxNode } from "../src/node.ts";
import { buildRoster, rosterText } from "../src/roster.ts";
import { LINK_KEY, syncOnce, type Kv, type SyncSigner } from "../src/sync-client.ts";
import type { SyncSnapshot } from "../src/sync-projection.ts";

const DIGEST_A = "a".repeat(64), DIGEST_B = "b".repeat(64);
const GROK = "hst_01M9KJABD6RTTNZ2RJGZKT1V8Z", HEL = "hst_01M9KJABD6RTTNZ2RJGZKT1V8Y";
function mem(): Kv & { raw: Map<string, string> } {
  const raw = new Map<string, string>();
  return { raw, get: (k) => raw.get(k), set: (k, v) => { raw.set(k, v); } };
}
const hostRow = (host_id: string, host_name: string, seq: number, over: Record<string, unknown> = {}) => ({
  host_id, host_name, seq, state: "online", health: "green", last_sync_at: "2026-12-12T10:00:00.000Z", relay_last_pull_at: null,
  agents: [{ name: "agentmbx-dev-grok", role: "developer", cli: "grok", state: "live", project_keys: ["github.com/kryptobaseddev/agentmbx"] }], ...over,
});
const view = (digest: string, hosts: unknown[]) => ({ digest, as_of: "2026-12-12T10:00:00.000Z", hosts });

test("T791: a malformed fleet is refused whole; a lower seq never rolls a host back; membership follows the cloud", () => {
  assert.equal(parseFleet(view("nope", [])), null);
  assert.equal(parseFleet(view(DIGEST_A, [{ ...hostRow(GROK, "grok-box", 1), health: "purple" }])), null);
  const kv = mem();
  applyFleet(kv, parseFleet(view(DIGEST_A, [hostRow(GROK, "grok-box", 9), hostRow(HEL, "hel1-agent-01", 3)]))!, Date.parse("2026-12-12T10:00:01Z"));
  applyFleet(kv, parseFleet(view(DIGEST_B, [hostRow(GROK, "grok-box", 5, { health: "red", state: "offline" })]))!, Date.parse("2026-12-12T10:00:20Z"));
  const read = fleetRead(kv.get, Date.parse("2026-12-12T10:01:00Z"))!;
  assert.equal(read.source, FLEET_SOURCE);
  assert.equal(read.digest, DIGEST_B);
  assert.equal(read.age_seconds, 60);
  assert.deepEqual(read.hosts.map((h) => [h.host, h.seq, h.health]), [["grok-box", 9, "green"]], "seq 5 lost to the cached seq 9; hel1 left the fleet");
  assert.equal(read.hosts[0].agents[0].address, "agentmbx-dev-grok@grok-box");
});

const FIXTURE = generateKeyPair();
let n = 0;
const pop: SyncSigner = { hostId: "host_test", apiOrigin: "https://api.agentmbx.test", sign: (m) => signData(FIXTURE.privateKey, m),
  timestamp: () => 1_710_000_000 + n, nonce: () => Buffer.alloc(32, n++).toString("base64url") };
const body = (): Omit<SyncSnapshot, "now" | "seq" | "full" | "contract" | "contractAllowsProjectPaths" | "contractAllowsProjectLeads" | "contractAllowsRepo" | "sentReceipts"> =>
  ({ host: { daemon_version: "0.5.70", os: "macos", owner_fp: null, authority_owner: false, relay_enrolled: false, peers: [], findings: [] }, agents: [], threads: [], receipts: [], policies: [], approvals: [], paths: [], leads: [] });

test("T791: a contract-4 host stores the fleet from the ack and echoes its digest in the next batch", async () => {
  const kv = mem();
  kv.set(LINK_KEY, JSON.stringify({ v: 1, sync_url: "https://cloud.example/v1/host/sync", contract: { min: 1, max: 4 } }));
  const sent: { contract: number; seq: number; fleet_digest_seen?: unknown }[] = [];
  const fetch: typeof globalThis.fetch = async (_u, init) => {
    const b = JSON.parse(String(init?.body)) as { contract: number; seq: number; fleet_digest_seen?: unknown };
    sent.push(b);
    return Response.json({ ack_seq: b.seq, next_sync_seconds: 15, contract: { min: 1, max: 4 }, fleet: view(DIGEST_A, [hostRow(GROK, "grok-box", b.seq)]) });
  };
  assert.equal((await syncOnce({ signer: pop, kv, fetch, now: 0, source: body })).outcome, "acked");
  assert.equal((await syncOnce({ signer: pop, kv, fetch, now: 20_000, source: body })).outcome, "acked");
  assert.deepEqual(sent.map((b) => [b.contract, b.fleet_digest_seen]), [[4, null], [4, DIGEST_A]]);
  assert.equal(fleetRead(kv.get)?.hosts[0].host, "grok-box");
});

test("T791: core.fleet and mbx_agents show relay-only hosts' agents labelled with the fleet source", (t) => {
  const home = mkdtempSync(join(tmpdir(), "mbx-fleet-"));
  const node = new MbxNode(home, { host: "macbook" });
  t.after(() => { node.close(); rmSync(home, { recursive: true, force: true }); });
  assert.equal(coreFleet(node), null, "no fleet before a contract-4 sync");
  const fleetCli = () => JSON.parse(execFileSync(process.execPath, ["bin/agentmbx.js", "fleet", "--json"], {
    env: { ...process.env, MBX_HOME: home, AGENTMBX_DEV: "1" }, encoding: "utf8", timeout: 20_000,
  }));
  assert.equal(fleetCli(), null);
  node.store.set(FLEET_KEY, JSON.stringify({ ...view(DIGEST_A, [hostRow(GROK, "grok-box", 4, { health: "amber" }), hostRow(HEL, "macbook", 2)]), received_at: "2026-12-12T10:00:01.000Z" }));
  const read = coreFleet(node)!;
  const cli = fleetCli();
  assert.equal(cli.source, FLEET_SOURCE);
  assert.equal(cli.as_of, read.as_of);
  assert.deepEqual(cli.hosts, read.hosts);
  assert.deepEqual(read.hosts.map((h) => h.host), ["grok-box", "macbook"]);
  assert.deepEqual(read.hosts[0].agents[0].project_keys, ["github.com/kryptobaseddev/agentmbx"]);
  const roster = buildRoster(node, { ask: "*" });
  const row = roster.agents.find((a) => a.address === "agentmbx-dev-grok@grok-box");
  assert.equal(row?.state, "remote");
  assert.match(row?.reason ?? "", /from the owner cloud fleet view \(amber, host online/);
  assert.equal(roster.agents.some((a) => a.host === "macbook" && a.name === "agentmbx-dev-grok"), false, "this host's own rows never come from the fleet");
  assert.match(rosterText(roster), /agentmbx-dev-grok@grok-box {2}remote/);
});
