import { useContext, useEffect, useRef, useState } from "react";
import { useMutation, useMutationState, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronDown, Loader2, Plus, Search } from "lucide-react";
import type { McpConnector, McpConnectorCreate, McpConnectorUpdate, McpProbeResult, McpRuntimeConfig } from "@pi-science/contracts";
import { useTranslation } from "react-i18next";
import { mcpConnectorsKey, mcpConnectorsQuery, settingsApi } from "../../lib/settings";
import { McpRow } from "./McpRow";
import { McpConnectorDetails } from "./McpConnectorDetails";
import { FeedbackContext } from "../feedback/feedback-context";
import { registerNavigationGuard } from "../../lib/navigation-guard";
import { orderSettingsItems } from "./settings-list-order";
import { SettingsSelectMenu } from "./SettingsSelectMenu";

type Transport = McpConnectorCreate["transport"];
type Filter = "all" | "enabled" | "ready" | "needs-auth" | "local" | "remote" | "imported";
type Binding = McpRuntimeConfig["environment"][string];
type FormState = {
  name: string; display_name: string; description: string; transport: Transport; location: string; args: string;
  lifecycle: McpRuntimeConfig["lifecycle"]; request_timeout_ms: string; idle_timeout_minutes: string; cwd: string;
  include_tools: string; exclude_tools: string; expose_resources: boolean; auth: McpRuntimeConfig["auth"];
  oauth_client_id: string; oauth_scope: string; terms_url: string; privacy_url: string; environment: string; headers: string;
};

const blank: FormState = {
  name: "", display_name: "", description: "", transport: "streamable_http", location: "", args: "",
  lifecycle: "lazy", request_timeout_ms: "15000", idle_timeout_minutes: "", cwd: "", include_tools: "", exclude_tools: "",
  expose_resources: true, auth: "auto", oauth_client_id: "", oauth_scope: "", terms_url: "", privacy_url: "", environment: "", headers: "",
};

const mcpMutation = { mutationKey: [...mcpConnectorsKey, "write"], exact: true, status: "pending" } as const;
type ConnectionTest = { revision: number; settingsRevision: number; result: McpProbeResult };
type ConnectorMutation = { id: string; action: () => Promise<void> };

export function MCPTab({ workspaceCwd, active = true }: { workspaceCwd: string | null; active?: boolean }) {
  const { t } = useTranslation();
  const feedback = useContext(FeedbackContext);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [probes, setProbes] = useState<Record<string, ConnectionTest>>({});
  const [form, setForm] = useState<FormState>(blank);
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<McpConnector | null>(null);
  const [advanced, setAdvanced] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [fieldError, setFieldError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<Filter>("all");
  const searchInput = useRef<HTMLInputElement>(null);
  const queryClient = useQueryClient();
  const { mutateAsync, reset } = useMutation({
    mutationKey: mcpMutation.mutationKey,
    mutationFn: ({ action }: ConnectorMutation) => action(),
    gcTime: 0,
    networkMode: "always",
  });
  const [busy = null] = useMutationState({
    filters: mcpMutation,
    select: (mutation) => (mutation.state.variables as ConnectorMutation).id,
  });
  const actionsEnabled = active && busy === null;
  const refreshConnectors = () => queryClient.invalidateQueries({
    queryKey: mcpConnectorsKey,
    exact: true,
    refetchType: "all",
  });

  // The cache tracks the whole operation, including refreshes after the tab
  // or dialog unmounts. Check it synchronously before admitting another write.
  const runMutation = async (id: string, action: ConnectorMutation["action"]) => {
    if (!active || queryClient.isMutating(mcpMutation)) return;
    setError(null);
    try { await mutateAsync({ id, action }); }
    catch (cause) { setError(message(cause)); }
    finally { reset(); }
  };

  const connectorRead = useQuery(mcpConnectorsQuery(t("settings.mcpPage.loadError")));
  const connectors = connectorRead.data?.connectors ?? [];

  const recordProbe = (connector: McpConnector, result: McpProbeResult) => {
    setProbes((current) => ({
      ...current,
      [connector.connector_id]: { revision: connector.revision, settingsRevision: connector.settings.revision, result },
    }));
  };
  const toolsKey = (id: string | null) => [...mcpConnectorsKey, "tools", id, workspaceCwd];
  const refreshTools = (id: string) => queryClient.invalidateQueries({ queryKey: toolsKey(id) });
  const toolsRead = useQuery({
    queryKey: toolsKey(selectedId),
    queryFn: () => settingsApi.mcpTools(selectedId!, workspaceCwd),
    enabled: selectedId !== null,
    retry: false,
  });
  const formDirty = JSON.stringify(form) !== JSON.stringify(editing ? formFor(editing) : blank);
  const query = search.trim().toLowerCase();
  const filtered = connectors.filter((connector) => {
    const matchesSearch = !query || `${connector.display_name} ${connector.name} ${connector.description} ${connector.source === "builtin" && connector.name === "paper-search" ? t("settings.mcpPage.paperSearchDescription") : ""}`.toLowerCase().includes(query);
    const matchesFilter = filter === "all"
      || (filter === "enabled" && connector.settings.enabled)
      || (filter === "ready" && ["ready", "connected"].includes(connector.runtime_state))
      || (filter === "needs-auth" && connector.auth_state === "needs-auth")
      || (filter === "local" && ["stdio", "socket"].includes(connector.transport))
      || (filter === "remote" && ["streamable_http", "sse"].includes(connector.transport))
      || (filter === "imported" && connector.source === "imported");
    return matchesSearch && matchesFilter;
  });

  const groups = [
    { id: "builtin", label: t("settings.mcpPage.builtinServers"), connectors: filtered.filter((connector) => connector.source === "builtin") },
    { id: "user", label: t("settings.mcpPage.userServers"), connectors: filtered.filter((connector) => connector.source !== "builtin") },
  ];

  useEffect(() => {
    const guard = (event: BeforeUnloadEvent) => { if (!(adding || editing) || !formDirty) return; event.preventDefault(); };
    window.addEventListener("beforeunload", guard); return () => window.removeEventListener("beforeunload", guard);
  }, [adding, editing, formDirty]);

  // Section changes, sidebar navigation, and browser history all leave the
  // manager without a beforeunload event; register the same guard with the
  // shell-owned router blocker instead of adding a second blocker here.
  useEffect(() => registerNavigationGuard({
    id: "mcp-connector-editor",
    order: 0,
    shouldBlock: ({ current, next }) => Boolean((adding || editing) && formDirty)
      && (current.pathname !== next.pathname || current.search !== next.search),
    resolve: async () => {
      if (!feedback) return true;
      return feedback.confirm({
        title: t("settings.mcpPage.leaveTitle"),
        message: t("settings.mcpPage.leaveMessage"),
        confirmLabel: t("settings.mcpPage.leaveDiscard"),
        destructive: true,
      });
    },
  }), [adding, editing, feedback, formDirty, t]);

  const mutate = (id: string, action: ConnectorMutation["action"]) => runMutation(id, async () => {
    await action();
    await refreshConnectors();
  });
  const updateForm = (patch: Partial<FormState>) => { setForm((current) => ({ ...current, ...patch })); setError(null); setFieldError(null); };
  const closeForm = () => { setAdding(false); setEditing(null); setAdvanced(false); setForm(blank); setFieldError(null); };
  const toggle = (connector: McpConnector, enabled: boolean) => runMutation(connector.connector_id, async () => {
    if (!enabled && filter === "enabled") searchInput.current?.focus({ preventScroll: true });
    await queryClient.cancelQueries({ queryKey: mcpConnectorsKey, exact: true });
    const previous = queryClient.getQueryData(mcpConnectorsKey);
    queryClient.setQueryData<{ connectors: McpConnector[] }>(mcpConnectorsKey, (current) => current ? { ...current, connectors: current.connectors.map((item) => item.connector_id === connector.connector_id ? { ...item, settings: { ...item.settings, enabled } } : item) } : current);
    try {
      await settingsApi.updateMcpSettings(connector.connector_id, { enabled, include_tools: connector.settings.include_tools, exclude_tools: connector.settings.exclude_tools, approval_mode: connector.settings.approval_mode, revision: connector.settings.revision });
      await refreshConnectors();
    } catch (cause) {
      queryClient.setQueryData(mcpConnectorsKey, previous);
      throw cause;
    }
  });

  const saveConnector = async () => {
    let save: () => Promise<McpConnector>;
    try {
      if (editing) {
        const patch = buildConnectorPatch(form, editing, t);
        save = () => settingsApi.updateMcp(editing.connector_id, patch);
      } else {
        const body = buildConnector(form, null, t);
        save = () => settingsApi.createMcp(body);
      }
    }
    catch (cause) { setFieldError(message(cause)); return; }
    await runMutation(editing?.connector_id ?? "new", async () => {
      setFieldError(null);
      let saved: McpConnector;
      try {
        saved = await save();
      } catch (cause) {
        setError(specificMessage(cause));
        return;
      }

      // Persistence succeeded, so close the form even if the probe fails.
      closeForm();
      await refreshConnectors();
      try {
        const probe = await settingsApi.probeMcp(saved.connector_id);
        recordProbe(saved, probe);
        if (probe.error) throw new Error(probe.error);
      } catch (cause) {
        setError(t("settings.mcpPage.probeAfterSaveFailed", { error: message(cause) }));
      } finally {
        await Promise.all([refreshConnectors(), refreshTools(saved.connector_id)]);
      }
    });
  };

  useEffect(() => { setSelectedId(null); }, [workspaceCwd]);

  const testConnection = (connector: McpConnector) => runMutation(connector.connector_id, async () => {
    const result = await settingsApi.probeMcp(connector.connector_id);
    recordProbe(connector, result);
    await Promise.all([refreshConnectors(), refreshTools(connector.connector_id)]);
  });

  const beginEdit = (connector: McpConnector) => {
    if (connector.source === "builtin") return;
    setEditing(connector);
    setAdding(false);
    setForm(formFor(connector));
    setAdvanced(false);
    setError(null);
    setFieldError(null);
  };
  if (connectorRead.isLoading) return <div className="flex min-h-[240px] items-center justify-center text-sm text-muted"><Loader2 size={18} className="mr-2 animate-spin" />{t("settings.mcpPage.loading")}</div>;

  return <div className="space-y-card pt-card">
    <div><p className="text-ui-body text-settings-secondary">{t("settings.mcpPage.canonicalDescription")}</p><p className="mt-1 text-[13px] text-settings-secondary">{t("settings.mcpPage.stateHint")}</p></div>
    <div className="flex flex-wrap items-center gap-2">
      <label className="relative min-w-0 flex-[1_1_13rem]"><span className="sr-only">{t("settings.mcpPage.search")}</span><Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-muted" /><input ref={searchInput} type="search" value={search} onChange={(event) => setSearch(event.target.value)} placeholder={t("settings.mcpPage.searchPlaceholder")} className="h-10 w-full rounded-input bg-surface-raised pl-9 pr-3 text-ui-label text-text shadow-sm outline-none transition-shadow focus:ring-2 focus:ring-accent/25" /></label>
      <SettingsSelectMenu
        variant="compact"
        disabled={!actionsEnabled}
        ariaLabel={t("settings.mcpPage.filter")}
        value={filter}
        options={(["all", "enabled", "ready", "needs-auth", "local", "remote", "imported"] as Filter[]).map((value) => ({ value, label: t(`settings.mcpPage.filter.${value}`) }))}
        onSelect={(next) => setFilter(next as Filter)}
        className="bg-surface-raised shadow-sm hover:bg-surface-hover"
      />
      <button type="button" disabled={!actionsEnabled} onClick={() => { if (adding) closeForm(); else { setEditing(null); setAdding(true); setForm(blank); setError(null); } }} className="inline-flex min-h-10 items-center gap-1.5 rounded-input bg-accent-fill px-3.5 text-ui-caption font-medium text-accent-fg shadow-sm transition-opacity hover:opacity-90 disabled:opacity-50"><Plus size={14} />{t("settings.mcpPage.addConnector")}</button>
    </div>
    {(error || connectorRead.error) && (
      <p role="alert" className="rounded-input bg-error/10 px-3 py-2 text-ui-caption text-error-text [overflow-wrap:anywhere]">
        {error ?? connectorRead.error?.message}
      </p>
    )}
    {(adding || editing) && <ConnectorForm form={form} advanced={advanced} editing={Boolean(editing)} busy={!actionsEnabled} error={fieldError} onChange={updateForm} onAdvanced={() => setAdvanced((value) => !value)} onCancel={() => { if (!formDirty || window.confirm(t("settings.mcpPage.discardConfirm"))) closeForm(); }} onSave={() => void saveConnector()} />}
    {groups.filter((group) => group.connectors.length).map((group) => (
      <section key={group.id} aria-labelledby={`mcp-${group.id}-heading`} className="space-y-2">
        <h2 id={`mcp-${group.id}-heading`} className="px-1 text-ui-body font-semibold text-text">{group.label}</h2>
        <ul role="list" className="settings-studio-card divide-y divide-faint rounded-card">
          {orderSettingsItems(group.connectors, (connector) => ({
            name: connector.display_name, id: connector.connector_id, enabled: connector.settings.enabled,
          })).map((connector) => {
            const id = connector.connector_id;
            const selected = selectedId === id;
            const test = probes[id];
            // A probe describes a specific definition and enablement configuration.
            // Newer successful tool discovery also supersedes a test from this tab.
            const probe = test && test.revision === connector.revision
              && test.settingsRevision === connector.settings.revision
              && (toolsRead.data?.cached_at ?? 0) <= test.result.checked_at
              ? test.result : undefined;
            return (
              <McpRow
                key={id}
                connector={connector}
                selected={selected}
                busy={busy === id}
                actionsEnabled={actionsEnabled}
                onSelect={() => setSelectedId(selected ? null : id)}
                onToggle={(enabled) => void toggle(connector, enabled)}
              >
                {selected && (
                  <McpConnectorDetails
                    connector={connector}
                    tools={toolsRead.data?.tools ?? []}
                    toolsCachedAt={toolsRead.data?.cached_at ?? null}
                    toolsLoading={toolsRead.isFetching}
                    toolsError={toolsRead.error?.message}
                    probe={probe}
                    workspaceCwd={workspaceCwd}
                    actionsEnabled={actionsEnabled}
                    onRefresh={() => void toolsRead.refetch()}
                    onProbe={() => void testConnection(connector)}
                    onEdit={() => beginEdit(connector)}
                    onCredentialMutation={(action) => mutate(id, action)}
                    onDelete={() => {
                      if (window.confirm(t("settings.mcpPage.deleteConfirm", { name: connector.display_name }))) {
                        void mutate(id, async () => {
                          await settingsApi.deleteMcp(id);
                          setSelectedId(null);
                        });
                      }
                    }}
                    onSetDecision={(tool, decision) => void mutate(id, async () => {
                      if (workspaceCwd && decision === "inherit") {
                        await settingsApi.clearMcpToolDecision(id, tool.name, workspaceCwd);
                      } else if (decision !== "inherit") {
                        await settingsApi.setMcpToolDecision(id, tool.name, decision, workspaceCwd);
                      }
                      await refreshTools(id);
                    })}
                  />
                )}
              </McpRow>
            );
          })}
        </ul>
      </section>
    ))}
    {!filtered.length && (connectors.length > 0 || !connectorRead.isError) && (
      <p className="settings-studio-card rounded-card px-4 py-8 text-center text-sm text-muted">
        {t(connectors.length ? "settings.mcpPage.noMatches" : "settings.mcpPage.empty")}
      </p>
    )}
  </div>;
}

function ConnectorForm({ form, advanced, editing, busy, error, onChange, onAdvanced, onCancel, onSave }: { form: FormState; advanced: boolean; editing: boolean; busy: boolean; error: string | null; onChange: (patch: Partial<FormState>) => void; onAdvanced: () => void; onCancel: () => void; onSave: () => void }) {
  const { t } = useTranslation();
  const remote = form.transport === "streamable_http" || form.transport === "sse";
  return <div className="ui-card-flat grid gap-3 rounded-card p-4 md:grid-cols-2">
    <h3 className="text-sm font-semibold text-text md:col-span-2">{t(editing ? "settings.mcpPage.editConnector" : "settings.mcpPage.addConnector")}</h3>
    <Field disabled={busy} label={t("settings.mcpPage.fieldName")} value={form.display_name} onChange={(display_name) => onChange({ display_name })} /><Field disabled={busy} label={t("settings.mcpPage.fieldId")} value={form.name} onChange={(name) => onChange({ name: name.toLowerCase().replace(/[^a-z0-9-]/g, "-") })} />
    <div className="text-xs text-muted"><span className="mb-1 block">{t("settings.mcpPage.fieldTransport")}</span><SettingsSelectMenu variant="field" disabled={busy} ariaLabel={t("settings.mcpPage.fieldTransport")} value={form.transport} options={(["streamable_http", "sse", "stdio", "socket"] as Transport[]).map((value) => ({ value, label: t(`settings.mcpPage.transport.${value}`) }))} onSelect={(next) => onChange({ transport: next as Transport, location: "", args: "" })} /></div>
    <Field disabled={busy} label={form.transport === "stdio" ? t("settings.mcpPage.fieldCommand") : form.transport === "socket" ? t("settings.mcpPage.fieldSocketPath") : t("settings.mcpPage.fieldEndpointUrl")} value={form.location} mono onChange={(location) => onChange({ location })} />
    {form.transport === "stdio" && <div className="md:col-span-2"><Field disabled={busy} label={t("settings.mcpPage.fieldArguments")} value={form.args} mono onChange={(args) => onChange({ args })} /></div>}
    <label className="text-xs text-muted md:col-span-2">{t("settings.mcpPage.fieldDescription")}<textarea disabled={busy} value={form.description} onChange={(event) => onChange({ description: event.target.value })} className="mt-1 w-full min-h-10 rounded-input border border-border bg-surface px-3 py-2 text-ui-label text-text" /></label>
    <button type="button" disabled={busy} aria-expanded={advanced} onClick={onAdvanced} className="inline-flex items-center gap-1 text-left text-xs text-link disabled:opacity-50 md:col-span-2"><ChevronDown size={14} className={advanced ? "rotate-180" : ""} />{t("settings.mcpPage.advanced")}</button>
    {advanced && <>
      <div className="text-xs text-muted"><span className="mb-1 block">{t("settings.mcpPage.fieldLifecycle")}</span><SettingsSelectMenu variant="field" disabled={busy} ariaLabel={t("settings.mcpPage.fieldLifecycle")} value={form.lifecycle} options={["lazy", "eager", "keep-alive", "lazy-keep-alive"].map((value) => ({ value, label: t(`settings.mcpPage.lifecycle.${value}`) }))} onSelect={(next) => onChange({ lifecycle: next as FormState["lifecycle"] })} /></div>
      <Field disabled={busy} label={t("settings.mcpPage.fieldTimeout")} value={form.request_timeout_ms} inputMode="numeric" onChange={(request_timeout_ms) => onChange({ request_timeout_ms })} />
      <Field disabled={busy} label={t("settings.mcpPage.fieldIdleTimeout")} value={form.idle_timeout_minutes} inputMode="numeric" onChange={(idle_timeout_minutes) => onChange({ idle_timeout_minutes })} />
      {form.transport === "stdio" && <Field disabled={busy} label={t("settings.mcpPage.fieldCwd")} value={form.cwd} mono onChange={(cwd) => onChange({ cwd })} />}
      <Field disabled={busy} label={t("settings.mcpPage.fieldIncludeTools")} value={form.include_tools} onChange={(include_tools) => onChange({ include_tools })} />
      <Field disabled={busy} label={t("settings.mcpPage.fieldExcludeTools")} value={form.exclude_tools} onChange={(exclude_tools) => onChange({ exclude_tools })} />
      {remote && <div className="text-xs text-muted"><span className="mb-1 block">{t("settings.mcpPage.auth")}</span><SettingsSelectMenu variant="field" disabled={busy} ariaLabel={t("settings.mcpPage.auth")} value={form.auth} options={[{ value: "auto", label: "Auto" }, { value: "none", label: "None" }, { value: "oauth", label: "OAuth" }, { value: "bearer", label: "Bearer" }]} onSelect={(next) => onChange({ auth: next as FormState["auth"] })} /></div>}
      {remote && form.auth === "oauth" && <><Field disabled={busy} label={t("settings.mcpPage.fieldOauthClientId")} value={form.oauth_client_id} onChange={(oauth_client_id) => onChange({ oauth_client_id })} /><Field disabled={busy} label={t("settings.mcpPage.fieldOauthScope")} value={form.oauth_scope} onChange={(oauth_scope) => onChange({ oauth_scope })} /></>}
      <Field disabled={busy} label={t("settings.mcpPage.fieldEnvironment")} value={form.environment} mono onChange={(environment) => onChange({ environment })} />
      {remote && <Field disabled={busy} label={t("settings.mcpPage.fieldHeaders")} value={form.headers} mono onChange={(headers) => onChange({ headers })} />}
      {remote && <><Field disabled={busy} label={t("settings.mcpPage.terms")} value={form.terms_url} mono onChange={(terms_url) => onChange({ terms_url })} /><Field disabled={busy} label={t("settings.mcpPage.privacy")} value={form.privacy_url} mono onChange={(privacy_url) => onChange({ privacy_url })} /></>}
      <label className="flex cursor-pointer select-none items-center gap-2 text-xs text-muted md:col-span-2"><input type="checkbox" disabled={busy} checked={form.expose_resources} onChange={(event) => onChange({ expose_resources: event.target.checked })} />{t("settings.mcpPage.fieldExposeResources")}</label>
      <p className="text-[13px] text-settings-secondary md:col-span-2">{t("settings.mcpPage.bindingsHint")}</p>
    </>}
    {error && <p role="alert" className="rounded-input bg-error/10 px-3 py-2 text-xs text-error-text md:col-span-2">{error}</p>}
    <div className="flex justify-end gap-2 md:col-span-2"><button type="button" disabled={busy} onClick={onCancel} className="min-h-10 px-3 text-ui-caption text-muted disabled:opacity-50">{t("settings.mcpPage.cancel")}</button><button type="button" disabled={busy || !form.name || !form.display_name || !form.location || (remote && !isHttpUrl(form.location))} onClick={onSave} className="min-h-10 rounded-input bg-accent px-3 text-ui-caption text-white disabled:opacity-50">{t(editing ? "settings.mcpPage.saveChanges" : "settings.mcpPage.createAndEnable")}</button></div>
  </div>;
}

function Field({ label, value, onChange, mono = false, inputMode, disabled = false }: { label: string; value: string; onChange: (value: string) => void; mono?: boolean; inputMode?: "numeric"; disabled?: boolean }) { return <label className="text-xs text-muted">{label}<input disabled={disabled} value={value} inputMode={inputMode} onChange={(event) => onChange(event.target.value)} className={`mt-1 w-full h-10 rounded-input border border-border bg-surface px-3 text-ui-label text-text disabled:opacity-50 ${mono ? "font-mono text-ui-label" : ""}`} /></label>; }

function buildConnector(form: FormState, editing: McpConnector | null, t: (key: string, options?: Record<string, unknown>) => string): McpConnectorCreate {
  if (!/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(form.name)) throw new Error(t("settings.mcpPage.validationId"));
  const remote = form.transport === "streamable_http" || form.transport === "sse";
  if (remote) validateHttpUrl(form.location, t("settings.mcpPage.validationEndpoint"));
  if (form.terms_url) validateHttpUrl(form.terms_url, t("settings.mcpPage.validationTerms"));
  if (form.privacy_url) validateHttpUrl(form.privacy_url, t("settings.mcpPage.validationPrivacy"));
  const requestTimeout = optionalNumber(form.request_timeout_ms, t("settings.mcpPage.validationTimeout"), (value) => Number.isInteger(value) && value > 0);
  const idleTimeout = optionalNumber(form.idle_timeout_minutes, t("settings.mcpPage.validationIdleTimeout"), (value) => value >= 0);
  const preserve = (bindings: Record<string, Binding> | undefined) => Object.fromEntries(Object.entries(bindings ?? {}).filter(([, binding]) => binding.kind !== "environment"));
  return {
    name: form.name, display_name: form.display_name.trim(), description: form.description.trim(), transport: form.transport,
    endpoint_url: remote ? form.location.trim() : null, command: form.transport === "stdio" ? form.location.trim() : null,
    socket_path: form.transport === "socket" ? form.location.trim() : null, args: form.transport === "stdio" ? splitArguments(form.args, t("settings.mcpPage.validationArguments")) : [],
    credential_ref: editing?.credential_ref ?? null, enabled: editing?.settings.enabled ?? true,
    runtime_config: {
      lifecycle: form.lifecycle, expose_resources: form.expose_resources, include_tools: splitList(form.include_tools), exclude_tools: splitList(form.exclude_tools),
      environment: { ...preserve(editing?.runtime_config.environment), ...parseBindings(form.environment, t("settings.mcpPage.validationEnvironment"), true) },
      headers: { ...preserve(editing?.runtime_config.headers), ...parseBindings(form.headers, t("settings.mcpPage.validationHeaders"), false) },
      auth: remote ? form.auth : "none", allow_private: editing?.runtime_config.allow_private ?? false,
      ...(form.cwd.trim() ? { cwd: form.cwd.trim() } : {}), ...(requestTimeout === null ? {} : { request_timeout_ms: requestTimeout }),
      ...(idleTimeout === null ? {} : { idle_timeout_minutes: idleTimeout }), ...(form.oauth_client_id.trim() ? { oauth_client_id: form.oauth_client_id.trim() } : {}),
      ...(form.oauth_scope.trim() ? { oauth_scope: form.oauth_scope.trim() } : {}), ...(form.terms_url.trim() ? { terms_url: form.terms_url.trim() } : {}),
      ...(form.privacy_url.trim() ? { privacy_url: form.privacy_url.trim() } : {}),
    },
  };
}

function buildConnectorPatch(form: FormState, connector: McpConnector, t: (key: string) => string): McpConnectorUpdate {
  const initial = formFor(connector);
  const { name, display_name, description, transport, location, args, ...runtime } = form;
  if (name !== initial.name && !/^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/.test(name)) {
    throw new Error(t("settings.mcpPage.validationId"));
  }
  const patch: McpConnectorUpdate = {
    revision: connector.revision,
    ...(name !== initial.name ? { name } : {}),
    ...(display_name !== initial.display_name ? { display_name: display_name.trim() } : {}),
    ...(description !== initial.description ? { description: description.trim() } : {}),
  };
  const {
    name: _name, display_name: _displayName, description: _description,
    transport: initialTransport, location: initialLocation, args: initialArgs, ...initialRuntime
  } = initial;
  if (transport !== initialTransport || JSON.stringify(runtime) !== JSON.stringify(initialRuntime)) {
    const { enabled: _enabled, ...definition } = buildConnector(form, connector, t);
    return { ...definition, revision: connector.revision };
  }

  // The API redacts literal bindings. Omitting untouched runtime configuration
  // preserves the original stored values on the server.
  if (location !== initialLocation) {
    if (transport === "stdio") patch.command = location.trim();
    else if (transport === "socket") patch.socket_path = location.trim();
    else {
      validateHttpUrl(location, t("settings.mcpPage.validationEndpoint"));
      patch.endpoint_url = location.trim();
    }
  }
  if (transport === "stdio" && args !== initialArgs) {
    patch.args = splitArguments(args, t("settings.mcpPage.validationArguments"));
  }
  return patch;
}

function formFor(connector: McpConnector): FormState {
  const runtime = connector.runtime_config;
  return {
    name: connector.name, display_name: connector.display_name, description: connector.description, transport: connector.transport,
    location: connector.endpoint_url ?? connector.command ?? connector.socket_path ?? "", args: connector.args.map((arg) => `'${arg.replaceAll("'", "'\\''")}'`).join(" "), lifecycle: runtime.lifecycle,
    request_timeout_ms: runtime.request_timeout_ms?.toString() ?? "", idle_timeout_minutes: runtime.idle_timeout_minutes?.toString() ?? "", cwd: runtime.cwd ?? "",
    include_tools: runtime.include_tools.join(", "), exclude_tools: runtime.exclude_tools.join(", "), expose_resources: runtime.expose_resources, auth: runtime.auth,
    oauth_client_id: runtime.oauth_client_id ?? "", oauth_scope: runtime.oauth_scope ?? "", terms_url: runtime.terms_url ?? "", privacy_url: runtime.privacy_url ?? "",
    environment: bindingLines(runtime.environment), headers: bindingLines(runtime.headers),
  };
}
function bindingLines(bindings: Record<string, Binding>): string { return Object.entries(bindings).filter(([, binding]) => binding.kind === "environment").map(([key, binding]) => `${key}=${binding.kind === "environment" ? binding.name : ""}`).join("\n"); }
function parseBindings(value: string, validationMessage: string, environmentKeys: boolean): Record<string, Binding> { const entries: Record<string, Binding> = {}; for (const raw of value.split(/\n+/).map((line) => line.trim()).filter(Boolean)) { const split = raw.indexOf("="); const key = raw.slice(0, split).trim(); const name = raw.slice(split + 1).trim(); const validKey = environmentKeys ? /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) : key.length > 0 && key.length <= 200; if (split < 1 || !validKey || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new Error(validationMessage); entries[key] = { kind: "environment", name }; } return entries; }
function splitList(value: string): string[] { return [...new Set(value.split(/[\s,]+/).map((item) => item.trim()).filter(Boolean))]; }
function splitArguments(value: string, validationMessage: string): string[] {
  const result: string[] = [];
  let current = ""; let quote: "'" | '"' | null = null; let escaped = false; let started = false;
  for (const character of value) {
    if (escaped) { current += character; escaped = false; started = true; continue; }
    if (character === "\\" && quote !== "'") { escaped = true; started = true; continue; }
    if (quote) { if (character === quote) quote = null; else current += character; started = true; continue; }
    if (character === "'" || character === '"') { quote = character; started = true; continue; }
    if (/\s/.test(character)) { if (started) { result.push(current); current = ""; started = false; } continue; }
    current += character; started = true;
  }
  if (quote || escaped) throw new Error(validationMessage);
  if (started) result.push(current);
  return result;
}
function optionalNumber(value: string, validationMessage: string, isValid: (number: number) => boolean): number | null {
  if (!value.trim()) return null;
  const number = Number(value);
  if (!Number.isFinite(number) || !isValid(number)) throw new Error(validationMessage);
  return number;
}
function isHttpUrl(value: string): boolean { try { const url = new URL(value); return url.protocol === "http:" || url.protocol === "https:"; } catch { return false; } }
function validateHttpUrl(value: string, validationMessage: string): void { if (!isHttpUrl(value)) throw new Error(validationMessage); }
function specificMessage(error: unknown): string { if (error && typeof error === "object" && "detail" in error) { const detail = (error as { detail?: { issues?: Array<{ path?: Array<string | number>; message?: string }> } }).detail; const issue = detail?.issues?.[0]; if (issue?.message) return `${issue.path?.join(".") || "request"}: ${issue.message}`; } return message(error); }
function message(error: unknown): string { return error instanceof Error ? error.message : String(error); }
