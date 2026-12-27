// T929: the daemon's MBXRPC1 worker thread. It holds its own store connection, like a CLI process, and runs each verb for the
// caller pid the daemon read from the socket. Requests interleave only at awaits (an identity claim waiting for its holder). A request the daemon already cancelled (flag 2), or one past its deadline, never runs.
import { parentPort, workerData } from "node:worker_threads";
import { encodeOnWorker, runRpcVerb, WRITE_VERBS, type PeerBinding, type RpcEncoded, type WorkerJob, type RpcResponse } from "./daemon-rpc.ts";
import { IdentityLeases } from "./identity-leases.ts";
import { projectBacklog } from "./project-backlog.ts";
import { deferCheckpoints } from "./store.ts";
import { version } from "./version.ts";
import { MbxNode } from "./node.ts";
import { procParallel, type FreshRead } from "./proc.ts";

const { home, host } = workerData as { home: string; host: string };
let node: MbxNode | null = null, wrote = () => {};
const open = (): MbxNode => { const n = new MbxNode(home, { host }); wrote = deferCheckpoints(n.store); return n; }; // T1060
// T935: a re-check of several pids reads them in parallel on the daemon thread (one ps -p each) while this thread waits. A read
// that has not answered within its timeout is unknown for every pid, never retried from here.
procParallel.readSync = (pids, ms) => {
  const sab = new SharedArrayBuffer(8 + 16384), head = new Int32Array(sab, 0, 2);
  parentPort!.postMessage({ ps: { pids, ms, sab } });
  if (Atomics.wait(head, 0, 0, ms + 50) === "timed-out" || Atomics.load(head, 0) !== 1) return new Map(pids.map((p): [number, FreshRead] => [p, null]));
  return new Map(JSON.parse(Buffer.from(new Uint8Array(sab, 8, head[1])).toString("utf8")) as [number, FreshRead][]);
};
parentPort!.on("message", (m: { seq: number; req: WorkerJob; pid: number; deadlineAt: number; flag: SharedArrayBuffer; peer?: PeerBinding }) => {
  void (async () => {
    const flag = new Int32Array(m.flag);
    if (Date.now() >= m.deadlineAt - 20 || Atomics.compareExchange(flag, 0, 0, 1) !== 0) return; // the daemon answers E_BUSY for it
    let res: RpcResponse;
    if (m.req.verb === "mcp.backlog") {
      // Keep lease validation, lead authority and every count in the same synchronous read snapshot.
      const { agent, token, project } = m.req;
      try {
        const n = node ??= open();
        n.store.assertCurrent(version());
        const data = new IdentityLeases(n.store).withHeldRead(agent, token, () => projectBacklog(n, agent, project));
        res = { v: 1, id: null, ok: true, data };
      } catch (e) {
        const error = e as NodeJS.ErrnoException;
        res = { v: 1, id: null, ok: false, error: { code: error.code ?? "E_RPC_WORKER", message: error.message, outcome: "none" } };
      }
      parentPort!.postMessage({ seq: m.seq, res });
      return;
    }
    try { node ??= open(); res = await runRpcVerb(node, m.req, m.pid, m.deadlineAt, m.peer); }
    catch (e) { res = { v: 1, id: m.req.id, ok: false, error: { code: "E_RPC_WORKER", message: (e as Error).message, outcome: "unknown" } }; }
    // T966: the answer crosses as its JSON text (one string to copy), not as an object graph to clone.
    let out: RpcEncoded;
    try { out = encodeOnWorker(res); }
    catch (e) { out = encodeOnWorker({ v: 1, id: m.req.id, ok: false, error: { code: "E_RPC_WORKER", message: `the answer could not be encoded: ${(e as Error).message}`, outcome: res.ok && WRITE_VERBS.has(m.req.verb) ? "unknown" : "none" } }); }
    parentPort!.postMessage({ seq: m.seq, res: out, peer: m.peer });
    if (WRITE_VERBS.has(m.req.verb)) wrote();
  })();
});
// T1003: the store opens now, before any job's deadline; a failed open is retried, and reported, by the first job.
try { node = open(); } catch { /* the first job opens it again */ }
parentPort!.postMessage({ ready: true });
