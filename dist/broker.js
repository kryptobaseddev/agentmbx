// Broker prototype (DURABLE-RUNTIME.md, phases 2 to 4): one per-host process owns the store and serves hooks, the CLI and
// MCP proxies over a private Unix socket, and a new version takes over without dropping a client.
//
// Handoff, with no gap a client can see:
//   1. The new broker listens on its OWN socket (run/b-<pid>-<rand>.sock, mode 0600 in a 0700 dir) and claims a higher
//      fencing epoch (in the store when one is given), so from here on the old broker's fenced writes fail.
//   2. It swaps run/broker.sock, a symlink, to its socket with rename(2), which is atomic: every new connection reaches
//      the new broker, and none sees a missing path.
//   3. It tells the old broker to drain. The old broker stops accepting, finishes the requests already running, answers
//      later requests on old connections with DRAINING (the client retries them on the new broker), tells subscribers
//      to reconnect, then closes and removes its socket.
// Clients never block a session: brokerCall() has a short deadline and throws BROKER_UNAVAILABLE so callers fall back
// (hooks: fail open; CLI: direct store). BrokerSession is the long-lived MCP side: it reconnects and resubscribes.
import { chmodSync, mkdirSync, readlinkSync, renameSync, rmSync, symlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { basename, join } from "node:path";
import { randomBytes } from "node:crypto";
export const BROKER_PROTO = 1;
export const runDir = (home) => join(home, "run");
export const brokerLink = (home) => join(runDir(home), "broker.sock");
const err = (code, message) => Object.assign(new Error(message), { code });
/** Fencing epoch in the store: each new broker takes a higher one; a write by an older broker fails BROKER_FENCED. */
export const EPOCH_KEY = "broker-epoch";
export function claimEpoch(store) {
    return store.tx(() => { const n = Number(store.get(EPOCH_KEY) ?? 0) + 1; store.set(EPOCH_KEY, String(n)); return n; });
}
function lines(sock, onLine) {
    let buf = "";
    sock.setEncoding("utf8");
    sock.on("data", (chunk) => {
        buf += chunk;
        for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
            const line = buf.slice(0, i);
            buf = buf.slice(i + 1);
            if (line.trim())
                try {
                    onLine(JSON.parse(line));
                }
                catch { /* malformed line: ignored */ }
        }
    });
}
const send = (sock, msg) => { if (!sock.destroyed && sock.writable)
    sock.write(JSON.stringify(msg) + "\n"); };
export async function startBroker(o) {
    const dir = runDir(o.home), link = brokerLink(o.home);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
    const own = join(dir, `b-${process.pid}-${randomBytes(4).toString("hex")}.sock`);
    const conns = new Set(), subscribed = new Set();
    let inflight = 0, draining = false, idle = null;
    const epoch = o.store ? claimEpoch(o.store) : Date.now();
    const ctx = {
        epoch, version: o.version,
        fenced: (fn) => {
            if (!o.store)
                return fn();
            return o.store.tx(() => {
                if (Number(o.store.get(EPOCH_KEY) ?? 0) !== epoch)
                    throw err("BROKER_FENCED", "a newer broker owns the store");
                return fn();
            });
        },
    };
    const builtins = {
        hello: () => ({ proto: BROKER_PROTO, version: o.version, epoch, pid: process.pid }),
        subscribe: () => ({ ok: true }),
        "broker.drain": () => { setImmediate(() => void broker.drain()); return { ok: true }; },
    };
    const server = createServer(sock => {
        if (draining) {
            sock.destroy();
            return;
        }
        conns.add(sock);
        sock.on("close", () => { conns.delete(sock); subscribed.delete(sock); });
        sock.on("error", () => { });
        lines(sock, async (msg) => {
            if (msg.method === undefined || msg.id === undefined)
                return;
            if (draining && msg.method !== "hello")
                return send(sock, { id: msg.id, error: { code: "DRAINING", message: "broker is handing over; retry on the new broker" } });
            const h = builtins[msg.method] ?? o.handlers?.[msg.method];
            if (!h)
                return send(sock, { id: msg.id, error: { code: "NO_METHOD", message: msg.method } });
            inflight++;
            try {
                const result = await h(msg.params, ctx);
                if (msg.method === "subscribe")
                    subscribed.add(sock);
                send(sock, { id: msg.id, result });
            }
            catch (e) {
                send(sock, { id: msg.id, error: { code: String(e.code ?? "ERROR"), message: e.message } });
            }
            finally {
                inflight--;
                if (inflight === 0 && idle)
                    idle();
            }
        });
    });
    await new Promise((resolve, reject) => { server.once("error", reject); server.listen(own, () => { server.off("error", reject); resolve(); }); });
    chmodSync(own, 0o600);
    let previous = null;
    try {
        previous = join(dir, readlinkSync(link));
    }
    catch { /* first broker, or a plain file */ }
    const tmp = `${link}.${randomBytes(4).toString("hex")}`;
    symlinkSync(basename(own), tmp);
    renameSync(tmp, link); // atomic: new connections now reach this broker
    let resolveClosed;
    const closed = new Promise(r => { resolveClosed = r; });
    let drainOnce = null;
    const broker = {
        path: own, epoch, version: o.version, closed,
        notify(method, params) { for (const s of subscribed)
            send(s, { method, params }); },
        drain() {
            return drainOnce ??= (async () => {
                draining = true;
                server.close(); // stop accepting; the link already points elsewhere (or nowhere, on shutdown)
                for (const s of subscribed)
                    send(s, { method: "broker.reconnect", params: { reason: "handover" } });
                if (inflight)
                    await new Promise(r => { idle = r; setTimeout(r, o.drainMs ?? 10_000).unref(); });
                for (const s of conns)
                    s.end();
                try {
                    if (join(dir, readlinkSync(link)) === own)
                        rmSync(link, { force: true });
                }
                catch { /* link moved on */ }
                rmSync(own, { force: true });
                resolveClosed();
            })();
        },
    };
    // Tell the predecessor to drain. A dead predecessor (crashed, socket file left behind) just gets its file removed.
    if (previous && previous !== own) {
        const prev = previous;
        await new Promise(resolve => {
            const s = createConnection(prev);
            const done = () => { s.destroy(); resolve(); };
            s.once("connect", () => { send(s, { id: 0, method: "broker.drain" }); setTimeout(done, 50).unref(); });
            s.once("error", () => { rmSync(prev, { force: true }); done(); });
        });
    }
    return broker;
}
/** One request with a hard deadline. Throws BROKER_UNAVAILABLE (no broker, or no answer in time) so the caller falls
 *  back; a DRAINING answer or a connection lost mid-request is retried on the current link within the deadline. */
export async function brokerCall(home, method, params, o = {}) {
    const deadline = Date.now() + (o.timeoutMs ?? 300);
    for (let attempt = 0;; attempt++) {
        const left = deadline - Date.now();
        if (left <= 0)
            throw err("BROKER_UNAVAILABLE", `no broker answer for ${method}`);
        const out = await new Promise(resolve => {
            const s = createConnection(brokerLink(home));
            let settled = false;
            const finish = (r) => { if (settled)
                return; settled = true; clearTimeout(t); s.destroy(); resolve(r); };
            const t = setTimeout(() => finish({ retry: false, error: err("BROKER_UNAVAILABLE", `broker timed out on ${method}`) }), left);
            s.once("error", () => finish({ retry: attempt < 20, error: err("BROKER_UNAVAILABLE", "no broker listening") }));
            s.once("close", () => finish({ retry: true, error: err("BROKER_UNAVAILABLE", "broker closed the connection") }));
            s.once("connect", () => send(s, { id: 1, method, params }));
            lines(s, msg => {
                if (msg.id !== 1)
                    return;
                if (msg.error?.code === "DRAINING")
                    return finish({ retry: true, error: err("BROKER_UNAVAILABLE", "broker draining") });
                if (msg.error)
                    return finish({ retry: false, error: err(msg.error.code, msg.error.message) });
                finish({ retry: false, value: msg.result });
            });
        });
        if (!out.error)
            return out.value;
        if (!out.retry)
            throw out.error;
        await new Promise(r => setTimeout(r, Math.min(5 * (attempt + 1), 25)));
    }
}
/** Long-lived client (the MCP proxy side): follows the broker across handovers and restarts, and stays subscribed.
 *  On a handover it opens the new connection at once for new calls, and keeps the old one only to receive the answers
 *  to requests the old broker is still finishing. A request the old broker refused (DRAINING) is resent on the new
 *  connection; one whose connection died unanswered is resent too, so write methods must carry an idempotency key. */
export class BrokerSession {
    #sock = null;
    #nextId = 1;
    #closed = false;
    #backoff = 25;
    #connecting = false;
    #pending = new Map();
    version = null;
    reconnects = 0;
    home;
    onNotify;
    constructor(home, onNotify = () => { }) { this.home = home; this.onNotify = onNotify; }
    start() { return this.#connect(); }
    #connect() {
        if (this.#connecting)
            return Promise.resolve();
        this.#connecting = true;
        return new Promise(resolve => {
            const attempt = () => {
                if (this.#closed) {
                    this.#connecting = false;
                    return resolve();
                }
                const s = createConnection(brokerLink(this.home));
                s.once("error", () => { setTimeout(attempt, this.#backoff); this.#backoff = Math.min(this.#backoff * 2, 1000); });
                s.once("connect", () => {
                    this.#sock = s;
                    this.#backoff = 25;
                    this.#connecting = false;
                    s.on("error", () => { });
                    s.once("close", () => this.#closedSocket(s));
                    lines(s, msg => this.#onMessage(s, msg));
                    send(s, { id: 0, method: "hello" });
                    send(s, { id: -1, method: "subscribe" });
                    for (const [id, p] of this.#pending)
                        if (!p.on) {
                            p.on = s;
                            send(s, { id, method: p.method, params: p.params });
                        }
                    resolve();
                });
            };
            attempt();
        });
    }
    #handover() { this.#sock = null; if (!this.#closed) {
        this.reconnects++;
        void this.#connect();
    } }
    #closedSocket(s) {
        for (const p of this.#pending.values())
            if (p.on === s)
                p.on = null; // unanswered: resend on the next connection
        if (this.#sock === s)
            this.#handover();
        else if (this.#sock)
            for (const [id, p] of this.#pending)
                if (!p.on) {
                    p.on = this.#sock;
                    send(this.#sock, { id, method: p.method, params: p.params });
                }
    }
    #onMessage(s, msg) {
        if (msg.method === "broker.reconnect") {
            if (this.#sock === s)
                this.#handover();
            return;
        } // old socket stays for in-flight answers
        if (msg.method)
            return this.onNotify(msg.method, msg.params);
        if (msg.id === 0 && msg.result) {
            this.version = msg.result.version;
            return;
        }
        const p = typeof msg.id === "number" ? this.#pending.get(msg.id) : undefined;
        if (!p || p.on !== s)
            return;
        if (msg.error?.code === "DRAINING") {
            p.on = null;
            if (this.#sock === s)
                this.#handover();
            if (this.#sock) {
                p.on = this.#sock;
                send(this.#sock, { id: msg.id, method: p.method, params: p.params });
            }
            return;
        }
        this.#pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error)
            p.reject(err(msg.error.code, msg.error.message));
        else
            p.resolve(msg.result);
    }
    call(method, params, timeoutMs = 2000) {
        const id = this.#nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => { this.#pending.delete(id); reject(err("BROKER_UNAVAILABLE", `no broker answer for ${method}`)); }, timeoutMs);
            this.#pending.set(id, { method, params, on: this.#sock, resolve, reject, timer });
            if (this.#sock)
                send(this.#sock, { id, method, params });
        });
    }
    close() { this.#closed = true; this.#sock?.destroy(); for (const p of this.#pending.values()) {
        clearTimeout(p.timer);
        p.reject(err("BROKER_UNAVAILABLE", "session closed"));
    } this.#pending.clear(); }
}
