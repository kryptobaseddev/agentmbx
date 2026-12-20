// Preload in the discover CLI only. Keep the DNS codec and browse logic, redirect multicast to our test host.
import { createSocket } from "node:dgram";
import { once } from "node:events";
import { registerHooks } from "node:module";
import makeMdns from "multicast-dns";

const ip = "127.0.0.1", socket = createSocket("udp4");
socket.bind(0, ip);
await once(socket, "listening");
export default () => makeMdns({ socket, multicast: false, bind: false, ip, port: Number(process.env.TEST_DNS_PORT) });
registerHooks({ resolve(specifier, context, next) {
  if (specifier === "multicast-dns") return { url: import.meta.url, shortCircuit: true };
  return next(specifier, context);
} });
