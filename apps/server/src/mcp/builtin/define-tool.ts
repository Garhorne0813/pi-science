import type { McpServer, ToolCallback } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { McpToolSummary } from "@pi-science/contracts";
import type { z } from "zod";

export interface ToolMetadata {
  name: string;
  title: string;
  description: string;
  /** Settings-facing text; defaults to the MCP description when omitted. */
  catalogDescription?: string;
}

export interface ToolImplementation<S extends z.ZodObject> {
  inputSchema: S;
  execute(input: z.output<S>): Promise<Record<string, unknown>>;
}

export interface BuiltinTool {
  readonly name: string;
  toSummary(): McpToolSummary;
  register(server: McpServer): Promise<void>;
}

export interface BuiltinDomain {
  connectorId: string;
  /** Stable domain id used by the scientific-data server argv and registry lookup. */
  domain: string;
  name: string;
  displayName: string;
  description: string;
  enabledByDefault: boolean;
  termsUrl: string;
  privacyUrl?: string;
  tools: readonly BuiltinTool[];
}

const annotations = { readOnlyHint: true, openWorldHint: true } as const;

/**
 * Binds one tool's metadata, input schema, and handler to a single declaration.
 * Registration still goes through the official MCP SDK's `registerTool`.
 */
export function defineTool<S extends z.ZodObject>(
  meta: ToolMetadata,
  load: () => Promise<ToolImplementation<S>>,
): BuiltinTool {
  return {
    name: meta.name,
    toSummary() {
      return {
        name: meta.name,
        title: meta.title,
        description: meta.catalogDescription ?? meta.description,
        read_only: true,
        decision: "ask",
      };
    },
    async register(server) {
      const { inputSchema, execute } = await load();
      const callback = async (input: z.output<S>) => {
        const value = await execute(input);
        return {
          content: [{ type: "text" as const, text: JSON.stringify(value, null, 2) }],
          structuredContent: value,
        };
      };
      // The SDK's conditional callback type erases the output type of a generic
      // schema to Record<string, unknown>; the assertion restores the type that
      // was already checked when `execute` was bound above.
      server.registerTool(
        meta.name,
        { title: meta.title, description: meta.description, inputSchema, annotations },
        callback as ToolCallback<S>,
      );
    },
  };
}
