import { useCallback, useEffect, useRef, useState } from "react";
import { Edit3, Loader2, PlugZap, RefreshCw, Trash2 } from "lucide-react";
import type { McpConnector, McpCredentialStatus, McpProbeResult, McpToolSummary } from "@pi-science/contracts";
import { useTranslation } from "react-i18next";
import { settingsApi } from "../../lib/settings";
import { formatDateTime } from "../../i18n/format";
import { SettingsSelectMenu } from "./SettingsSelectMenu";
import { mcpAvailability } from "./mcp-presentation";

type Backend = "managed" | "environment";
type Delivery = "environment" | "header" | "bearer";
type Decision = "inherit" | "allow" | "ask" | "deny";

const panel = "rounded-input border border-border bg-surface-2/30";
const summary = "cursor-pointer rounded-input px-3 py-2.5 text-ui-caption font-semibold text-text focus-visible:outline-2 focus-visible:outline-accent";
const field = "mt-1 h-10 w-full min-w-0 rounded-input border border-border bg-surface px-3 text-ui-label text-text";
const action = "inline-flex min-h-9 items-center gap-1 rounded-input text-ui-caption text-link hover:underline disabled:opacity-50";

export function McpConnectorDetails({
  connector, tools, toolsCachedAt, toolsLoading, toolsError, probe, workspaceCwd, actionsEnabled,
  onRefresh, onProbe, onEdit, onDelete, onCredentialMutation, onSetDecision,
}: {
  connector: McpConnector;
  tools: McpToolSummary[];
  toolsCachedAt: number | null;
  toolsLoading: boolean;
  toolsError?: string;
  probe?: McpProbeResult;
  workspaceCwd: string | null;
  actionsEnabled: boolean;
  onRefresh: () => void;
  onProbe: () => void;
  onEdit: () => void;
  onDelete: () => void;
  onCredentialMutation: (action: () => Promise<void>) => Promise<void>;
  onSetDecision: (tool: McpToolSummary, decision: Decision) => void;
}) {
  const { t } = useTranslation();
  const [credential, setCredential] = useState<McpCredentialStatus | null>(null);
  const [backend, setBackend] = useState<Backend>("managed");
  const [delivery, setDelivery] = useState<Delivery>("bearer");
  const [targetName, setTargetName] = useState("");
  const [environmentVariable, setEnvironmentVariable] = useState("");
  const [secret, setSecret] = useState("");
  const [credentialError, setCredentialError] = useState<string | null>(null);
  const [credentialRead, setCredentialRead] = useState(0);
  const optionalCredential = useRef<HTMLDetailsElement>(null);
  const { connector_id: id, transport, runtime_config: runtime } = connector;
  const builtin = connector.source === "builtin";
  const remote = transport === "streamable_http" || transport === "sse";
  const oauth = remote && runtime.auth === "oauth";
  const autoNeedsAuth = remote && runtime.auth === "auto" && connector.auth_state === "needs-auth";
  const lastTest = probe?.checked_at;
  const description = builtin && connector.name === "paper-search"
    ? t("settings.mcpPage.paperSearchDescription")
    : connector.description;
  const supported = credential && credential.capability !== "unsupported";

  const applyCredential = useCallback((status: McpCredentialStatus) => {
    const nextDelivery = status.delivery ?? status.suggested_delivery ?? (remote ? "bearer" : "environment");
    setCredential(status);
    setBackend(status.backend ?? "managed");
    setDelivery(nextDelivery);
    setTargetName(status.target_name ?? status.suggested_target_name ?? (nextDelivery === "environment" ? "API_KEY" : "Authorization"));
    setEnvironmentVariable(status.environment_variable ?? status.suggested_target_name ?? (remote ? "MCP_API_KEY" : "API_KEY"));
    setSecret("");
  }, [remote]);

  useEffect(() => {
    let current = true;
    settingsApi.mcpCredential(id).then((status) => {
      if (current) applyCredential(status);
    }).catch((error: unknown) => {
      if (current) setCredentialError(error instanceof Error ? error.message : String(error));
    });
    return () => { current = false; };
  }, [id, transport, connector.credential_ref, applyCredential, credentialRead]);

  const changeDelivery = (next: Delivery) => {
    setDelivery(next);
    if (next === "bearer") setTargetName("Authorization");
    else if (next === "environment" && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(targetName)) setTargetName(credential?.suggested_target_name ?? "API_KEY");
    else if (next === "header" && targetName === "Authorization") setTargetName("X-API-Key");
  };
  const saveCredential = () => onCredentialMutation(async () => {
    const status = await settingsApi.setMcpCredential(id, {
      backend, delivery, target_name: delivery === "bearer" ? "Authorization" : targetName,
      ...(backend === "managed" && secret ? { secret } : {}),
      ...(backend === "environment" ? { environment_variable: environmentVariable } : {}),
      revision: connector.revision,
    });
    applyCredential(status);
  });
  const removeCredential = () => onCredentialMutation(async () => {
    applyCredential(await settingsApi.deleteMcpCredential(id));
  });

  const credentialForm = supported && (
    <form className="space-y-2" onSubmit={(event) => {
      event.preventDefault();
      void saveCredential();
    }}>
      {oauth && <p className="text-xs text-muted">{t("settings.mcpPage.staticCredentialHint")}</p>}
      {backend === "managed" ? (
        <label className="block text-xs text-muted">
          {t(builtin ? "settings.mcpPage.apiKey" : "settings.mcpPage.credentialSecret")}
          <input
            className={field}
            type="password"
            autoComplete="off"
            disabled={!actionsEnabled}
            required={!credential.configured}
            value={secret}
            placeholder={t(credential.configured ? "settings.mcpPage.credentialKeepPlaceholder" : "settings.mcpPage.credentialEnterPlaceholder")}
            onChange={(event) => setSecret(event.target.value)}
          />
        </label>
      ) : (
        <p className="text-xs text-muted">
          {t("settings.mcpPage.environmentCredentialHint", { name: environmentVariable })}
        </p>
      )}
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="submit"
          disabled={!actionsEnabled || (delivery !== "bearer" && !targetName) || (backend === "environment" && !environmentVariable) || (backend === "managed" && !secret && !credential.configured)}
          className="min-h-10 rounded-input bg-accent-fill px-3 text-ui-caption text-accent-fg disabled:opacity-50"
        >
          {t("settings.mcpPage.saveCredential")}
        </button>
        {credential.credential_ref && (
          <button type="button" disabled={!actionsEnabled} onClick={() => void removeCredential()} className="min-h-9 text-xs text-error-text disabled:opacity-50">
            {t("settings.mcpPage.removeCredential")}
          </button>
        )}
      </div>
    </form>
  );

  const credentialOptions = supported && (
    <div className="mt-3 grid gap-3 border-t border-faint pt-3 sm:grid-cols-2">
      <div className="text-xs text-muted">
        <span className="mb-1 block">{t("settings.mcpPage.credentialBackend")}</span>
        <SettingsSelectMenu
          variant="field"
          disabled={!actionsEnabled}
          ariaLabel={t("settings.mcpPage.credentialBackend")}
          value={backend}
          options={[
            { value: "managed", label: t("settings.mcpPage.backendManaged") },
            { value: "environment", label: t("settings.mcpPage.backendEnvironment") },
          ]}
          onSelect={(next) => { setBackend(next as Backend); setSecret(""); }}
        />
      </div>
      <div className="text-xs text-muted">
        <span className="mb-1 block">{t("settings.mcpPage.credentialDelivery")}</span>
        <SettingsSelectMenu
          variant="field"
          disabled={!actionsEnabled}
          ariaLabel={t("settings.mcpPage.credentialDelivery")}
          value={delivery}
          options={(["environment", "header", "bearer"] as const).map((value) => ({
            value,
            label: t(`settings.mcpPage.delivery${value[0].toUpperCase()}${value.slice(1)}`),
          }))}
          onSelect={(next) => changeDelivery(next as Delivery)}
        />
      </div>
      <label className="text-xs text-muted">
        {t("settings.mcpPage.credentialTarget")}
        <input className={`${field} font-mono`} disabled={!actionsEnabled || delivery === "bearer"} value={delivery === "bearer" ? "Authorization" : targetName} onChange={(event) => setTargetName(event.target.value)} />
      </label>
      {backend === "environment" && (
        <label className="text-xs text-muted">
          {t("settings.mcpPage.credentialSourceEnv")}
          <input className={`${field} font-mono`} disabled={!actionsEnabled} value={environmentVariable} onChange={(event) => setEnvironmentVariable(event.target.value)} />
        </label>
      )}
      {credential.capability !== "required" || oauth ? (
        <button type="button" className={`${action} sm:col-span-2`} onClick={() => {
          const details = optionalCredential.current;
          if (details) {
            details.open = true;
            details.querySelector("summary")?.focus();
          }
        }}>
          {t("settings.mcpPage.openAuthentication")}
        </button>
      ) : <p className="text-xs text-muted sm:col-span-2">{t("settings.mcpPage.saveInAuthentication")}</p>}
    </div>
  );

  return (
    <div className="space-y-3 rounded-input border border-border bg-surface p-3 text-xs [overflow-wrap:anywhere] sm:p-4">
      {description && <p className="whitespace-pre-wrap text-ui-label text-text">{description}</p>}
      <div className="flex flex-wrap items-center justify-between gap-x-4">
        <p className="font-medium text-text">{t(mcpAvailability(connector))}</p>
        <div className="flex flex-wrap items-center gap-x-4">
          <button type="button" disabled={!actionsEnabled} onClick={onProbe} className={action}>
            <PlugZap size={14} aria-hidden="true" />{t("settings.mcpPage.test")}
          </button>
          {!builtin && (
            <>
              <button type="button" disabled={!actionsEnabled} onClick={onEdit} className={action}>
                <Edit3 size={14} aria-hidden="true" />{t("settings.mcpPage.edit")}
              </button>
              <button type="button" disabled={!actionsEnabled} onClick={onDelete} aria-label={t("settings.mcpPage.delete", { name: connector.display_name })} className={`${action} text-error-text`}>
                <Trash2 size={14} aria-hidden="true" />
              </button>
            </>
          )}
        </div>
      </div>

      {probe && <p role="status" className={probe.error ? "text-error-text" : "text-settings-secondary"}>
        {t(probe.error ? "settings.mcpPage.lastTestFailed" : "settings.mcpPage.lastTestPassed")}
      </p>}
      {oauth && <p className="text-settings-secondary">{t("settings.mcpPage.oauthHint")}</p>}
      {autoNeedsAuth && <p className="text-settings-secondary">{t("settings.mcpPage.autoAuthHint")}</p>}
      {credentialError && (
        <div className="flex flex-wrap items-center gap-x-3">
          <p role="alert" className="text-error-text">{credentialError}</p>
          <button type="button" className={action} onClick={() => {
            setCredentialError(null);
            setCredentialRead((count) => count + 1);
          }}>{t("skills.retry")}</button>
        </div>
      )}
      {!credential && !credentialError && <p role="status" className="flex items-center gap-2 text-muted"><Loader2 size={12} className="animate-spin" aria-hidden="true" />{t("settings.mcpPage.loading")}</p>}
      {credential?.capability === "unsupported" && credential.credential_ref && (
        <div className={`${panel} p-3`}>
          <p className="text-muted">{t("settings.mcpPage.credentialUnused")}</p>
          <button type="button" disabled={!actionsEnabled} onClick={() => void removeCredential()} className={`${action} text-error-text`}>{t("settings.mcpPage.removeUnusedCredential")}</button>
        </div>
      )}
      {supported && (
        credential.capability === "required" && !oauth ? (
          <section className={`${panel} space-y-2 p-3`}>
            <h4 className="font-semibold text-text">{t("settings.mcpPage.authentication")}</h4>
            <p className="text-settings-secondary">{t(credential.configured ? "settings.mcpPage.credentialConfigured" : "settings.mcpPage.credentialRequiredHint")}</p>
            {credentialForm}
          </section>
        ) : (
          <details className={panel} ref={optionalCredential}>
            <summary className={summary}>
              {t(oauth ? "settings.mcpPage.staticCredential" : builtin ? "settings.mcpPage.optionalApiKey" : "settings.mcpPage.optionalCredential")}
              {credential.configured && <span className="ml-2 font-normal text-muted">{t("settings.mcpPage.credentialConfigured")}</span>}
            </summary>
            <div className="space-y-2 px-3 pb-3">{credentialForm}</div>
          </details>
        )
      )}

      <section className="space-y-1">
        <h4 className="font-semibold text-text">{t("settings.mcpPage.externalData")}</h4>
        <p className="text-settings-secondary">{t(remote ? "settings.mcpPage.egressRemote" : builtin ? "settings.mcpPage.egressBuiltin" : "settings.mcpPage.egressUnknown")}</p>
        <div className="flex flex-wrap gap-x-3">
          <ServiceLink label={t("settings.mcpPage.terms")} href={runtime.terms_url} />
          <ServiceLink label={t("settings.mcpPage.privacy")} href={runtime.privacy_url} />
        </div>
      </section>

      <details className={panel}>
        <summary className={summary}>
          {t("settings.mcpPage.toolPermissions")}
          <span className="ml-2 font-normal text-muted">{t("settings.mcpPage.toolCount", { count: connector.tool_count })}</span>
        </summary>
        <div className="space-y-2 px-3 pb-3">
          {workspaceCwd && <p className="text-settings-secondary">{t("settings.mcpPage.projectOverrideHint")}</p>}
          <button type="button" disabled={!actionsEnabled || toolsLoading} onClick={onRefresh} className={action}>
            <RefreshCw size={14} aria-hidden="true" />{t("settings.mcpPage.refreshTools")}
          </button>
          {toolsLoading && <p role="status" className="text-muted">{t("settings.mcpPage.loading")}</p>}
          {toolsError && <p role="alert" className="text-error-text">{toolsError}</p>}
          <ul className="divide-y divide-faint">
            {tools.map((tool) => {
              const globallyDenied = Boolean(workspaceCwd && tool.decision_scope === "global" && tool.decision === "deny");
              const options = [
                ...(workspaceCwd ? [{ value: "inherit", label: t("settings.mcpPage.permissionInherit") }] : []),
                { value: "allow", label: t("settings.mcpPage.permissionAllow") },
                { value: "ask", label: t("settings.mcpPage.permissionAsk") },
                { value: "deny", label: t("settings.mcpPage.permissionDeny") },
              ];
              return (
                <li key={tool.name} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                  <div className="min-w-0 flex-[1_1_12rem]">
                    <p className="font-medium text-text">{tool.title || tool.name}</p>
                    {tool.description && <p className="text-settings-secondary">{tool.description}</p>}
                  </div>
                  {globallyDenied && <span className="text-muted">{t("settings.mcpPage.globallyDenied")}</span>}
                  <SettingsSelectMenu
                    variant="compact"
                    align="end"
                    disabled={!actionsEnabled}
                    ariaLabel={t("settings.mcpPage.permissionFor", { name: tool.name })}
                    value={workspaceCwd && tool.decision_scope !== "project" ? "inherit" : tool.decision}
                    options={options}
                    onSelect={(next) => onSetDecision(tool, next as Decision)}
                  />
                </li>
              );
            })}
          </ul>
          {!tools.length && !toolsLoading && !toolsError && <p className="text-muted">{t("settings.mcpPage.noToolMetadata")}</p>}
        </div>
      </details>

      <details className={panel}>
        <summary className={summary}>{t("settings.mcpPage.advanced")}</summary>
        <div className="px-3 pb-3">
          <dl className="grid gap-3 sm:grid-cols-2">
            <Info label={t("settings.mcpPage.fieldId")} value={connector.name} />
            <Info label={t("settings.mcpPage.connectorId")} value={id} />
            <Info label={t("settings.mcpPage.source")} value={`${t(`settings.mcpPage.source.${connector.source}`)} (${connector.source})`} />
            <Info label={t("settings.mcpPage.fieldTransport")} value={t(`settings.mcpPage.transport.${transport}`)} />
            <Info label={t("settings.mcpPage.fieldEndpointUrl")} value={connector.endpoint_url} />
            <Info label={t("settings.mcpPage.fieldCommand")} value={connector.command} />
            <Info label={t("settings.mcpPage.fieldArguments")} value={connector.args.length ? JSON.stringify(connector.args) : undefined} />
            <Info label={t("settings.mcpPage.fieldSocketPath")} value={connector.socket_path} />
            <Info label={t("settings.mcpPage.fieldLifecycle")} value={t(`settings.mcpPage.lifecycle.${runtime.lifecycle}`)} />
            <Info label={t("settings.mcpPage.connection")} value={t(`settings.mcpPage.runtimeState.${connector.runtime_state}`)} />
            <Info label={t("settings.mcpPage.configStatus")} value={t(`settings.mcpPage.configState.${connector.config_state}`)} />
            <Info label={t("settings.mcpPage.auth")} value={t(`settings.mcpPage.authState.${connector.auth_state}`)} />
            <Info label={t("settings.mcpPage.authMethod")} value={runtime.auth} />
            <Info label={t("settings.mcpPage.lastTest")} value={lastTest == null ? undefined : formatDateTime(lastTest)} />
            <Info label={t("settings.mcpPage.metadataUpdated")} value={toolsCachedAt == null ? undefined : formatDateTime(toolsCachedAt)} />
            <Info label={t("settings.mcpPage.diagnostics")} value={connector.error} />
            <Info label={t("settings.mcpPage.testDiagnostics")} value={probe?.error} />
          </dl>
          {credentialOptions}
        </div>
      </details>
    </div>
  );
}


function Info({ label, value }: { label: string; value?: string | null }) {
  if (!value) return null;
  return <div className="min-w-0"><dt className="text-muted">{label}</dt><dd className="mt-1 text-text">{value}</dd></div>;
}

function ServiceLink({ label, href }: { label: string; href?: string | null }) {
  if (!href || !/^https?:\/\//i.test(href)) return null;
  return <a href={href} target="_blank" rel="noreferrer" className="inline-flex min-h-8 items-center text-link hover:underline">{label}</a>;
}
