// T775 (axiom-dev-duet lessons 1 and 8): a paired host whose roster never reached this host (LAN-unreachable, relay
// only) leaves sends to it unchecked. The sender is told so, a name missing from a roster we do hold is flagged,
// agent listings say where a remote row came from, and doctor names the peer.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { generateKeyPair } from "../src/crypto.ts";
import { refreshDirectory } from "../src/http.ts";
import { MbxNode } from "../src/node.ts";
import { peerDirectory, rosterWarnings } from "../src/peer-directory.ts";
import { recipientReceipts } from "../src/receipts.ts";
import { buildRoster } from "../src/roster.ts";

process.env.MBX_NO_DESKTOP = "1";
const reply = (body: unknown): typeof fetch => (async () => Response.json(body)) as typeof fetch;

function world(t: { after: (fn: () => void) => void }) {
  const home = mkdtempSync(join(tmpdir(), "mbx-t775-"));
  const n = new MbxNode(home, { host: "macbook" });
  t.after(() => { n.close(); rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });
  n.registerAgent("duet");
  n.addApprovedPeer({ host: "grok-box", pubkey: generateKeyPair().publicKey, owner_pubkey: null, addr: "grok-bot-vm.local:7373" }, "fixture");
  const send = (to: string) => {
    const r = n.send({ from: "duet", to: [to], subject: "hello", body: "x" });
    return rosterWarnings(n, recipientReceipts(n, r.envelope.id, r.targets));
  };
  return { n, send };
}

test("T775 a send to a peer whose roster never arrived says the mailbox cannot be confirmed", (t) => {
  const { n, send } = world(t);
  assert.equal(peerDirectory(n, "grok-box"), null);
  const w = send("axiom-dev-grok@grok-box");
  assert.equal(w.length, 1);
  assert.match(w[0]!, /^axiom-dev-grok@grok-box: grok-box's agent roster has never reached this host/);
  assert.match(w[0]!, /grok-bot-vm\.local:7373/);
  assert.match(w[0]!, /queued anyway/);
});

test("T775 once a roster arrives, only names missing from it are flagged, and its age is recorded", async (t) => {
  const { n, send } = world(t);
  await refreshDirectory(n, reply({ host: "grok-box", agents: [{ name: "grok-relay-test", role: null, cli: null, description: null, last_seen: null }] }));
  const d = peerDirectory(n, "grok-box");
  assert.ok(d);
  assert.deepEqual(d.names, ["grok-relay-test"]);
  assert.equal(d.signed, false, "an unsigned directory is recorded as such");
  assert.deepEqual(send("grok-relay-test@grok-box"), []);
  const w = send("axiom-dev-grok@grok-box");
  assert.equal(w.length, 1);
  assert.match(w[0]!, /not in grok-box's roster as of \d+ s ago; it may not exist there, or it registered since/);
  // Local recipients and unpaired hosts are not this check's business.
  assert.deepEqual(send("duet"), []);
});

test("T775 a remote agent row says whether it came from a roster or only from mail", async (t) => {
  const { n } = world(t);
  // A row minted by received mail, as grok-box's rows were on macbook.
  n.store.db.prepare("INSERT INTO agents (name,host,last_seen) VALUES ('axiom-dev-grok','grok-box',?)").run(new Date().toISOString());
  const row = () => buildRoster(n, { ask: "*" }).agents.find((a) => a.address === "axiom-dev-grok@grok-box");
  assert.match(row()?.reason ?? "", /grok-box's roster has never reached this host; this row comes from mail it sent/);
  await refreshDirectory(n, reply({ host: "grok-box", agents: [{ name: "axiom-dev-grok", role: "dev", cli: "grok", description: null, last_seen: null }] }));
  assert.match(row()?.reason ?? "", /from grok-box's roster, \d+ s old/);
});
