// T1066: GET /v1/status?schema=mbx.status/v2 latency for a bound session whose mailbox holds unread mail with task refs
// (the snapshot's threads_by_task). One in-process daemon HTTP server on a loopback ephemeral port, in a temp HOME and
// MBX home; it never touches ~/.local/share/agentmbx or the running daemon, and spawns no load.
//
//   node bench/status-v2.ts [--n 300] [--unread 200] [--others 500]
//
// --unread: unread messages for the session's mailbox, each naming one of 30 tasks; --others: mail for other mailboxes.
// Requests run one at a time; the first 20 are warm-up. Prints p50/p95/p99/max in ms.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";

const arg = (k: string, d: number) => { const i = process.argv.indexOf(`--${k}`); return i > 0 ? Math.max(0, Number(process.argv[i + 1])) : d; };
const N = Math.max(1, arg("n", 300)), UNREAD = arg("unread", 200), OTHERS = arg("others", 500), WARMUP = 20;
const root = mkdtempSync(join(tmpdir(), "mbx-bench-status-"));
process.env.HOME = root;
process.env.XDG_DATA_HOME = join(root, "xdg");
process.env.AGENTMBX_NO_UPDATE_CHECK = "1";

const { MbxNode } = await import("../src/node.ts");
const { IdentityLeases, inspectLeaseProcess } = await import("../src/identity-leases.ts");
const { startServer } = await import("../src/http.ts");
const { cleoSessionKey } = await import("../src/status-identity.ts");

const node = new MbxNode(join(root, "mail"), { host: "bench" });
const sid = "bench-session";
new IdentityLeases(node.store).claim("bench-lead", { pid: process.pid, start: inspectLeaseProcess(process.pid).start!, keyFp: "aaaa-bbbb-cccc-1066", cli: "claude", sessionId: sid });
node.bindSession({ agent: "bench-lead", cli: "claude", session_id: sid, cwd: root, pid: process.pid, session_key: "k" });
node.store.set(cleoSessionKey("claude", sid), JSON.stringify({ cleo_session_id: "ses_bench", at: Date.now() }));
type Draft = Parameters<InstanceType<typeof MbxNode>["send"]>[0];
for (let i = 0; i < UNREAD; i++) node.send({ from: "boss", to: ["bench-lead"], subject: `m${i}`, body: `work on T${1000 + (i % 30)}`, kind: "message" } as unknown as Draft);
for (let i = 0; i < OTHERS; i++) node.send({ from: "boss", to: [`other-${i % 5}`], subject: `o${i}`, body: `T${2000 + (i % 30)}`, kind: "message" } as unknown as Draft);

const server = await startServer(node, 0, "127.0.0.1");
const { port } = server.address() as AddressInfo;
const url = `http://127.0.0.1:${port}/v1/status?cli=claude&session=${sid}&schema=${encodeURIComponent("mbx.status/v2")}`;
const xs: number[] = [];
let last: Record<string, unknown> = {};
try {
  for (let i = 0; i < N + WARMUP; i++) {
    const t0 = performance.now();
    const res = await fetch(url);
    if (!res.ok) throw new Error(`GET /v1/status answered ${res.status}`);
    last = await res.json() as Record<string, unknown>;
    if (i >= WARMUP) xs.push(performance.now() - t0);
  }
} finally { server.close(); node.close(); rmSync(root, { recursive: true, force: true }); }
const s = xs.sort((a, b) => a - b), at = (p: number) => s[Math.min(s.length - 1, Math.max(0, Math.ceil(p * s.length) - 1))]!;
const tasks = (last.threads_by_task as unknown[] | undefined)?.length ?? 0;
console.log(`GET /v1/status mbx.status/v2: n=${s.length} unread=${String(last.unread)} threads_by_task=${tasks} others=${OTHERS} node ${process.version}`);
console.log(`p50 ${at(0.5).toFixed(2)} ms  p95 ${at(0.95).toFixed(2)} ms  p99 ${at(0.99).toFixed(2)} ms  max ${s[s.length - 1]!.toFixed(2)} ms`);
