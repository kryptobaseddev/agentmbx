// T1195 (spec address-v1, owner decision D076): the one parser and formatter of Cleo addresses. It has no imports, so Nexus, CLEO and a
// browser use the same code (package export "agentmbx/address"). An address is a label: who it means now, and what they may do, is
// decided by ids elsewhere, never by this text. AgentMBX itself still speaks its present addresses until the one cut.

export type CleoAddress =
  | { kind: "namespace"; owner: string }
  | { kind: "cloud-agent"; owner: string; agent: string }
  | { kind: "project-role"; owner: string; project: string; role: string }
  | { kind: "device-project-role"; owner: string; device: string; project: string; role: string; instance?: string }
  | { kind: "device-agent"; owner: string; device: string; agent: string };

const PART = /^(?=.{2,40}$)[a-z0-9]+(?:-[a-z0-9]+)*$/, INSTANCE = /^(?=.{1,20}$)[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const RESERVED_OWNERS: ReadonlySet<string> = new Set(["nexus", "cleo", "cleocode", "admin", "api", "www", "relay", "owner", "system", "support"]);
/** Never an agent or a role; fine as the name of a project or a device. */
export const RESERVED_AGENTS: ReadonlySet<string> = new Set(["owner", "all", "everyone", "system"]);
/** The one answer to an address of an earlier form after the cut. It names no new address: the sender may not be allowed to know it. */
export const OLD_ADDRESS = "This address form is no longer used. Look the agent up in the directory.";

const named = (s: string): boolean => PART.test(s) && !RESERVED_AGENTS.has(s);

/** The address this text is, or null. Nothing is repaired: no trimming, no case folding, no Unicode mapping. */
export function parseAddress(text: string): CleoAddress | null {
  if (typeof text !== "string" || text.length > 200 || /[^a-z0-9.@-]/.test(text)) return null;
  const sides = text.split("@");
  if (sides.length > 2) return null;
  const host = sides.at(-1)!.split(".");
  if (host.pop() !== "nexus") return null;
  const owner = host.pop(), device = host.pop();
  if (owner === undefined || host.length || !PART.test(owner) || RESERVED_OWNERS.has(owner) || (device !== undefined && !PART.test(device))) return null;
  if (sides.length === 1) return device === undefined ? { kind: "namespace", owner } : null;
  const [first, role, instance, ...more] = sides[0]!.split(".");
  if (more.length) return null;
  if (role === undefined) return !named(first!) ? null : device === undefined ? { kind: "cloud-agent", owner, agent: first! } : { kind: "device-agent", owner, device, agent: first! };
  if (!PART.test(first!) || !named(role)) return null;
  if (device === undefined) return instance === undefined ? { kind: "project-role", owner, project: first!, role } : null;
  return instance === undefined ? { kind: "device-project-role", owner, device, project: first!, role }
    : INSTANCE.test(instance) ? { kind: "device-project-role", owner, device, project: first!, role, instance } : null;
}

/** The text of an address. Throws when its parts do not form one, so nothing that cannot be read back is ever written. */
export function formatAddress(a: CleoAddress): string {
  const left = a.kind === "namespace" ? "" : "agent" in a ? `${a.agent}@` : `${a.project}.${a.role}${"instance" in a && a.instance !== undefined ? `.${a.instance}` : ""}@`;
  const text = `${left}${"device" in a ? `${a.device}.` : ""}${a.owner}.nexus`;
  // Every part must read back as itself: a dot inside one would otherwise move it into the next.
  const parts = (x: CleoAddress | null) => JSON.stringify(x && Object.entries(x).filter(([, v]) => v !== undefined).sort(([p], [q]) => p < q ? -1 : 1));
  if (parts(parseAddress(text)) !== parts(a)) throw new Error("these parts do not form a Cleo address");
  return text;
}
