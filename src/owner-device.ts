// Certify a paired machine as the owner's. The owner says yes on this computer (Touch ID or passphrase) or, with phone, in the
// CLEO app (T16035, cleocode): then this computer signs only after it checked the phone's answer, and never opens a prompt.
import { canonical, fingerprint } from "./crypto.ts";
import { pushPolicy } from "./http.ts";
import type { MbxNode } from "./node.ts";
import type { NexusDeps } from "./nexus-types.ts";
import { approveOnPhone } from "./owner-approval-nexus.ts";
import { toB64u } from "./owner-approval.ts";
import { ownerAutonomy, ownerInfo, ownerSignCanonical } from "./owner.ts";
import { issueSigned, latestDevice, latestDeviceByHost, makeDevice, policySummary, type DeviceRecordV2 } from "./policy.ts";

const PHONE_TTL_MS = 3_600_000;

/** Signing must need nobody at this computer: the owner already answered on the phone. */
async function signsQuietly(home: string): Promise<void> {
  if (ownerInfo(home)?.backend !== "keychain" || !(await ownerAutonomy("status")).on)
    throw new Error("asking the phone needs owner autonomy on at this computer, so that signing opens no prompt here; nothing was asked or signed");
}

export async function addDevice(node: MbxNode, host: string, o: { phone?: boolean; deps?: NexusDeps } = {}): Promise<{ rec: DeviceRecordV2; applied: { ok: boolean; error?: string } | undefined }> {
  const peer = node.approvedPeer(host);
  if (!peer) throw new Error(`${host} is not paired with this host (pair first: agentmbx pair)`);
  const ownerPub = node.ownerPub, key = peer.pubkey;
  if (!ownerPub) throw new Error("no owner key on this machine: run this where your owner key is ('agentmbx owner show')");
  const certify = async () => {
    if (node.approvedPeer(host)?.pubkey !== key) throw new Error(`${host} changed its key or was unpaired meanwhile; nothing was signed`);
    // T790 v2: re-running this renews the certificate (next seq); a changed host key is recorded as a rotation.
    const previous = latestDevice(node.store.db, key, fingerprint(ownerPub)) ?? latestDeviceByHost(node.store.db, host, fingerprint(ownerPub));
    const rec = makeDevice(host, key, ownerPub, new Date(), { previous });
    const { sig } = await ownerSignCanonical(node.home, canonical(rec), policySummary(rec), o.phone);
    const err = issueSigned(node.store.db, { rec, sig }, node.host);
    if (err) throw new Error(err);
    const [applied] = await pushPolicy(node, [{ rec, sig }]);
    node.store.audit("owner.add_device", { host, key: fingerprint(key), device: rec.id, ...(o.phone ? { via: "phone" } : {}) });
    return { rec, applied };
  };
  if (!o.phone) return certify();
  await signsQuietly(node.home);
  // The owner reads who asks. A name an agent gives itself proves nothing, so this says only that the command line asked.
  const r = await approveOnPhone(node, { action: { name: "device.add", params: { device: host, device_key: toB64u(key) } }, agent: "agentmbx-cli", ttlMs: PHONE_TTL_MS },
    async () => { await signsQuietly(node.home); return certify(); }, o.deps);
  if (!r.ok) throw new Error(`${host} was not added: ${r.reason}`);
  return r.value;
}
