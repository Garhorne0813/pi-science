import {
  BACKGROUND_CONTEXT,
  value,
  type AgentHarness,
  type AgentLane,
  type JsonlSessionMetadata,
  type LaneSnapshot,
  type Session,
} from "@earendil-works/pi-agent-core/node";
import { AgentMcpTools } from "./mcp-tools.js";
import type { McpExecutionClock } from "./mcp-execution-clock.js";
import type { InteractionBridge } from "./interaction-bridge.js";
import type { AgentRuntimeStartOptions } from "./protocol.js";
import type { WorkerTool } from "./tool-access.js";

const context = BACKGROUND_CONTEXT;
const catalogToolNames = value<string[]>("pi-science", "mcp-catalog-tool-names");
const initialMcpDiscovery = value<boolean>("pi-science", "initial-mcp-discovery");

export const isMcpTool = (name: string) => name.startsWith("mcp__");

interface ToolBinding {
  harness: AgentHarness;
  lane: AgentLane;
  resnapshot: () => Promise<LaneSnapshot>;
}

export class McpCapability {
  private startup?: Promise<void>;
  private controller?: AbortController;
  private client?: AgentMcpTools;
  private grantVersion?: string;
  private openingClient?: AgentMcpTools;
  private catalogEpoch = 0;
  private appliedCatalogEpoch = 0;

  constructor(
    private readonly options: AgentRuntimeStartOptions,
    private readonly session: Session<JsonlSessionMetadata>,
    private readonly interactions: InteractionBridge,
    private readonly clock: McpExecutionClock,
    private readonly authorize: ((tool: string, signal?: AbortSignal) => Promise<void>) | undefined,
    private readonly registerTools: (tools: WorkerTool[], budgeted: boolean) => WorkerTool[],
    private readonly workspaceGrantVersion?: () => Promise<string>,
  ) {}

  async seedDiscovery(hasLaneConfiguration: boolean) {
    // Hidden tasks can pre-create the session file. Only a new lane opts into
    // all initially discovered tools, including if it closes before its first prompt.
    if (!hasLaneConfiguration && this.options.delegatedAgent === undefined)
      await this.session.setValue(initialMcpDiscovery, true, context);
  }

  keepsSelection(name: string) {
    return isMcpTool(name) && (this.options.allowedTools?.includes(name) ?? true);
  }

  status() {
    return {
      mcpDiagnostics: this.client?.diagnostics ?? [],
      approvalBoundProcesses: this.client?.approvalBoundProcesses ?? 0,
    };
  }

  async prepare(binding: ToolBinding) {
    if (!this.startup) {
      this.controller = new AbortController();
      const { signal } = this.controller;
      this.startup = (async () => {
        const version = await this.workspaceGrantVersion?.();
        if (this.client && version !== this.grantVersion) {
          const previous = this.client;
          this.client = undefined;
          await previous.close();
        }
        signal.throwIfAborted();
        await this.updateCatalog(binding, signal);
        this.grantVersion = version;
      })().finally(() => {
        this.startup = undefined;
      });
    }
    await this.startup;
  }

  get preparationAborted() {
    return this.controller?.signal.aborted ?? false;
  }

  cancelPreparation(error: Error) {
    this.controller?.abort(error);
  }

  async drainPreparation() {
    await this.startup?.catch(() => undefined);
  }

  async retire(connectorId: string) {
    this.catalogEpoch++;
    await (this.client ?? this.openingClient)?.retire(connectorId);
  }

  async close() {
    await this.client?.close();
  }

  private async open(signal: AbortSignal) {
    try {
      const catalog = await AgentMcpTools.open(
        this.options.cwd,
        this.interactions,
        this.options.env ?? {},
        undefined,
        this.options.allowedTools,
        this.options.delegatedAgent !== undefined,
        this.authorize,
        this.session.metadata.id,
        this.clock,
        signal,
        (catalog) => {
          this.openingClient = catalog;
        },
      );
      this.client = catalog;
      return catalog;
    } finally {
      this.openingClient = undefined;
    }
  }

  private async updateCatalog({ harness, lane, resnapshot }: ToolBinding, signal: AbortSignal) {
    const previous = this.client;
    const epoch = this.catalogEpoch;
    const discovered = previous ?? (await this.open(signal));
    this.client = discovered;
    try {
      const changed = previous ? await previous.refresh(signal) : true;
      if (!changed && this.appliedCatalogEpoch === epoch) return;
      signal.throwIfAborted();
      const tools = this.registerTools(discovered.tools, true);
      const currentTools = await harness.getTools(context);
      await harness.setTools(
        [...currentTools.filter(({ name }) => !isMcpTool(name)), ...tools],
        context,
      );
      const current = await resnapshot();
      const discoveredNames = new Set(tools.map(({ name }) => name));
      const selected = current.configuration.activeToolNames.filter(
        (name) => !isMcpTool(name) || discoveredNames.has(name),
      );
      const delegated = this.options.delegatedAgent !== undefined;
      if (delegated) {
        // The task's admitted tools survive an empty discovery and a worker restart.
        selected.push(
          ...(this.options.allowedTools ?? []).filter((name) => discoveredNames.has(name)),
        );
      } else {
        const catalog = (await this.session.getValue(catalogToolNames, context))?.value;
        if ((await this.session.getValue(initialMcpDiscovery, context))?.value) {
          selected.push(...discoveredNames);
        } else if (catalog) {
          const known = new Set(catalog);
          selected.push(...[...discoveredNames].filter((name) => !known.has(name)));
        }
      }
      await lane.setActiveTools([...new Set(selected)], context);
      if (!delegated) {
        await this.session.setValue(catalogToolNames, [...discoveredNames], context);
        await this.session.setValue(initialMcpDiscovery, false, context);
      }
      signal.throwIfAborted();
      this.appliedCatalogEpoch = epoch;
    } catch (error) {
      // A cancelled refresh can leave surviving connectors installed. Force the
      // next operation to reconcile Harness with the catalog again.
      this.catalogEpoch++;
      if (!previous) {
        this.client = undefined;
        await discovered.close();
      }
      throw error;
    }
  }
}
