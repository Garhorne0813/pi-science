import { randomUUID } from "node:crypto";
import { z } from "zod";
import { McpExecutionClock } from "./mcp-execution-clock.js";
import { fingerprintMcpConnection } from "../../../mcp/connection-identity.js";
import {
  authorizeMcpConnector,
  authorizeMcpTool,
  mcpApprovalKey,
} from "../../../mcp/runtime-policy.js";
import { redactMcpError } from "../../../mcp/diagnostics.js";
import {
  readSessionApproval,
  sessionApprovalPath,
  sessionMode,
} from "../../sandbox/session-approval.js";
import { withFileWriteLock, writeJsonAtomic } from "../../../storage/persistence.js";
import { readOperatorConfig } from "../../sandbox/operator-config.js";
import { acquireMcpCall } from "../../../mcp/call-scheduler.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { AgentHarnessTool, NodeExecutionEnv } from "@earendil-works/pi-agent-core/node";
import type { TSchema } from "typebox";
import {
  loadProjectedServers,
  loadProjectedSnapshot,
} from "../../shared/extensions/pi-science-mcp.js";
import { builtinNetworkEnvironment } from "../../../mcp/bindings.js";
import { createMcpFetch } from "../../../mcp/runtime-fetch.js";
import { UnixSocketClientTransport } from "../../../mcp/connector-probe.js";
import type { InteractionBridge } from "./interaction-bridge.js";
import { toolEnvironment } from "../agent-runtime-environment.js";
import { localMcpTransport } from "../../../mcp/sandbox-transport.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { ToolProgressV1 } from "@pi-science/contracts";

type ServerDefinition = {
  command?: string;
  transport?: "stdio" | "socket" | "streamable_http" | "sse";
  socket?: string;
  args?: string[];
  url?: string;
  cwd?: string;
  env?: Record<string, string>;
  headers?: Record<string, string>;
  includeTools?: string[];
  excludeTools?: string[];
  approveTools?: boolean | string[];
  __piScienceAllowedTools?: string[];
  __piScienceConnectorId?: string;
  __piScienceConnectorRevision?: number;
  __piScienceSettingsRevision?: number;
  __piScienceBuiltin?: boolean;
  __piScienceProjectId?: string;
  __piScienceAllowPrivate?: boolean;
  requestTimeoutMs?: number;
  auth?: "oauth" | "bearer" | false;
};

const DISCOVERY_BUDGET_MS = 10_000;
const conversationGrants = z.array(z.string()).max(1000);

async function conversationGrantPath(cwd: string, sessionId: string): Promise<string> {
  return (await sessionApprovalPath(cwd, sessionId)).replace(/\.json$/, "-mcp.json");
}

async function readConversationGrants(path: string): Promise<string[]> {
  try {
    return conversationGrants.parse(await readOperatorConfig(path, 256 * 1024));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
}

async function saveConversationGrant(path: string, key: string): Promise<void> {
  await withFileWriteLock(path, async () => {
    const grants = await readConversationGrants(path);
    if (!grants.includes(key))
      await writeJsonAtomic(path, conversationGrants.parse([...grants, key]), { mode: 0o600 });
  });
}

function visible(server: ServerDefinition, toolName: string): boolean {
  if (server.includeTools?.length && !server.includeTools.includes(toolName)) return false;
  return !server.excludeTools?.includes(toolName);
}

type ProjectedSnapshot = ReturnType<typeof loadProjectedSnapshot>;
type ProjectedServer = ProjectedSnapshot["mcpServers"][string];
type ConnectedServer = {
  close: () => Promise<void>;
  tools: AgentHarnessTool<{ env: NodeExecutionEnv }>[];
  approvalBoundProcess: boolean;
};
type CatalogEntry = {
  connectorId: unknown;
  revision: string;
  controller: AbortController;
  pending: Promise<void>;
  connection?: ConnectedServer;
  diagnostic?: string;
};
class McpTransportCloseError extends Error {}

/** Official MCP SDK clients owned by one session worker. */
export class AgentMcpTools {
  private readonly entries = new Map<string, CatalogEntry>();
  private candidates?: (snapshot: ProjectedSnapshot) => [string, ProjectedServer][];
  private loadSnapshot?: () => ProjectedSnapshot;
  private connectProjected?: (
    name: string,
    raw: ProjectedServer,
    snapshot: ProjectedSnapshot,
    startupSignal: AbortSignal,
    lifetime: AbortSignal,
  ) => Promise<ConnectedServer>;
  private retirementGeneration = 0;
  private readonly retirements = new Map<string, Promise<void>>();
  private readonly draining = new Map<CatalogEntry, { name: string; pending: Promise<void> }>();
  approvalBoundProcesses = 0;
  readonly tools: AgentHarnessTool<{ env: NodeExecutionEnv }>[] = [];
  readonly diagnostics: string[] = [];

  static async open(
    cwd: string,
    bridge: InteractionBridge,
    environment: Record<string, string>,
    budgetMs = DISCOVERY_BUDGET_MS,
    allowedTools?: readonly string[],
    preauthorizedOnly = false,
    authorize?: (tool: string, signal?: AbortSignal) => Promise<void>,
    sessionId?: string,
    clock = new McpExecutionClock(),
    signal?: AbortSignal,
    onOpening?: (catalog: AgentMcpTools) => void,
  ): Promise<AgentMcpTools> {
    const result = new AgentMcpTools();
    const capabilities = allowedTools === undefined ? undefined : new Set(allowedTools);
    const connectorNames =
      capabilities &&
      new Set(
        [...capabilities]
          .filter((tool) => tool.startsWith("mcp__"))
          .map((tool) => tool.split("__"))
          .filter((parts) => parts.length === 3)
          .map((parts) => parts[1]),
      );
    result.candidates = (snapshot) =>
      Object.entries(snapshot.mcpServers).filter(
        ([name]) => !connectorNames || connectorNames.has(name),
      );
    result.loadSnapshot = () => loadProjectedSnapshot(cwd);
    result.connectProjected = async (name, raw, snapshot, activeSignal, lifetime) => {
      const contextId = randomUUID();
      const deadline = clock.activeNow(contextId) + budgetMs;
      // Admit the exact raw snapshot before resolving credentials or constructing a transport.
      await clock.run(
        contextId,
        deadline,
        "MCP discovery budget exceeded",
        (requestSignal) =>
          authorizeMcpConnector(
            cwd,
            {
              connectorId: raw.__piScienceConnectorId as string,
              projectId: snapshot.project_id,
              connectorRevision: raw.__piScienceConnectorRevision as number,
              settingsRevision: raw.__piScienceSettingsRevision as number,
              connectionFingerprint: fingerprintMcpConnection(name, raw),
            },
            requestSignal,
          ),
        activeSignal,
      );
      const server = loadProjectedServers(
        cwd,
        undefined,
        (candidate) => candidate === name,
        snapshot,
      )[name] as ServerDefinition;
      return result.connect(
        name,
        server,
        cwd,
        bridge,
        environment,
        deadline,
        capabilities,
        preauthorizedOnly,
        raw,
        authorize,
        sessionId,
        clock,
        contextId,
        activeSignal,
        lifetime,
      );
    };
    onOpening?.(result);
    try {
      await result.refresh(signal);
      return result;
    } catch (error) {
      await result.close();
      throw error;
    }
  }

  async refresh(signal?: AbortSignal): Promise<boolean> {
    if (!this.loadSnapshot || !this.candidates || !this.connectProjected) return false;
    signal?.throwIfAborted();
    const generation = this.retirementGeneration;
    const snapshot = this.loadSnapshot();
    const wanted = this.candidates(snapshot).map(([name, raw]) => ({
      name,
      raw,
      // Approval decisions are fetched for every dispatch. The listing only
      // depends on connection identity and the tools visible to this session.
      revision: JSON.stringify([
        snapshot.project_id,
        fingerprintMcpConnection(name, raw),
        raw.includeTools,
        raw.excludeTools,
      ]),
    }));
    const changed =
      wanted.length !== this.entries.size ||
      wanted.some(({ name, revision }) => {
        const entry = this.entries.get(name);
        return entry?.revision !== revision || entry.diagnostic !== undefined;
      });
    if (!changed) return false;
    const revisions = new Map(wanted.map(({ name, revision }) => [name, revision]));
    await this.retireEntries(
      (name, entry) => revisions.get(name) !== entry.revision || entry.diagnostic !== undefined,
    );
    signal?.throwIfAborted();
    if (generation !== this.retirementGeneration) return this.refresh(signal);
    const connect = this.connectProjected;
    await Promise.all(
      wanted.map(async ({ name, raw, revision }) => {
        if (
          this.entries.has(name) ||
          (typeof raw.__piScienceConnectorId === "string" &&
            this.retirements.has(raw.__piScienceConnectorId))
        )
          return;
        const controller = new AbortController();
        const activeSignal = signal
          ? AbortSignal.any([signal, controller.signal])
          : controller.signal;
        const entry: CatalogEntry = {
          connectorId: raw.__piScienceConnectorId,
          revision,
          controller,
          pending: Promise.resolve(),
        };
        this.entries.set(name, entry);
        entry.pending = (async () => {
          try {
            entry.connection = await connect(name, raw, snapshot, activeSignal, controller.signal);
          } catch (error) {
            if (error instanceof McpTransportCloseError) throw error;
            if (activeSignal.aborted) return;
            const code = (error as { code?: unknown }).code;
            const status =
              typeof code === "number" && code >= 400 && code <= 599 ? ` (HTTP ${code})` : "";
            entry.diagnostic = (
              redactMcpError(
                `${name}: ${error instanceof Error ? error.message : String(error)}${status}`,
              ) ?? "MCP discovery failed"
            ).slice(0, 2048);
          }
        })();
        await entry.pending;
        if (signal?.aborted && this.entries.get(name) === entry)
          await this.retireEntries((_name, candidate) => candidate === entry);
      }),
    );
    signal?.throwIfAborted();
    this.publishCatalog();
    return true;
  }

  private publishCatalog() {
    this.tools.length = 0;
    this.diagnostics.length = 0;
    this.approvalBoundProcesses = 0;
    for (const { connection, diagnostic } of this.entries.values()) {
      if (diagnostic) this.diagnostics.push(diagnostic);
      if (connection) {
        this.tools.push(...connection.tools);
        if (connection.approvalBoundProcess) this.approvalBoundProcesses++;
      }
    }
    for (const { connection } of this.draining.keys()) {
      if (connection?.approvalBoundProcess) this.approvalBoundProcesses++;
    }
  }

  private async retireEntries(matches: (name: string, entry: CatalogEntry) => boolean) {
    const retiring = [...this.entries].filter(([name, entry]) => matches(name, entry));
    for (const [name, entry] of retiring) {
      this.entries.delete(name);
      entry.controller.abort(new Error("MCP connector retired"));
      const pending = (async () => {
        await entry.pending;
        await entry.connection?.close();
        this.draining.delete(entry);
      })();
      this.draining.set(entry, { name, pending });
    }
    try {
      const results = await Promise.allSettled(
        [...this.draining]
          .filter(([entry, { name }]) => matches(name, entry))
          .map(([, { pending }]) => pending),
      );
      const failure = results.find((result) => result.status === "rejected");
      if (failure?.status === "rejected") throw failure.reason;
    } finally {
      this.publishCatalog();
    }
  }

  async retire(connectorId: string): Promise<void> {
    const existing = this.retirements.get(connectorId);
    if (existing) return existing;
    this.retirementGeneration++;
    const retiring = this.retireEntries((_name, entry) => entry.connectorId === connectorId);
    this.retirements.set(connectorId, retiring);
    // A failed close keeps this connector blocked until the control plane stops the worker.
    await retiring;
    this.retirements.delete(connectorId);
  }

  private async connect(
    name: string,
    server: ServerDefinition,
    cwd: string,
    bridge: InteractionBridge,
    environment: Record<string, string>,
    deadline: number,
    capabilities?: ReadonlySet<string>,
    preauthorizedOnly = false,
    initial?: Record<string, unknown>,
    authorize?: (tool: string, signal?: AbortSignal) => Promise<void>,
    sessionId?: string,
    clock = new McpExecutionClock(),
    contextId = randomUUID(),
    signal?: AbortSignal,
    lifetime?: AbortSignal,
  ): Promise<ConnectedServer> {
    signal?.throwIfAborted();
    if (
      server.auth === "oauth" &&
      !Object.keys(server.headers ?? {}).some((key) => key.toLowerCase() === "authorization")
    ) {
      throw new Error("OAuth MCP connector requires an authorized credential binding");
    }
    if (!server.__piScienceConnectorId) throw new Error("managed MCP connector id is missing");
    let transport: Transport;
    let approvalBoundProcess = false;
    if (server.transport === "socket" && server.socket) {
      transport = new UnixSocketClientTransport(server.socket);
    } else if ((server.transport === "stdio" || !server.transport) && server.command) {
      approvalBoundProcess = !server.__piScienceBuiltin;
      transport = await localMcpTransport(
        cwd,
        server.command,
        server.args ?? [],
        server.cwd ?? cwd,
        {
          ...toolEnvironment(environment),
          ...server.env,
          ...(server.__piScienceBuiltin ? builtinNetworkEnvironment() : {}),
        },
        server.__piScienceBuiltin ? name : undefined,
        sessionId,
        contextId,
      );
    } else if (
      (server.transport === "sse" || server.transport === "streamable_http" || !server.transport) &&
      server.url
    ) {
      const connectorId = server.__piScienceConnectorId;
      const checkedFetch = createMcpFetch({
        connectorId,
        projectId: server.__piScienceProjectId,
        endpoint: server.url,
        allowPrivate: server.__piScienceAllowPrivate === true,
      });
      const requestInit = { headers: server.headers ?? {} };
      transport =
        server.transport === "sse" || (!server.transport && server.url.endsWith("/sse"))
          ? new SSEClientTransport(new URL(server.url), { fetch: checkedFetch, requestInit })
          : new StreamableHTTPClientTransport(new URL(server.url), {
              fetch: checkedFetch,
              requestInit,
            });
    } else throw new Error("unsupported MCP transport");
    // Use the same identity as control-plane admission: mutable policy and
    // discovery counts must not invalidate an otherwise unchanged transport.
    const connectionIdentity = (value: Record<string, unknown> | undefined) =>
      value ? fingerprintMcpConnection(name, value) : "";
    const connectionFingerprint = connectionIdentity(initial);
    const currentPolicy = (toolName: string): ServerDefinition => {
      const snapshot = loadProjectedSnapshot(cwd);
      const current = snapshot.mcpServers[name] as ServerDefinition | undefined;
      if (
        !current ||
        snapshot.project_id !== server.__piScienceProjectId ||
        connectionIdentity(current) !== connectionFingerprint ||
        !visible(current, toolName)
      ) {
        throw new Error(
          `MCP tool disabled or connector changed: ${name}: ${toolName}; refresh the worker`,
        );
      }
      return current;
    };
    const client = new Client({ name: "pi-science-agent-core", version: "0.1.0" });
    try {
      if (connectionIdentity(loadProjectedSnapshot(cwd).mcpServers[name]) !== connectionFingerprint)
        throw new Error("MCP connector changed during discovery");
      const discovery = <T>(operation: (activeSignal: AbortSignal) => Promise<T>) =>
        clock.run(
          contextId,
          Math.min(deadline, clock.activeNow(contextId) + (server.requestTimeoutMs ?? 15_000)),
          "MCP discovery budget exceeded",
          operation,
          signal,
        );
      await discovery((activeSignal) =>
        client.connect(transport, { timeout: 2_147_483_647, signal: activeSignal }),
      );
      const listing = await discovery((activeSignal) =>
        client.listTools(undefined, { timeout: 2_147_483_647, signal: activeSignal }),
      );
      const count = listing.tools.length;
      if (count > 500) throw new Error("MCP server advertised too many tools");
      const tools: ConnectedServer["tools"] = [];
      for (const tool of listing.tools) {
        if (capabilities && !capabilities.has(`mcp__${name}__${tool.name}`)) continue;
        if (!visible(server, tool.name)) continue;
        tools.push({
          name: `mcp__${name}__${tool.name}`,
          label: `${name}: ${tool.name}`,
          description: tool.description ?? `${name} MCP tool ${tool.name}`,
          parameters: tool.inputSchema as TSchema,
          async execute(_toolCallId, params, _onUpdate, _toolContext, _invocation, context) {
            const callSignal =
              lifetime && context.abortSignal
                ? AbortSignal.any([lifetime, context.abortSignal])
                : (lifetime ?? context.abortSignal);
            callSignal?.throwIfAborted();
            currentPolicy(tool.name);
            const checkAuthority = () =>
              authorizeMcpTool(
                cwd,
                {
                  connectorId: server.__piScienceConnectorId!,
                  projectId: server.__piScienceProjectId!,
                  toolName: tool.name,
                  connectorRevision: server.__piScienceConnectorRevision!,
                  settingsRevision: server.__piScienceSettingsRevision!,
                  connectionFingerprint,
                },
                callSignal,
              );
            const decision = await checkAuthority();
            const conversationPath =
              sessionId && !preauthorizedOnly
                ? await conversationGrantPath(cwd, sessionId)
                : undefined;
            const conversationKey = JSON.stringify([
              server.__piScienceProjectId,
              server.__piScienceConnectorId,
              tool.name,
              server.__piScienceConnectorRevision,
              server.__piScienceSettingsRevision,
              connectionFingerprint,
            ]);
            const approvalRevision =
              sessionId && !preauthorizedOnly
                ? (await readSessionApproval(cwd, sessionId)).revision
                : undefined;
            const mode =
              sessionId && !preauthorizedOnly ? await sessionMode(cwd, sessionId) : "ask";
            // Third-party annotations are untrusted claims, never permission.
            // The builtin flag is admitted against the database connection
            // fingerprint before discovery and again by checkAuthority above.
            const safe =
              server.__piScienceBuiltin === true &&
              tool.annotations?.readOnlyHint === true &&
              tool.annotations?.destructiveHint !== true;
            let approvedByUser =
              mode === "full" ||
              (mode === "auto" && safe) ||
              (!!conversationPath &&
                (await readConversationGrants(conversationPath)).includes(conversationKey));
            let approvalMs = 0;
            if (decision === "ask" && !approvedByUser) {
              if (preauthorizedOnly)
                throw new Error(
                  `Delegated MCP tool requires explicit preauthorization in MCP settings: ${name}: ${tool.name}`,
                );
              const approvalStarted = Date.now();
              _onUpdate({ content: [], details: { approval: "waiting" } });
              let outcome: "allowed" | "approved" | "conversation" | "declined";
              try {
                outcome = await bridge.withPermission(
                  mcpApprovalKey({
                    projectId: server.__piScienceProjectId!,
                    connectorId: server.__piScienceConnectorId!,
                    toolName: tool.name,
                    connectorRevision: server.__piScienceConnectorRevision!,
                    settingsRevision: server.__piScienceSettingsRevision!,
                  }),
                  async () => {
                    currentPolicy(tool.name);
                    if (
                      approvalRevision !== undefined &&
                      sessionId &&
                      (await readSessionApproval(cwd, sessionId)).revision !== approvalRevision
                    )
                      throw new Error(
                        "MCP approval revision changed while queued; request fresh authorization",
                      );
                    // Another worker may have saved Always allow while this call waited.
                    if ((await checkAuthority()) === "allow") return "allowed";
                    const argumentsPreview = JSON.stringify(params).slice(0, 4_000);
                    const answer = await bridge.request(
                      `Allow ${name}: ${tool.name}?`,
                      "",
                      callSignal,
                      {
                        method: "confirm",
                        kind: "permission",
                        toolCallId: _toolCallId,
                        message: `Arguments: ${argumentsPreview}`,
                        mcpGrant: {
                          connectorId: server.__piScienceConnectorId!,
                          toolName: tool.name,
                          connectorRevision: server.__piScienceConnectorRevision,
                          settingsRevision: server.__piScienceSettingsRevision,
                        },
                        presentation: {
                          titleKey: "interaction.mcpPermission.title",
                          titleParams: { connector: name, tool: tool.name },
                          messageKey: "interaction.mcpPermission.arguments",
                          messageParams: { preview: argumentsPreview },
                        },
                      },
                    );
                    if (answer === "conversation" && conversationPath) {
                      currentPolicy(tool.name);
                      if ((await checkAuthority()) !== "ask") return "allowed";
                      await saveConversationGrant(conversationPath, conversationKey);
                      return "conversation";
                    }
                    return answer === "true" ? "approved" : "declined";
                  },
                  callSignal,
                );
              } finally {
                approvalMs = Date.now() - approvalStarted;
                _onUpdate({ content: [], details: { approval: "resolved" } });
              }
              approvedByUser = outcome === "approved" || outcome === "conversation";
              if (outcome === "declined")
                return {
                  content: [{ type: "text", text: "MCP tool call was declined by the user" }],
                  details: { declined: true, scheduling: { approval_ms: approvalMs } },
                  isError: true,
                };
            }
            // Approval may race with connector disable/revocation. Recheck before dispatch.
            currentPolicy(tool.name);
            if (callSignal?.aborted) throw callSignal.reason;
            const slot = await acquireMcpCall(
              cwd,
              JSON.stringify([server.__piScienceProjectId, server.__piScienceConnectorId]),
              callSignal,
            );
            const started = Date.now();
            try {
              // Queued calls must observe revocations made while they waited.
              await authorize?.(`mcp__${name}__${tool.name}`, callSignal);
              callSignal?.throwIfAborted();
              currentPolicy(tool.name);
              if (
                approvalRevision !== undefined &&
                sessionId &&
                (await readSessionApproval(cwd, sessionId)).revision !== approvalRevision
              )
                throw new Error(
                  "MCP approval revision changed while queued; request fresh authorization",
                );
              if ((await checkAuthority()) === "ask" && !approvedByUser)
                throw new Error("MCP authorization revoked before dispatch");
              let lastProgress: Omit<ToolProgressV1, "determinate"> | undefined;
              const response = await clock.run(
                contextId,
                clock.activeNow(contextId) + (server.requestTimeoutMs ?? 60_000),
                "MCP request timed out",
                (activeSignal) =>
                  client.callTool(
                    { name: tool.name, arguments: params as Record<string, unknown> },
                    undefined,
                    {
                      signal: activeSignal,
                      timeout: 2_147_483_647,
                      onprogress: ({ progress, total }) => {
                        if (
                          typeof progress !== "number" ||
                          !Number.isFinite(progress) ||
                          progress < 0
                        )
                          return;
                        // An external server re-estimates its total freely, and nothing in the
                        // protocol promises otherwise, so its total is never treated as fixed.
                        const value: Omit<ToolProgressV1, "determinate"> = {
                          version: 1,
                          scopeId: `mcp:${name}/${tool.name}`,
                          scopeLabel: `${name}: ${tool.name}`,
                          current: progress,
                          ...(total === undefined ? {} : { total }),
                          totalKind: total === undefined ? "unknown" : "reestimated",
                          source: "mcp",
                        };
                        lastProgress = value;
                        _onUpdate({ content: [], details: { progress: value } });
                      },
                    },
                  ),
                callSignal,
              );
              const parts = Array.isArray(response.content)
                ? (response.content as Array<Record<string, unknown>>)
                : [];
              const content: Array<
                { type: "text"; text: string } | { type: "image"; data: string; mimeType: string }
              > = [];
              for (const part of parts) {
                if (part.type === "text" && typeof part.text === "string")
                  content.push({ type: "text", text: part.text });
                if (
                  part.type === "image" &&
                  typeof part.data === "string" &&
                  typeof part.mimeType === "string"
                ) {
                  content.push({ type: "image", data: part.data, mimeType: part.mimeType });
                }
              }
              return {
                content,
                details: {
                  result: response.structuredContent,
                  // The final notification is the value the row settles on;
                  // history restores it from these details.
                  ...(lastProgress ? { progress: lastProgress } : {}),
                  scheduling: {
                    approval_ms: approvalMs,
                    queued_ms: slot.queuedMs,
                    execution_ms: Date.now() - started,
                  },
                },
                isError: response.isError === true,
              };
            } finally {
              await slot.release();
            }
          },
        });
      }
      return {
        close: () => client.close(),
        tools,
        approvalBoundProcess,
      };
    } catch (error) {
      await client.close().catch(() => undefined);
      try {
        await transport.close();
      } catch (cause) {
        throw new McpTransportCloseError("Unable to close a failed MCP transport", { cause });
      }
      throw error;
    }
  }

  async close(): Promise<void> {
    await Promise.all([...this.retirements.values(), this.retireEntries(() => true)]);
  }
}
