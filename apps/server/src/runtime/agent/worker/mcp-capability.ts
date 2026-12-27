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
    if (!hasLaneConfiguration) await this.session.setValue(initialMcpDiscovery, true, context);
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
        if (this.client && version === this.grantVersion) return;
        const previous = this.client;
        this.client = undefined;
        await previous?.close();
        signal.throwIfAborted();
        await this.discover(binding, signal);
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

  async close() {
    await this.client?.close();
  }

  private async discover({ harness, lane, resnapshot }: ToolBinding, signal: AbortSignal) {
    const discovered = await AgentMcpTools.open(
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
    );
    try {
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
      if ((await this.session.getValue(initialMcpDiscovery, context))?.value)
        selected.push(...discoveredNames);
      await lane.setActiveTools([...new Set(selected)], context);
      await this.session.setValue(initialMcpDiscovery, false, context);
      signal.throwIfAborted();
      this.client = discovered;
    } catch (error) {
      await discovered.close();
      throw error;
    }
  }
}
