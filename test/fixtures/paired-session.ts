// T851, T866: stand in for a provider on a disposable host. The MCP process, lease and bindings are real.
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [provider, id] = process.argv.slice(2);
const meta = provider === "opencode" ? { "ai.opencode/sessionID": id } : { threadId: id };
const client = new Client({ name: provider, version: "test" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dirname, "../../bin/agentmbx.js"), "mcp"],
  env: { ...process.env, MBX_CLI: provider } as Record<string, string>, stderr: "ignore" }));
const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args, _meta: meta });
process.on("message", async (m: { seq: number; name: string; args: Record<string, unknown> }) => {
  try { process.send!({ seq: m.seq, result: await call(m.name, m.args) }); }
  catch (e) { process.send!({ seq: m.seq, error: (e as Error).message }); }
});
process.on("disconnect", () => void client.close().finally(() => process.exit(0)));
process.send!({ ready: true });
