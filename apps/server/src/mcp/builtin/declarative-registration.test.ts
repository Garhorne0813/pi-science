import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { McpRepository } from "../../storage/sqlite/repositories/mcp-repository.js";
import { WorkspaceRepository } from "../../storage/sqlite/repositories/workspace-repository.js";
import { InMemorySqliteStateStore } from "../../storage/sqlite/state-store.js";
import { builtinMcpConnectors } from "../builtin-connectors.js";
import { McpConnectorService } from "../connector-service.js";
import { McpRuntimeProjection } from "../runtime-projection.js";
import { paperSearchProtocolTools } from "./domains/paper-search.js";
import { defineTool } from "./define-tool.js";
import {
  builtinDomains,
  getBuiltinDomain,
  getScientificDomain,
  scientificDomains,
} from "./registry.js";

type BaselineTool = {
  name: string;
  title: string | null;
  description: string | null;
  read_only: boolean | null;
  decision: string;
};
type BaselineConnector = {
  connector_id: string;
  enabled_by_default: boolean;
  definition: {
    command: string | null;
    args: string[] | null;
    runtime_config: Record<string, unknown>;
    [key: string]: unknown;
  };
  tools: BaselineTool[];
};
type BaselineProtocol = {
  connector_id: string;
  server: { name: string; version: string } | undefined;
  capabilities: unknown;
  tools: unknown[];
};

// Captured from the pre-refactor servers through the official MCP client
// (connector projection + real tools/list). Never regenerate these from the
// declarative registry: that would make the compatibility tests circular.
// The initialize baseline was explicitly versioned for the SQLite audit channel.
const fixture = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`./__fixtures__/${name}`, import.meta.url), "utf8"));
const definitions = fixture("builtin-connectors.baseline.json") as BaselineConnector[];
const protocol = fixture("builtin-tools-list.baseline.json") as BaselineProtocol[];

/** The launcher shape (compiled vs tsx source mode) is environment-dependent. */
function runtimeShape(command: string | null | undefined, args: string[] | null | undefined) {
  const values = args ?? [];
  const index = values.findIndex((arg) =>
    /(paper-search|scientific-data)-server\.(?:ts|js)$/.test(arg),
  );
  const entry =
    index >= 0
      ? /((?:paper-search|scientific-data)-server)\.(?:ts|js)$/.exec(values[index]!)?.[1]
      : undefined;
  return {
    command: command ? "<runtime>" : "<missing>",
    entry: entry ?? "<unknown>",
    suffix: index >= 0 ? values.slice(index + 1) : values,
  };
}

/** Records initialize traffic without changing the SDK client/server behavior. */
class RecordingTransport implements Transport {
  readonly sent: JSONRPCMessage[] = [];
  readonly received: JSONRPCMessage[] = [];
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  constructor(private readonly inner: Transport) {
    inner.onmessage = (message) => {
      this.received.push(message);
      this.onmessage?.(message);
    };
    inner.onerror = (error) => this.onerror?.(error);
    inner.onclose = () => this.onclose?.();
  }
  start() {
    return this.inner.start();
  }
  async send(message: JSONRPCMessage) {
    this.sent.push(message);
    await this.inner.send(message);
  }
  close() {
    return this.inner.close();
  }
}

function responseText(content: unknown): string {
  return Array.isArray(content)
    ? content
        .map((item) =>
          item &&
          typeof item === "object" &&
          "type" in item &&
          item.type === "text" &&
          "text" in item
            ? String(item.text)
            : "",
        )
        .filter(Boolean)
        .join("\n")
    : "";
}

function processGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch {
    return true;
  }
}

describe("builtin MCP declarative registration", () => {
  it("preserves every connector and tool from the frozen registry baseline", () => {
    expect(builtinDomains).toHaveLength(18);
    expect(scientificDomains).toHaveLength(17);
    expect(builtinDomains.flatMap((domain) => domain.tools)).toHaveLength(85);
    expect(new Set(builtinDomains.map((domain) => domain.connectorId)).size).toBe(18);
    expect(new Set(builtinDomains.map((domain) => domain.domain)).size).toBe(18);
    for (const domain of builtinDomains)
      expect(new Set(domain.tools.map((tool) => tool.name)).size).toBe(domain.tools.length);
    expect(
      builtinDomains.map((domain) => [domain.connectorId, domain.tools.map((tool) => tool.name)]),
    ).toEqual(
      definitions.map((connector) => [
        connector.connector_id,
        connector.tools.map((tool) => tool.name),
      ]),
    );
    expect(getBuiltinDomain("literature_graph").connectorId).toBe("mcp_builtin_literature_graph");
    // The scientific-data server must keep rejecting Paper Search and unknown ids.
    expect(() => getScientificDomain("paper_search")).toThrow(
      "Unknown scientific data connector 'paper_search'",
    );
    expect(() => getScientificDomain("missing")).toThrow(
      "Unknown scientific data connector 'missing'",
    );
  });

  it("registers a declared tool through the official SDK and preserves its result shape", async () => {
    const tool = defineTool(
      {
        name: "double_number",
        title: "Double Number",
        description: "Double an integer.",
        catalogDescription: "Doubles an integer.",
      },
      async () => ({
        inputSchema: z.strictObject({ value: z.number().int() }),
        execute: async (input) => ({ doubled: input.value * 2 }),
      }),
    );
    expect(tool.toSummary()).toEqual({
      name: "double_number",
      title: "Double Number",
      description: "Doubles an integer.",
      read_only: true,
      decision: "ask",
    });
    const server = new McpServer({ name: "define-tool-test", version: "1" });
    await tool.register(server);
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "define-tool-test-client", version: "1" });
    await client.connect(clientTransport);
    try {
      const listed = await client.listTools();
      expect(listed.tools).toMatchObject([
        {
          name: "double_number",
          title: "Double Number",
          description: "Double an integer.",
          annotations: { readOnlyHint: true, openWorldHint: true },
        },
      ]);
      const called = await client.callTool({
        name: "double_number",
        arguments: { value: 21 },
      });
      expect(called.structuredContent).toEqual({ doubled: 42 });
      expect(called.content).toEqual([
        { type: "text", text: JSON.stringify({ doubled: 42 }, null, 2) },
      ]);
      const invalid = await client.callTool({
        name: "double_number",
        arguments: { value: 21, extra: true },
      });
      expect(invalid.isError).toBe(true);
    } finally {
      await client.close();
      await server.close();
    }
  });

  it("projects connector definitions and settings summaries byte-for-byte", () => {
    const connectors = builtinMcpConnectors();
    expect(connectors).toHaveLength(definitions.length);
    for (const [index, connector] of connectors.entries()) {
      const baseline = definitions[index]!;
      expect(connector.connector_id).toBe(baseline.connector_id);
      expect(connector.enabled_by_default).toBe(baseline.enabled_by_default);
      const { command, args, ...definition } = connector.definition;
      const {
        command: baselineCommand,
        args: baselineArgs,
        ...baselineDefinition
      } = baseline.definition;
      expect(definition).toEqual(baselineDefinition);
      expect(runtimeShape(command, args)).toEqual(runtimeShape(baselineCommand, baselineArgs));
      // upsertBuiltin and ensureBuiltins compare JSON strings, so key order matters.
      expect(JSON.stringify(connector.definition.runtime_config)).toBe(
        JSON.stringify(baseline.definition.runtime_config),
      );
      expect(JSON.stringify(connector.tools)).toBe(JSON.stringify(baseline.tools));
    }
  });

  it("keeps Paper Search protocol order independent from its Settings order", () => {
    const paper = definitions.find(
      (connector) => connector.connector_id === "mcp_builtin_paper_search",
    )!;
    const paperProtocol = protocol.find(
      (connector) => connector.connector_id === "mcp_builtin_paper_search",
    )!;
    expect(paper.tools.map((tool) => tool.name)).toEqual([
      "search_pubmed",
      "search_arxiv",
      "search_crossref",
      "search_biorxiv_preprints",
      "get_europe_pmc_full_text",
    ]);
    expect(paperSearchProtocolTools.map((tool) => tool.name)).toEqual([
      "search_crossref",
      "search_pubmed",
      "search_arxiv",
      "search_biorxiv_preprints",
      "get_europe_pmc_full_text",
    ]);
    expect(paperProtocol.tools.map((tool) => (tool as { name: string }).name)).toEqual(
      paperSearchProtocolTools.map((tool) => tool.name),
    );
  });

  it("serves the frozen tools/list baseline and validates every tool through tools/call", async () => {
    const connectors = builtinMcpConnectors();
    const results: BaselineProtocol[] = [];
    let validatedTools = 0;
    for (const [index, connector] of connectors.entries()) {
      const client = new Client({ name: "pi-science-builtin-baseline", version: "1" });
      const inner = new StdioClientTransport({
        command: connector.definition.command!,
        args: connector.definition.args!,
        stderr: "pipe",
      });
      const transport = new RecordingTransport(inner);
      let stderr = "";
      inner.stderr?.on("data", (chunk) => {
        stderr += String(chunk);
      });
      let pid: number | null = null;
      try {
        await client.connect(transport);
        pid = inner.pid;
        const initializeRequest = transport.sent[0] as unknown as {
          method?: string;
          params?: { protocolVersion?: string };
        };
        const initializeResponse = transport.received[0] as unknown as {
          result?: {
            protocolVersion?: string;
            capabilities?: unknown;
            serverInfo?: unknown;
          };
        };
        expect(initializeRequest.method).toBe("initialize");
        expect(typeof initializeRequest.params?.protocolVersion).toBe("string");
        expect(initializeResponse.result?.protocolVersion).toBe(
          initializeRequest.params?.protocolVersion,
        );
        expect(initializeResponse.result?.capabilities).toEqual(protocol[index]!.capabilities);
        expect(initializeResponse.result?.serverInfo).toEqual(protocol[index]!.server);
        expect(client.getServerCapabilities()).toEqual(protocol[index]!.capabilities);

        const listing = await client.listTools();
        for (const tool of listing.tools) {
          const label = `${connector.connector_id}/${tool.name}`;
          const invalid = await client.callTool(
            { name: tool.name, arguments: { __unexpected__: true } },
            undefined,
            { timeout: 5_000 },
          );
          expect(invalid.isError, label).toBe(true);
          expect(responseText(invalid.content), label).toContain("Input validation error");
          validatedTools += 1;
        }
        results.push({
          connector_id: connector.connector_id,
          server: client.getServerVersion(),
          capabilities: client.getServerCapabilities(),
          tools: listing.tools,
        });
      } catch (error) {
        throw new Error(
          `${connector.connector_id}: ${error instanceof Error ? error.message : String(error)}`,
        );
      } finally {
        await client.close();
        if (pid !== null) {
          const closedPid = pid;
          await expect.poll(() => processGone(closedPid), { timeout: 5_000 }).toBe(true);
        }
        expect(stderr, connector.connector_id).toBe("");
      }
    }
    expect(validatedTools).toBe(85);
    expect(results).toEqual(protocol);
  }, 240_000);

  it("keeps builtin revisions and tool caches stable across repeated ensureBuiltins", async () => {
    const store = new InMemorySqliteStateStore();
    await store.start();
    try {
      const repository = new McpRepository(store);
      const service = new McpConnectorService(
        repository,
        new WorkspaceRepository(store),
        undefined,
        new McpRuntimeProjection(repository),
      );
      await service.ensureBuiltins();
      const before = await Promise.all(
        (await repository.list()).map(async (connector) => ({
          connector_id: connector.connector_id,
          revision: connector.revision,
          settings_revision: connector.settings_revision,
          cache: await repository.toolCache(connector.connector_id, connector),
        })),
      );
      expect(before).toHaveLength(18);
      await service.ensureBuiltins();
      for (const item of before) {
        const connector = await repository.get(item.connector_id);
        expect(connector?.revision).toBe(item.revision);
        expect(connector?.settings_revision).toBe(item.settings_revision);
        const cache = await repository.toolCache(item.connector_id, connector!);
        expect(cache?.config_revision).toBe(item.cache?.config_revision);
        expect(cache?.fingerprint).toBe(item.cache?.fingerprint);
        expect(JSON.stringify(cache?.tools)).toBe(JSON.stringify(item.cache?.tools));
      }
    } finally {
      await store.close();
    }
  }, 60_000);

  it("upgrades pre-refactor connector rows without resetting revisions, grants, credentials, or settings", async () => {
    const store = new InMemorySqliteStateStore();
    await store.start();
    const workspace = await mkdtemp(join(tmpdir(), "pi-science-mcp-upgrade-"));
    try {
      const repository = new McpRepository(store);
      const workspaces = new WorkspaceRepository(store);
      const service = new McpConnectorService(
        repository,
        workspaces,
        undefined,
        new McpRuntimeProjection(repository),
      );
      type BuiltinDefinition = Parameters<McpRepository["upsertBuiltin"]>[1];
      const connectors = builtinMcpConnectors();
      for (const [index, connector] of connectors.entries()) {
        const baseline = definitions[index]!;
        const withCredential = baseline.connector_id === "mcp_builtin_literature_graph";
        const definition = {
          ...(baseline.definition as unknown as BuiltinDefinition),
          // Launcher paths are environment-resolved; every other field is frozen.
          command: connector.definition.command,
          args: connector.definition.args,
          credential_ref: withCredential ? "fixture-credential" : null,
          runtime_config: withCredential
            ? {
                ...baseline.definition.runtime_config,
                environment: {
                  FIXTURE_API_KEY: {
                    kind: "credential",
                    credential_ref: "fixture-credential",
                  },
                },
              }
            : baseline.definition.runtime_config,
        } as unknown as BuiltinDefinition;
        await repository.upsertBuiltin(
          baseline.connector_id,
          definition,
          baseline.enabled_by_default,
        );
      }
      const location = await workspaces.rememberWorkspace(workspace);
      const projectId = location.project_id;
      await repository.updateSettings("mcp_builtin_literature_graph", {
        enabled: true,
        include_tools: ["search_openalex_works"],
        exclude_tools: ["get_openalex_work"],
        approval_mode: "ask",
      });
      await repository.setGlobalToolGrant(
        "mcp_builtin_literature_graph",
        "search_openalex_works",
        "allow",
      );
      await repository.setProjectToolGrant(
        projectId,
        "mcp_builtin_literature_graph",
        "search_openalex_works",
        "allow",
      );
      const before = await repository.get("mcp_builtin_literature_graph");
      const beforeGrants = Object.fromEntries(
        await repository.globalToolGrants("mcp_builtin_literature_graph"),
      );
      const beforeProjectGrants = Object.fromEntries(
        await repository.projectToolGrants(projectId, "mcp_builtin_literature_graph"),
      );
      expect(before).not.toBeNull();
      expect(beforeGrants).toEqual({ search_openalex_works: "allow" });
      expect(beforeProjectGrants).toEqual({ search_openalex_works: "allow" });

      await service.ensureBuiltins();

      const after = await repository.get("mcp_builtin_literature_graph");
      expect(after?.revision).toBe(before!.revision);
      expect(after?.settings_revision).toBe(before!.settings_revision);
      expect(after?.credential_ref).toBe("fixture-credential");
      expect(after?.runtime_config.environment).toEqual({
        FIXTURE_API_KEY: { kind: "credential", credential_ref: "fixture-credential" },
      });
      expect(after?.enabled).toBe(before!.enabled);
      expect(after?.include_tools).toEqual(before!.include_tools);
      expect(after?.exclude_tools).toEqual(before!.exclude_tools);
      expect(after?.approval_mode).toBe(before!.approval_mode);
      expect(
        Object.fromEntries(await repository.globalToolGrants("mcp_builtin_literature_graph")),
      ).toEqual(beforeGrants);
      expect(
        Object.fromEntries(
          await repository.projectToolGrants(projectId, "mcp_builtin_literature_graph"),
        ),
      ).toEqual(beforeProjectGrants);
    } finally {
      await store.close();
      await rm(workspace, { recursive: true, force: true });
    }
  }, 60_000);
});
