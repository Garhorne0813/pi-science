import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { McpConnectorCreate, McpToolSummary } from "@pi-science/contracts";
import { builtinDomains } from "./builtin/registry.js";

export interface BuiltinMcpConnector {
  connector_id: string;
  enabled_by_default: boolean;
  definition: Omit<McpConnectorCreate, "enabled">;
  tools: McpToolSummary[];
}

export function builtinMcpConnectors(): BuiltinMcpConnector[] {
  const paperRuntime = paperSearchRuntime();
  const scientificRuntime = scientificDataRuntime();
  return builtinDomains.map((domain) => {
    const isPaperSearch = domain.domain === "paper_search";
    const runtime = isPaperSearch ? paperRuntime : scientificRuntime;
    return {
      connector_id: domain.connectorId,
      enabled_by_default: domain.enabledByDefault,
      definition: {
        name: domain.name,
        display_name: domain.displayName,
        description: domain.description,
        transport: "stdio",
        endpoint_url: null,
        command: runtime.command,
        args: isPaperSearch ? runtime.args : [...runtime.args, domain.domain],
        socket_path: null,
        runtime_config: {
          lifecycle: "lazy",
          expose_resources: false,
          include_tools: [],
          exclude_tools: [],
          environment: {},
          headers: {},
          auth: "none",
          allow_private: false,
          terms_url: domain.termsUrl,
          ...(domain.privacyUrl ? { privacy_url: domain.privacyUrl } : {}),
        },
        credential_ref: null,
      },
      tools: domain.tools.map((tool) => tool.toSummary()),
    };
  });
}

function paperSearchRuntime(): { command: string; args: string[] } {
  const here = dirname(fileURLToPath(import.meta.url));
  const compiled = resolve(here, "builtin", "paper-search-server.js");
  if (existsSync(compiled)) return { command: process.execPath, args: [compiled] };
  // Use the fixed Node executable and loader rather than a package-manager
  // shell shim, which needs broad PATH and symlink traversal permissions.
  const source = resolve(here, "builtin", "paper-search-server.ts");
  if (existsSync(source))
    return process.env.PI_TSX_PATH
      ? { command: process.env.PI_TSX_PATH, args: [source] }
      : { command: process.execPath, args: ["--import", import.meta.resolve("tsx"), source] };
  return { command: process.execPath, args: [compiled] };
}

function scientificDataRuntime(): { command: string; args: string[] } {
  const here = dirname(fileURLToPath(import.meta.url));
  const compiled = resolve(here, "builtin", "scientific-data-server.js");
  if (existsSync(compiled)) return { command: process.execPath, args: [compiled] };
  const source = resolve(here, "builtin", "scientific-data-server.ts");
  if (existsSync(source))
    return process.env.PI_TSX_PATH
      ? { command: process.env.PI_TSX_PATH, args: [source] }
      : { command: process.execPath, args: ["--import", import.meta.resolve("tsx"), source] };
  return { command: process.execPath, args: [compiled] };
}
