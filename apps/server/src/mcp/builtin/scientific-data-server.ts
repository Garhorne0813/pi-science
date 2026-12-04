import {
  builtinEgressLogger,
  setBuiltinEgressSink,
} from "../../security/egress-audit-transport.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { getScientificDomain } from "./registry.js";

const domain = getScientificDomain(process.argv[2] ?? "");
const server = new McpServer(
  { name: `pi-science-${domain.domain}`, version: "1.1.0" },
  { capabilities: { logging: {} } },
);

for (const tool of domain.tools) await tool.register(server);

setBuiltinEgressSink((entry) =>
  server.sendLoggingMessage({ level: "info", logger: builtinEgressLogger, data: entry }),
);
await server.connect(new StdioServerTransport());
