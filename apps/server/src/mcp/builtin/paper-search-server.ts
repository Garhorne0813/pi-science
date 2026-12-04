import {
  builtinEgressLogger,
  setBuiltinEgressSink,
} from "../../security/egress-audit-transport.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { paperSearchProtocolTools } from "./domains/paper-search.js";

const server = new McpServer(
  { name: "pi-science-paper-search", version: "1.3.0" },
  { capabilities: { logging: {} } },
);

for (const tool of paperSearchProtocolTools) await tool.register(server);

setBuiltinEgressSink((entry) =>
  server.sendLoggingMessage({ level: "info", logger: builtinEgressLogger, data: entry }),
);
await server.connect(new StdioServerTransport());
