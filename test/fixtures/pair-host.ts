// A disposable host for pair-cli.test.ts. Only loopback listeners, no installed daemon or user configuration.
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import makeMdns from "multicast-dns";
import { fingerprint } from "../../src/crypto.ts";
import { encodeTxt, SERVICE } from "../../src/discovery.ts";
import { startServer } from "../../src/http.ts";
import { MbxNode } from "../../src/node.ts";

const bind = "127.0.0.1", host = process.argv[2];
const node = new MbxNode(process.env.MBX_HOME!, { host, bind, port: 0 });
const server = await startServer(node, 0, bind);
const port = (server.address() as AddressInfo).port;
writeFileSync(join(node.home, "config.json"), JSON.stringify({ host, bind, port }));
const addr = process.env.MBX_ADVERTISE = `${bind}:${port}`;
// A second listener for the same host lets peers addr prove the move with the existing pairing.
const moved = await startServer(node, 0, bind);
const next = `${bind}:${(moved.address() as AddressInfo).port}`;
process.env.MBX_SELF_ADDRS = [addr, next].join(",");

// Answer real DNS-SD queries on a private UDP port without announcing anything to the LAN.
const socket = createSocket("udp4");
socket.bind(0, bind);
await once(socket, "listening");
const dns = makeMdns({ socket, multicast: false, bind: false });
const fp = fingerprint(node.key.publicKey), name = `${host}.${SERVICE}`;
dns.on("query", (packet, remote) => {
  if (!packet.questions.some(q => q.name === SERVICE && q.type === "PTR")) return;
  dns.respond({ answers: [
    { name: SERVICE, type: "PTR", ttl: 120, data: name },
    { name, type: "SRV", ttl: 120, data: { port, priority: 0, weight: 0, target: host + ".local" } },
    { name, type: "TXT", ttl: 120, data: encodeTxt({ host, fp, v: "1" }) },
  ] }, remote);
});
process.on("disconnect", () => {
  dns.destroy();
  server.close();
  moved.close();
  node.close();
});
process.send!({ addr, next, fp, dnsPort: socket.address().port });
