// T866: a stand-in for one Codex session on a disposable host. It runs the real `agentmbx mcp` as its MCP server, so the
// identity lease and the session binding are the ones a Codex session makes, and calls its tools when the test asks.
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const [threadId] = process.argv.slice(2);
const client = new Client({ name: "codex", version: "test" });
await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(import.meta.dirname, "../../bin/agentmbx.js"), "mcp"],
  env: { ...process.env, MBX_CLI: "codex" } as Record<string, string>, stderr: "ignore" }));
const call = (name: string, args: Record<string, unknown>) => client.callTool({ name, arguments: args, _meta: { threadId } });
process.on("message", async (m: { seq: number; name: string; args: Record<string, unknown> }) => {
  try { process.send!({ seq: m.seq, result: await call(m.name, m.args) }); }
  catch (e) { process.send!({ seq: m.seq, error: (e as Error).message }); }
});
process.on("disconnect", () => void client.close().finally(() => process.exit(0)));
process.send!({ ready: true });
