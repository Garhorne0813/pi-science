import type { z } from "zod";
import { ApplicationError, type ApplicationErrorKind } from "../modules/application-error.js";
import { mcpConnectorFingerprint } from "./tool-cache-identity.js";
export { mcpConnectorFingerprint } from "./tool-cache-identity.js";
import { projectedConnectionFingerprint } from "./runtime-projection.js";
import {
  mcpApprovalKey,
  type McpRuntimeConnectorRequest,
  type McpRuntimePolicyRequest,
} from "./runtime-policy.js";
import { runtimeApprovalQueue } from "../runtime/agent/approval-queue.js";
import { redactMcpError } from "./diagnostics.js";
export { redactMcpError } from "./diagnostics.js";
import { bindingError } from "./bindings.js";
import { randomUUID } from "node:crypto";
import { mkdtemp, realpath, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, normalize } from "node:path";
import {
  mcpCredentialUpdateSchema,
  mcpConnectorCreateSchema,
  mcpConnectorUpdateSchema,
  mcpConnectorSettingsUpdateSchema,
  type McpConnector,
  type McpCredentialStatus,
  type McpCredentialUpdate,
  type McpConnectorCreate,
  type McpConnectorUpdate,
  type McpProbeResult,
  type McpRuntimeConfig,
  type McpConnectorSettingsUpdate,
  type McpToolSummary,
} from "@pi-science/contracts";
import { CredentialStore } from "../credentials/credential-store.js";
import { validateConnectorOutboundUrl } from "../security/outbound-security.js";
import { probeMcpHealth } from "../security/mcp-health.js";
import { validateWorkspaceCwd } from "../security/workspace-security.js";
import type {
  McpRepository,
  McpToolDecision,
  StoredMcpConnector,
  StoredMcpSettings,
} from "../storage/sqlite/repositories/mcp-repository.js";
import type { WorkspaceRepository } from "../storage/sqlite/repositories/workspace-repository.js";
import type { McpRuntimeProjection } from "./runtime-projection.js";
import { connectAndListMcpTools } from "./connector-probe.js";
import { builtinMcpConnectors } from "./builtin-connectors.js";

function parseConnectorInput<S extends z.ZodType>(schema: S, raw: unknown): z.output<S> {
  const parsed = schema.safeParse(raw);
  if (!parsed.success)
    throw new McpServiceError("invalid_request", "Invalid MCP request", "invalid_input", {
      issues: parsed.error.issues,
    });
  return parsed.data;
}

export class McpServiceError extends ApplicationError {
  constructor(
    code: string,
    message: string,
    kind: ApplicationErrorKind = "invalid_input",
    details?: unknown,
  ) {
    super(kind, code, message, details);
  }
}

interface McpRuntimeControl {
  retire(connectorId: string, cwd?: string): Promise<void>;
  reloadEnvironment(): Promise<void>;
}

export class McpConnectorService {
  private readonly probeInflight = new Map<string, Promise<McpProbeResult>>();
  constructor(
    readonly repository: McpRepository,
    private readonly workspaces: WorkspaceRepository,
    private readonly runtime?: McpRuntimeControl,
    private readonly projection?: McpRuntimeProjection,
    private readonly credentials: CredentialStore = new CredentialStore(),
  ) {}

  async ensureBuiltins(): Promise<void> {
    // Drop the retired connector from existing databases before rebuilding workspace projections.
    await this.repository.delete("mcp_builtin_web_access");
    for (const builtin of builtinMcpConnectors()) {
      const connector = await this.repository.upsertBuiltin(
        builtin.connector_id,
        builtin.definition,
        builtin.enabled_by_default,
      );
      const cache = await this.repository.toolCache(connector.connector_id, connector);
      const fingerprint = mcpConnectorFingerprint(connector);
      const cachedTools = cache ? JSON.stringify(cache.tools) : null;
      const builtinTools = JSON.stringify(builtin.tools);
      if (
        !cache ||
        cache.config_revision !== connector.revision ||
        cache.fingerprint !== fingerprint ||
        cachedTools !== builtinTools ||
        cache.expires_at !== Number.MAX_SAFE_INTEGER
      ) {
        const now = Date.now();
        await this.repository.replaceToolCache({
          connector_id: connector.connector_id,
          config_revision: connector.revision,
          fingerprint,
          tools: builtin.tools,
          fetched_at: now,
          expires_at: Number.MAX_SAFE_INTEGER,
        });
      }
    }
    await this.materializeKnownWorkspaces();
  }

  async list(): Promise<{ connectors: McpConnector[] }> {
    const connectors = await this.repository.list();
    return { connectors: await Promise.all(connectors.map((item) => this.publicConnector(item))) };
  }

  async get(connectorId: string): Promise<McpConnector> {
    return this.publicConnector(await this.requireConnector(connectorId));
  }

  async credential(connectorId: string): Promise<McpCredentialStatus> {
    return this.credentialStatus(await this.requireConnector(connectorId));
  }

  async setCredential(connectorId: string, raw: unknown): Promise<McpCredentialStatus> {
    const input = parseConnectorInput(mcpCredentialUpdateSchema, raw) as McpCredentialUpdate;
    const connector = await this.requireConnector(connectorId);
    if (suggestedCredential(connector).capability === "unsupported")
      throw new McpServiceError(
        "credential_unsupported",
        "This connector does not support an API credential",
        "invalid_input",
      );
    if (input.revision !== connector.revision)
      throw new McpServiceError(
        "revision_conflict",
        "Connector was changed by another request",
        "conflict",
      );
    const existing = connector.credential_ref
      ? await this.credentials.getForRuntime(connector.credential_ref)
      : null;
    if (
      existing &&
      (existing.metadata.owner_kind !== "mcp" || existing.metadata.owner_id !== connectorId)
    )
      throw new McpServiceError(
        "credential_in_use",
        "Credential belongs to another resource",
        "conflict",
      );
    const secret = input.secret || (input.backend === "managed" ? existing?.secret : undefined);
    if (input.backend === "managed" && !secret)
      throw new McpServiceError("credential_required", "API key or token is required");
    // Published snapshots resolve credential references dynamically. Never rotate
    // a secret in place: old snapshots must keep seeing the old identity until
    // the database has switched references and revoked the old project Allows.
    const credentialId = `mcp_${connectorId}_${randomUUID()}`;
    await this.credentials.put({
      id: credentialId,
      kind: "api_key",
      backend: input.backend,
      label: `${connector.display_name} MCP credential`,
      ...(secret ? { secret } : {}),
      ...(input.environment_variable ? { environment_variable: input.environment_variable } : {}),
      owner_kind: "mcp",
      owner_id: connectorId,
    });
    const runtime = clearCredentialBindings(connector.runtime_config, connector.credential_ref);
    const binding = {
      kind: "credential" as const,
      credential_ref: credentialId,
      ...(input.delivery === "bearer" ? { prefix: "Bearer " } : {}),
    };
    if (input.delivery === "environment") runtime.environment[input.target_name] = binding;
    else
      runtime.headers[input.delivery === "bearer" ? "Authorization" : input.target_name] = binding;
    runtime.auth = input.delivery === "bearer" ? "bearer" : "auto";
    let updated: StoredMcpConnector | null;
    try {
      updated = await this.repository.updateCredential(
        connectorId,
        connector.revision,
        runtime,
        credentialId,
      );
    } catch (error) {
      // A lost database acknowledgement can hide a commit. Only discard staging
      // when we can establish that the connector does not reference it.
      const current = await this.repository.get(connectorId).catch(() => undefined);
      if (current !== undefined && current?.credential_ref !== credentialId)
        await this.credentials.remove(credentialId);
      else await this.runtime?.retire(connectorId);
      throw error;
    }
    if (!updated) {
      await this.credentials.remove(credentialId);
      throw new McpServiceError(
        "revision_conflict",
        "Connector was changed by another request",
        "conflict",
      );
    }
    await this.publishRuntimeChange({ retire: connectorId });
    if (
      updated.enabled &&
      input.backend === "environment" &&
      existing?.metadata.environment_variable !== input.environment_variable
    )
      await this.runtime?.reloadEnvironment();
    await this.removeOwnedCredential(connectorId, connector.credential_ref);
    return this.credentialStatus(updated);
  }

  async removeCredential(connectorId: string): Promise<McpCredentialStatus> {
    const connector = await this.requireConnector(connectorId);
    const credentialRef = connector.credential_ref;
    const runtime = clearCredentialBindings(connector.runtime_config, credentialRef);
    runtime.auth = "auto";
    const updated = await this.repository.updateCredential(
      connectorId,
      connector.revision,
      runtime,
      null,
    );
    if (!updated)
      throw new McpServiceError(
        "revision_conflict",
        "Connector was changed by another request",
        "conflict",
      );
    try {
      await this.publishRuntimeChange({ retire: connectorId });
    } finally {
      await this.removeOwnedCredential(connectorId, credentialRef);
    }
    return this.credentialStatus(updated);
  }

  async create(raw: unknown, source: "custom" | "imported" = "custom"): Promise<McpConnector> {
    const input = parseConnectorInput(mcpConnectorCreateSchema, raw);
    await this.validate(input);
    if (await this.repository.getByName(input.name))
      throw new McpServiceError(
        "name_conflict",
        `Connector '${input.name}' already exists`,
        "conflict",
      );
    let connector: StoredMcpConnector;
    try {
      connector = await this.repository.create(input, source);
    } catch (error) {
      throw sqliteConflict(error);
    }
    if (input.enabled) {
      await this.publishRuntimeChange();
      if ((await this.environmentBindings(connector)).size) await this.runtime?.reloadEnvironment();
    }
    return this.publicConnector(connector);
  }

  async update(connectorId: string, raw: unknown): Promise<McpConnector> {
    const patch = parseConnectorInput(mcpConnectorUpdateSchema, raw) as McpConnectorUpdate;
    const current = await this.requireConnector(connectorId);
    if (current.source === "builtin")
      throw new McpServiceError("read_only", "Builtin connectors cannot be edited", "forbidden");
    const merged = parseConnectorInput(mcpConnectorCreateSchema, {
      name: patch.name ?? current.name,
      display_name: patch.display_name ?? current.display_name,
      description: patch.description ?? current.description,
      transport: patch.transport ?? current.transport,
      endpoint_url: patch.endpoint_url === undefined ? current.endpoint_url : patch.endpoint_url,
      command: patch.command === undefined ? current.command : patch.command,
      args: patch.args ?? current.args,
      socket_path: patch.socket_path === undefined ? current.socket_path : patch.socket_path,
      runtime_config: patch.runtime_config ?? current.runtime_config,
      credential_ref:
        patch.credential_ref === undefined ? current.credential_ref : patch.credential_ref,
      enabled: current.enabled,
    });
    await this.validate(merged, connectorId);
    const duplicate = await this.repository.getByName(merged.name);
    if (duplicate && duplicate.connector_id !== connectorId)
      throw new McpServiceError(
        "name_conflict",
        `Connector '${merged.name}' already exists`,
        "conflict",
      );
    const { enabled: _enabled, ...updateInput } = merged;
    const updated = await this.repository.update(connectorId, patch.revision, updateInput);
    if (!updated)
      throw new McpServiceError(
        "revision_conflict",
        "Connector was changed by another request",
        "conflict",
      );
    if (current.enabled || updated.enabled) {
      // Updating a connector also revokes its persisted approvals.
      await this.publishRuntimeChange({ retire: connectorId });
      const previousNames = await this.environmentBindings(current);
      if (
        updated.enabled &&
        [...(await this.environmentBindings(updated))].some((name) => !previousNames.has(name))
      )
        await this.runtime?.reloadEnvironment();
    }
    return this.publicConnector(updated);
  }

  async remove(connectorId: string): Promise<void> {
    const connector = await this.requireConnector(connectorId);
    if (connector.source === "builtin")
      throw new McpServiceError("read_only", "Builtin connectors cannot be removed", "forbidden");
    await this.repository.delete(connectorId);
    try {
      await this.publishRuntimeChange({ retire: connectorId });
    } finally {
      await this.removeOwnedCredential(connectorId, connector.credential_ref);
    }
  }

  async setSettings(connectorId: string, raw: unknown): Promise<McpConnector> {
    const input = parseConnectorInput(
      mcpConnectorSettingsUpdateSchema,
      raw,
    ) as McpConnectorSettingsUpdate;
    const connector = await this.requireConnector(connectorId);
    if (input.enabled) await this.validate(connector, connectorId);
    const settings = await this.repository.updateSettings(connectorId, {
      ...input,
      revision: input.revision ?? connector.settings_revision,
    });
    if (!settings)
      throw new McpServiceError(
        "revision_conflict",
        "Connector settings were changed by another request",
        "conflict",
      );
    if (connector.enabled || settings.enabled) {
      await this.publishRuntimeChange({
        retire: settingsTightened(connector, settings) ? connectorId : undefined,
      });
      if (
        !connector.enabled &&
        settings.enabled &&
        (await this.environmentBindings(connector)).size
      )
        await this.runtime?.reloadEnvironment();
    }
    return this.publicConnector({
      ...connector,
      enabled: settings.enabled,
      include_tools: settings.include_tools,
      exclude_tools: settings.exclude_tools,
      approval_mode: settings.approval_mode,
      settings_revision: settings.revision,
      updated_at: settings.updated_at,
    });
  }

  async tools(
    connectorId: string,
    cwd?: string | null,
  ): Promise<{ tools: McpToolSummary[]; cached_at: number | null; scope: "global" | "project" }> {
    const connector = await this.requireConnector(connectorId);
    const project = cwd ? await this.project(cwd) : null;
    const cache = await this.repository.toolCache(connectorId, connector);
    const globalGrants = await this.repository.globalToolGrants(connectorId);
    const projectGrants = project
      ? await this.repository.projectToolGrants(project.project_id, connectorId)
      : new Map<string, McpToolDecision>();
    return {
      tools: (cache?.tools ?? []).map((tool) => ({
        ...tool,
        ...effectiveToolDecision(connector, tool.name, globalGrants, projectGrants),
      })),
      cached_at: cache?.fetched_at ?? null,
      scope: project ? "project" : "global",
    };
  }

  async authorizeRuntimeConnector(
    cwd: string,
    expected: McpRuntimeConnectorRequest,
  ): Promise<{ decision: "allow" }> {
    const project = await this.project(cwd);
    const connector = await this.repository.get(expected.connectorId);
    if (
      project.project_id !== expected.projectId ||
      !connector ||
      connector.revision !== expected.connectorRevision ||
      connector.settings_revision !== expected.settingsRevision ||
      projectedConnectionFingerprint(connector, project.project_id) !==
        expected.connectionFingerprint
    ) {
      throw new McpServiceError(
        "stale_policy",
        "MCP policy changed; refresh the worker",
        "conflict",
      );
    }
    if (!connector.enabled || bindingError(connector.runtime_config, connector.credential_ref)) {
      throw new McpServiceError(
        "connector_denied",
        "MCP connector is disabled or has invalid bindings",
        "forbidden",
      );
    }
    return { decision: "allow" };
  }

  async authorizeRuntimeTool(
    cwd: string,
    expected: McpRuntimePolicyRequest,
  ): Promise<{ decision: "allow" | "ask" }> {
    const project = await this.project(cwd);
    const policy = await this.repository.runtimePolicy(
      project.project_id,
      expected.connectorId,
      expected.toolName,
    );
    if (
      project.project_id !== expected.projectId ||
      !policy ||
      policy.connector.revision !== expected.connectorRevision ||
      policy.connector.settings_revision !== expected.settingsRevision ||
      projectedConnectionFingerprint(policy.connector, project.project_id) !==
        expected.connectionFingerprint
    ) {
      throw new McpServiceError(
        "stale_policy",
        "MCP policy changed; refresh the worker",
        "conflict",
      );
    }
    const { connector, global, project: grant } = policy;
    const includes = [...connector.runtime_config.include_tools, ...connector.include_tools];
    const excludes = [...connector.runtime_config.exclude_tools, ...connector.exclude_tools];
    if (
      !connector.enabled ||
      global === "deny" ||
      grant === "deny" ||
      excludes.includes(expected.toolName) ||
      (includes.length && !includes.includes(expected.toolName)) ||
      bindingError(connector.runtime_config, connector.credential_ref)
    ) {
      throw new McpServiceError("tool_denied", "MCP tool is disabled or denied", "forbidden");
    }
    return {
      decision: grant ?? global ?? (connector.approval_mode === "allow_all" ? "allow" : "ask"),
    };
  }

  async setToolGrant(
    connectorId: string,
    toolName: string,
    decision: McpToolDecision,
    cwd?: string | null,
  ): Promise<void> {
    await this.requireConnector(connectorId);
    if (cwd) {
      const project = await this.project(cwd);
      await this.repository.setProjectToolGrant(
        project.project_id,
        connectorId,
        toolName,
        decision,
      );
      await this.publishRuntimeChange({
        project,
        retire: decision === "allow" ? undefined : connectorId,
      });
      return;
    }
    await this.repository.setGlobalToolGrant(connectorId, toolName, decision);
    // A global grant can also change the default approval mode for this connector.
    await this.publishRuntimeChange({ retire: connectorId });
  }

  /** Called only with metadata from the server's live pending interaction.
   * Confirm first; a failed/expired worker response must never leave a grant.
   * Once confirmed, every persistence/projection failure has an explicit result. */
  async prepareInteractionGrant(
    cwd: string,
    raw: unknown,
    scope: "project" | "global" = "project",
  ): Promise<() => Promise<{ persistentGrant: boolean | null; warning?: string }>> {
    const grant = raw as
      | {
          connectorId?: unknown;
          toolName?: unknown;
          connectorRevision?: unknown;
          settingsRevision?: unknown;
        }
      | undefined;
    if (
      !grant ||
      typeof grant.connectorId !== "string" ||
      typeof grant.toolName !== "string" ||
      !Number.isInteger(grant.connectorRevision) ||
      !Number.isInteger(grant.settingsRevision)
    ) {
      throw new McpServiceError(
        "stale_approval",
        "This MCP approval is stale; request fresh authorization",
        "conflict",
      );
    }
    const { connectorId, toolName } = grant;
    const connector = await this.requireConnector(connectorId);
    const project = await this.project(cwd);
    const global = await this.repository.globalToolGrants(connectorId);
    const previous =
      (await this.repository.projectToolGrants(project.project_id, connectorId)).get(toolName) ??
      null;
    const included = [...connector.include_tools, ...connector.runtime_config.include_tools];
    if (
      !connector.enabled ||
      connector.revision !== grant.connectorRevision ||
      connector.settings_revision !== grant.settingsRevision ||
      global.get(toolName) === "deny" ||
      previous === "deny" ||
      (scope === "global" && previous === "ask") ||
      (included.length && !included.includes(toolName)) ||
      connector.exclude_tools.includes(toolName) ||
      connector.runtime_config.exclude_tools.includes(toolName)
    ) {
      throw new McpServiceError(
        "stale_approval",
        "MCP connector or policy changed; request fresh authorization",
        "conflict",
      );
    }
    return async () => {
      const release = runtimeApprovalQueue.hold(
        mcpApprovalKey({
          projectId: project.project_id,
          connectorId,
          toolName,
          connectorRevision: connector.revision,
          settingsRevision: connector.settings_revision,
        }),
      );
      let persisted = false;
      try {
        persisted =
          scope === "global"
            ? await this.repository.allowPendingToolGlobal(
                project.project_id,
                connectorId,
                toolName,
                connector.revision,
                connector.settings_revision,
                global.get(toolName) ?? null,
                previous,
              )
            : await this.repository.allowPendingTool(
                project.project_id,
                connectorId,
                toolName,
                connector.revision,
                connector.settings_revision,
                previous,
              );
        if (!persisted)
          return {
            persistentGrant: false,
            warning:
              "This call was allowed once. MCP policy changed, so Always allow was not saved.",
          };
        if (scope === "project")
          await this.projection?.materialize(project.canonical_path, project.project_id);
        // Live workers reread the snapshot before each call; reloading here can
        // interrupt the very invocation that was just approved.
        return { persistentGrant: true };
      } catch {
        return {
          persistentGrant: persisted ? true : null,
          warning: persisted
            ? "Always allow was saved, but runtime policy refresh failed. Refresh the session before the next call; revoke access in MCP settings if needed."
            : "This call was allowed once. The Always allow save could not be verified; check MCP settings before retrying or assuming access was not saved.",
        };
      } finally {
        release();
      }
    };
  }

  async clearToolGrant(connectorId: string, toolName: string, cwd?: string | null): Promise<void> {
    await this.requireConnector(connectorId);
    if (cwd) {
      const project = await this.project(cwd);
      await this.repository.clearProjectToolGrant(project.project_id, connectorId, toolName);
      await this.publishRuntimeChange({ project, retire: connectorId });
      return;
    }
    await this.repository.clearGlobalToolGrant(connectorId, toolName);
    await this.publishRuntimeChange({ retire: connectorId });
  }

  async probe(connectorId: string): Promise<McpProbeResult> {
    const existing = this.probeInflight.get(connectorId);
    if (existing) return existing;
    const pending = this.probeOnce(connectorId);
    this.probeInflight.set(connectorId, pending);
    try {
      return await pending;
    } finally {
      if (this.probeInflight.get(connectorId) === pending) this.probeInflight.delete(connectorId);
    }
  }

  private async probeOnce(connectorId: string): Promise<McpProbeResult> {
    const connector = await this.requireConnector(connectorId);
    const definition =
      connector.transport === "stdio"
        ? { command: connector.command, required_env: requiredEnvironment(connector) }
        : connector.transport === "socket"
          ? { command: connector.socket_path ? "node" : undefined }
          : { url: connector.endpoint_url, required_env: requiredEnvironment(connector) };
    const result = await probeMcpHealth(definition, process.env, {
      allowPrivate: connector.runtime_config.allow_private,
    });
    const checkedAt = Date.now();
    if (result.health === "error") {
      const safeError = redactMcpError(result.error);
      return {
        connector_id: connectorId,
        runtime_state: "error",
        auth_state: this.authState(connector),
        error_code: classifyProbeError(safeError),
        error: safeError,
        tools: [],
        checked_at: checkedAt,
      };
    }
    let probeWorkspace: string | undefined;
    try {
      // Builtin discovery must not grant writes to the service installation
      // (the launcher's cwd). Use a private disposable workspace instead.
      if (connector.source === "builtin")
        probeWorkspace = await mkdtemp(join(await realpath(tmpdir()), "pi-science-mcp-probe-"));
      const tools = await connectAndListMcpTools(connector, probeWorkspace ?? process.cwd());
      const saved = await this.repository.replaceToolCache({
        connector_id: connectorId,
        config_revision: connector.revision,
        fingerprint: mcpConnectorFingerprint(connector),
        tools,
        fetched_at: checkedAt,
        expires_at: checkedAt + 5 * 60_000,
      });
      if (!saved)
        return {
          connector_id: connectorId,
          runtime_state: "error",
          auth_state: this.authState(connector),
          error_code: "stale_probe",
          error: "Connector changed during discovery; probe again",
          tools: [],
          checked_at: checkedAt,
        };
      return {
        connector_id: connectorId,
        runtime_state: "ready",
        auth_state: this.authState(connector),
        error_code: null,
        error: null,
        tools,
        checked_at: checkedAt,
      };
    } catch (error) {
      const message =
        redactMcpError(error instanceof Error ? error.message : String(error)) ??
        "MCP probe failed";
      const auth = /401|403|unauthori[sz]ed|oauth|authentication/i.test(message)
        ? "needs-auth"
        : this.authState(connector);
      return {
        connector_id: connectorId,
        runtime_state: "error",
        auth_state: auth,
        error_code: classifyProbeError(message),
        error: message,
        tools: [],
        checked_at: checkedAt,
      };
    } finally {
      if (probeWorkspace) await rm(probeWorkspace, { recursive: true, force: true });
    }
  }

  private async validate(input: McpConnectorCreate, connectorId?: string): Promise<void> {
    const invalid = bindingError(input.runtime_config, input.credential_ref);
    if (invalid) throw new McpServiceError("unsupported_binding", invalid);
    if (input.credential_ref) {
      if (!connectorId)
        throw new McpServiceError(
          "unsupported_binding",
          "Configure credentials from the connector authentication settings after creating the connector",
        );
      const credential = await this.credentials.metadata(input.credential_ref);
      if (!credential || credential.owner_kind !== "mcp" || credential.owner_id !== connectorId)
        throw new McpServiceError(
          "invalid_credential",
          "Connector credential is missing or belongs to another resource",
        );
    }
    if (input.transport === "streamable_http" || input.transport === "sse") {
      try {
        await validateConnectorOutboundUrl(input.endpoint_url!, {
          allowPrivate: input.runtime_config.allow_private,
        });
      } catch (error) {
        throw new McpServiceError(
          "network_blocked",
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    if (input.transport === "stdio") {
      if (input.command!.startsWith("-"))
        throw new McpServiceError("invalid_config", "command may not start with '-'");
      const configuredCwd = input.runtime_config.cwd;
      if (configuredCwd) {
        if (isAbsolute(configuredCwd))
          throw new McpServiceError(
            "workspace_escape",
            "Local MCP cwd must be relative to the workspace",
          );
        const normalized = normalize(configuredCwd);
        if (
          normalized === ".." ||
          normalized.startsWith(`..${process.platform === "win32" ? "\\" : "/"}`)
        )
          throw new McpServiceError(
            "workspace_escape",
            "Local MCP cwd must remain inside the workspace",
          );
      }
    }
  }

  private async publicConnector(connector: StoredMcpConnector): Promise<McpConnector> {
    const cache = await this.repository.toolCache(connector.connector_id, connector);
    const settings: StoredMcpSettings = {
      connector_id: connector.connector_id,
      enabled: connector.enabled,
      include_tools: connector.include_tools,
      exclude_tools: connector.exclude_tools,
      approval_mode: connector.approval_mode,
      revision: connector.settings_revision,
      created_at: connector.created_at,
      updated_at: connector.updated_at,
    };
    const {
      enabled: _enabled,
      include_tools: _includeTools,
      exclude_tools: _excludeTools,
      approval_mode: _approvalMode,
      settings_revision: _settingsRevision,
      ...definition
    } = connector;
    return {
      ...definition,
      runtime_config: {
        ...connector.runtime_config,
        environment: redactLiteralBindings(connector.runtime_config.environment),
        headers: redactLiteralBindings(connector.runtime_config.headers),
      },
      settings,
      config_state: bindingError(connector.runtime_config, connector.credential_ref)
        ? "invalid"
        : "valid",
      auth_state: this.authState(connector),
      runtime_state: bindingError(connector.runtime_config, connector.credential_ref)
        ? "error"
        : connector.enabled
          ? cache
            ? "ready"
            : "unknown"
          : "disabled",
      tool_count: cache?.tools.length ?? 0,
      error: bindingError(connector.runtime_config, connector.credential_ref),
    };
  }

  private authState(connector: StoredMcpConnector): "not-required" | "configured" | "needs-auth" {
    // Local transports do not authenticate the MCP connection. Any credential
    // binding on these connectors belongs to an upstream API used by the child.
    if (connector.transport === "stdio" || connector.transport === "socket") return "not-required";
    if (bindingError(connector.runtime_config, connector.credential_ref)) return "needs-auth";
    if (connector.credential_ref)
      return this.credentials.readSync(connector.credential_ref)?.secret
        ? "configured"
        : "needs-auth";
    const auth = connector.runtime_config.auth;
    if (auth === "none") return "not-required";
    const authorization = Object.entries(connector.runtime_config.headers).find(
      ([name]) => name.toLowerCase() === "authorization",
    )?.[1];
    if (authorization?.kind === "environment" && process.env[authorization.name])
      return "configured";
    return auth === "oauth" || auth === "bearer" ? "needs-auth" : "not-required";
  }

  private async credentialStatus(connector: StoredMcpConnector): Promise<McpCredentialStatus> {
    const suggestion = suggestedCredential(connector);
    const reference = connector.credential_ref;
    const value = reference ? await this.credentials.getForRuntime(reference) : null;
    const environment = Object.entries(connector.runtime_config.environment).find(
      ([, binding]) => binding.kind === "credential" && binding.credential_ref === reference,
    );
    const header = Object.entries(connector.runtime_config.headers).find(
      ([, binding]) => binding.kind === "credential" && binding.credential_ref === reference,
    );
    const delivery = environment
      ? "environment"
      : header?.[0].toLowerCase() === "authorization" &&
          header[1].kind === "credential" &&
          header[1].prefix === "Bearer "
        ? "bearer"
        : header
          ? "header"
          : null;
    return {
      capability: suggestion.capability,
      credential_ref: reference,
      configured: Boolean(value?.secret),
      backend:
        value?.metadata.backend === "managed" || value?.metadata.backend === "environment"
          ? value.metadata.backend
          : null,
      delivery,
      target_name: environment?.[0] ?? header?.[0] ?? null,
      environment_variable: value?.metadata.environment_variable ?? null,
      suggested_delivery: suggestion.delivery,
      suggested_target_name: suggestion.target,
    };
  }

  private async project(cwd: string) {
    try {
      return this.workspaces.rememberWorkspace(await validateWorkspaceCwd(cwd), { touch: false });
    } catch (error) {
      throw new McpServiceError(
        "workspace_forbidden",
        error instanceof Error ? error.message : String(error),
        "forbidden",
      );
    }
  }

  async materializeWorkspace(cwd: string): Promise<void> {
    const project = await this.project(cwd);
    await this.projection?.materialize(project.canonical_path, project.project_id);
  }

  private async materializeKnownWorkspaces(): Promise<void> {
    const locations = await this.workspaces.listKnown({ includeMissing: false });
    await Promise.all(
      locations.map(async (item) => {
        // A known workspace whose directory is gone must not take the control
        // plane down at startup: a user deleting a workspace folder, or a test
        // harness removing its temporary one, would otherwise make every later
        // start fail on the realpath inside validateWorkspaceCwd. Mark it missing
        // — listKnown then excludes it — and skip it, the same policy the
        // workspace catalog already applies while listing.
        try {
          if (!(await stat(item.canonical_path)).isDirectory()) {
            await this.workspaces.markMissing(item.canonical_path);
            return;
          }
        } catch {
          await this.workspaces.markMissing(item.canonical_path);
          return;
        }
        await this.projection?.materialize(item.canonical_path, item.project_id);
      }),
    );
  }

  private async requireConnector(connectorId: string): Promise<StoredMcpConnector> {
    const connector = await this.repository.get(connectorId);
    if (!connector) throw new McpServiceError("not_found", "MCP connector not found", "not_found");
    return connector;
  }

  private async removeOwnedCredential(connectorId: string, reference: string | null | undefined) {
    if (!reference) return;
    const metadata = await this.credentials.metadata(reference);
    if (metadata?.owner_kind === "mcp" && metadata.owner_id === connectorId)
      await this.credentials.remove(reference);
  }

  private async environmentBindings(connector: StoredMcpConnector): Promise<Set<string>> {
    const { environment, headers } = connector.runtime_config;
    const names = new Set(
      [...Object.values(environment), ...Object.values(headers)].flatMap((binding) =>
        binding.kind === "environment" ? [binding.name] : [],
      ),
    );
    if (connector.credential_ref) {
      const metadata = await this.credentials.metadata(connector.credential_ref);
      if (metadata?.backend === "environment" && metadata.environment_variable)
        names.add(metadata.environment_variable);
    }
    return names;
  }

  private async publishRuntimeChange({
    project,
    retire,
  }: {
    project?: { canonical_path: string; project_id: string };
    retire?: string;
  } = {}): Promise<void> {
    // The database mutation has committed. Start retirement immediately and
    // wait for it even if publication of the replacement projection fails.
    const [retired, projected] = await Promise.allSettled([
      retire ? this.runtime?.retire(retire, project?.canonical_path) : undefined,
      project
        ? this.projection?.materialize(project.canonical_path, project.project_id)
        : this.materializeKnownWorkspaces(),
    ]);
    if (retired.status === "rejected") throw retired.reason;
    if (projected.status === "rejected") throw projected.reason;
  }
}

function settingsTightened(previous: StoredMcpConnector, next: StoredMcpSettings): boolean {
  if (!previous.enabled) return false;
  if (
    !next.enabled ||
    (previous.approval_mode === "allow_all" && next.approval_mode !== "allow_all")
  )
    return true;
  const oldExclusions = [...previous.runtime_config.exclude_tools, ...previous.exclude_tools];
  if (next.exclude_tools.some((name) => !oldExclusions.includes(name))) return true;
  const oldInclusions = [...previous.runtime_config.include_tools, ...previous.include_tools];
  const newInclusions = [...previous.runtime_config.include_tools, ...next.include_tools];
  return (
    newInclusions.length > 0 &&
    (oldInclusions.length === 0 || oldInclusions.some((name) => !newInclusions.includes(name)))
  );
}

function clearCredentialBindings(
  config: McpRuntimeConfig,
  credentialRef?: string | null,
): McpRuntimeConfig {
  const keep = (binding: McpRuntimeConfig["environment"][string]) =>
    binding.kind !== "credential" || binding.credential_ref !== credentialRef;
  return {
    ...config,
    environment: Object.fromEntries(
      Object.entries(config.environment).filter(([, binding]) => keep(binding)),
    ),
    headers: Object.fromEntries(
      Object.entries(config.headers).filter(([, binding]) => keep(binding)),
    ),
  };
}

function suggestedCredential(connector: StoredMcpConnector): {
  capability: "unsupported" | "optional" | "required";
  delivery: "environment" | "header" | "bearer" | null;
  target: string | null;
} {
  const builtinTargets: Record<string, string> = {
    mcp_builtin_paper_search: "NCBI_API_KEY",
    mcp_builtin_literature_graph: "OPENALEX_API_KEY",
    mcp_builtin_omics_archives: "NCBI_API_KEY",
    mcp_builtin_nucleotide_archives: "NCBI_API_KEY",
    mcp_builtin_drug_regulatory: "OPENFDA_API_KEY",
  };
  if (connector.source === "builtin") {
    const target = builtinTargets[connector.connector_id];
    return target
      ? { capability: "optional", delivery: "environment", target }
      : { capability: "unsupported", delivery: null, target: null };
  }
  if (connector.transport === "stdio" || connector.transport === "socket")
    return { capability: "optional", delivery: "environment", target: "API_KEY" };
  const required =
    connector.runtime_config.auth === "bearer" || connector.runtime_config.auth === "oauth";
  return {
    capability: required ? "required" : "optional",
    delivery: "bearer",
    target: "Authorization",
  };
}

function requiredEnvironment(connector: StoredMcpConnector): string[] {
  return Object.values(connector.runtime_config.environment)
    .filter((item) => item.kind === "environment")
    .map((item) => item.name);
}

function redactLiteralBindings<T extends { kind: string; value?: string }>(
  bindings: Record<string, T>,
): Record<string, T> {
  return Object.fromEntries(
    Object.entries(bindings).map(([key, binding]) => [
      key,
      binding.kind === "literal" ? { ...binding, value: "" } : binding,
    ]),
  );
}

function classifyProbeError(error: string | null): string {
  if (!error) return "unknown";
  if (error.includes("command not found")) return "command_not_found";
  if (/private|reserved|only http/i.test(error)) return "network_blocked";
  if (error.includes("missing env")) return "invalid_config";
  return "unknown";
}

function sqliteConflict(error: unknown): McpServiceError {
  const message = error instanceof Error ? error.message : String(error);
  return /unique|constraint/i.test(message)
    ? new McpServiceError("name_conflict", "A connector with this name already exists", "conflict")
    : new McpServiceError("storage_error", message, "internal");
}

function effectiveToolDecision(
  connector: StoredMcpConnector,
  toolName: string,
  globalGrants: Map<string, McpToolDecision>,
  projectGrants: Map<string, McpToolDecision>,
): { decision: McpToolDecision; decision_scope: "project" | "global" | "default" } {
  const global = globalGrants.get(toolName);
  const project = projectGrants.get(toolName);
  // A global deny is a hard safety boundary. Project settings may make a
  // global default more restrictive or more permissive, but cannot lift it.
  if (global === "deny") return { decision: "deny", decision_scope: "global" };
  if (project) return { decision: project, decision_scope: "project" };
  if (global) return { decision: global, decision_scope: "global" };
  return {
    decision: connector.approval_mode === "allow_all" ? "allow" : "ask",
    decision_scope: "default",
  };
}
