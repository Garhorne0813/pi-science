import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { getScientificDomain } from "./registry.js";

const domain = getScientificDomain(process.argv[2] ?? "");
const server = new McpServer({ name: `pi-science-${domain.domain}`, version: "1.0.0" });

for (const tool of domain.tools) await tool.register(server);

await server.connect(new StdioServerTransport());
