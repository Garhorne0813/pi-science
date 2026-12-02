import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { paperSearchProtocolTools } from "./domains/paper-search.js";

const server = new McpServer({ name: "pi-science-paper-search", version: "1.2.0" });

for (const tool of paperSearchProtocolTools) await tool.register(server);

await server.connect(new StdioServerTransport());
