import { useState } from "react";
import { useMutation, useMutationState, useQuery } from "@tanstack/react-query";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { DropdownMenu, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { ChevronDown, Loader2, Package, Pencil, Plus, RefreshCw, RotateCcw, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { apiRequest } from "../../lib/client/api";
import { queryClient } from "../../lib/client/query-client";
import { slashCommandsRoot } from "../../lib/conversation/slash-commands";
import { invalidateSettings, settingsKey, settingsSkillsQuery } from "../../lib/settings";
import { skillsKey, skillReadinessQuery } from "../../lib/skills/skills-api";
import { skillsMutations, type SkillScope } from "../../lib/skills/skills-mutations";
import { RequirementStatusList } from "../skills/SkillReadiness";
import { Modal } from "../ui/Modal";
import { SettingsListItem } from "./SettingsListItem";
import { orderSettingsItems } from "./settings-list-order";
import { SkillChatDialog, SkillEditorDialog, SkillGithubDialog, SkillUploadDialog } from "./SkillDialogs";

type Skill = {
  skill_id: string;
  name: string;
  description: string;
  enabled?: boolean;
  source?: "builtin" | "project" | "user";
  workspace?: string;
  writable?: boolean;
  effective?: boolean;
  builtin_conflict?: boolean;
  version?: string;
  runtime_discoverable?: boolean;
  validation?: { valid: boolean; errors?: string[]; warnings?: string[] };
  requirements?: Array<{ name: string; optional?: boolean; version?: string | null }>;
};

type PolicyResponse = { configured?: boolean; runtime_refresh_pending?: boolean };
type SkillsResponse = PolicyResponse & { skills?: Skill[]; workspaces?: string[] };

type SkillPolicyWrite = { skill: Skill; enabled: boolean } | "reset" | "refresh";
const skillWrite = { mutationKey: settingsKey("skills", "policy-write"), exact: true, status: "pending" } as const;

function invalidateSkills() {
  void queryClient.invalidateQueries({ queryKey: slashCommandsRoot });
  void queryClient.invalidateQueries({ queryKey: skillsKey() });
  return invalidateSettings();
}

function SkillGroup({
  id, title, emptyMessage, skills, workspaceCwd, pending, onToggle, onView, onEdit, onDelete,
}: {
  id: string;
  title: string;
  emptyMessage: string;
  skills: Skill[];
  workspaceCwd: string | null;
  pending?: SkillPolicyWrite;
  onToggle: (skill: Skill, enabled: boolean) => void;
  onView: (skill: Skill) => void;
  onEdit: (skill: Skill) => void;
  onDelete: (skill: Skill) => void;
}) {
  return (
    <section aria-labelledby={id} className="space-y-2">
      <h2 id={id} className="px-1 text-ui-body font-semibold text-text">{title}</h2>
      {skills.length ? (
        <ul role="list" className="settings-studio-card divide-y divide-faint rounded-card">
          {orderSettingsItems(skills, (skill) => ({
            name: skill.name, id: skill.skill_id || skill.name, enabled: skill.enabled !== false,
          })).map((skill) => (
            <SkillItem
              key={skill.skill_id || skill.name}
              skill={skill}
              workspaceCwd={workspaceCwd}
              disabled={pending !== undefined}
              pending={typeof pending === "object" && pending.skill.name === skill.name}
              onToggle={(enabled) => onToggle(skill, enabled)}
              onView={() => onView(skill)}
              onEdit={() => onEdit(skill)}
              onDelete={() => onDelete(skill)}
            />
          ))}
        </ul>
      ) : (
        <p className="settings-studio-card rounded-card px-4 py-8 text-center text-sm text-muted">{emptyMessage}</p>
      )}
    </section>
  );
}

function SkillItem({ skill, workspaceCwd, disabled, pending, onToggle, onView, onEdit, onDelete }: {
  skill: Skill;
  workspaceCwd: string | null;
  disabled: boolean;
  pending: boolean;
  onToggle: (enabled: boolean) => void;
  onView: () => void;
  onEdit: () => void;
  onDelete: () => void;
}) {
  const { t } = useTranslation();
  const [expanded, setExpanded] = useState(false);
  const cwd = skill.workspace ?? workspaceCwd ?? undefined;
  const readiness = useQuery({
    ...skillReadinessQuery(skill.skill_id, cwd),
    enabled: expanded && skill.runtime_discoverable !== false && Boolean(skill.skill_id && skill.requirements?.length),
    retry: false,
  });
  const invalid = skill.validation?.valid === false;
  const missing = readiness.data?.requirements.some((requirement) => !requirement.optional && requirement.status === "missing");
  const status = skill.runtime_discoverable === false ? "skills.unavailableToRuntime"
    : skill.effective === false ? "skills.shadowed"
    : skill.effective ? (skill.enabled === false ? "skills.disabled" : "skills.effective") : undefined;
  const summary = (skill.workspace || status) ? (
    <>
      {skill.workspace && <span>{skill.workspace}</span>}
      {status && <span>{t(status)}</span>}
    </>
  ) : undefined;
  return (
    <SettingsListItem
      name={skill.name}
      icon={Package}
      switchLabel={t("skills.enable", { name: skill.name })}
      expanded={expanded}
      checked={skill.enabled !== false}
      disabled={disabled}
      pending={pending}
      summary={summary}
      issue={invalid ? t("skills.needsAttention") : missing ? t("skills.needsDeps") : undefined}
      onExpand={() => setExpanded(!expanded)}
      onToggle={onToggle}
    >
      <div className="space-y-3 rounded-input border border-border bg-surface p-3 text-xs [overflow-wrap:anywhere] sm:p-4">
        {skill.description && <p className="whitespace-pre-wrap text-ui-label text-text">{skill.description}</p>}
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-muted">
          {skill.source && <span>{t(`skills.${skill.source}`)}</span>}
          {skill.version && <span>{t("skills.instanceVersion", { version: skill.version })}</span>}
          {skill.builtin_conflict && <span>{t("skills.builtinConflict")}</span>}
          {skill.validation && <span className={invalid ? "text-error-text" : "text-ok-text"}>{t(invalid ? "skills.needsAttention" : "skills.validated")}</span>}
        </div>
        {!!skill.validation?.errors?.length && (
          <ul className="list-disc space-y-1 pl-4 text-error-text">
            {skill.validation.errors.map((error, index) => <li key={index}>{error}</li>)}
          </ul>
        )}
        {!!skill.validation?.warnings?.length && (
          <ul className="list-disc space-y-1 pl-4 text-muted">
            {skill.validation.warnings.map((warning, index) => <li key={index}>{warning}</li>)}
          </ul>
        )}
        {!!skill.requirements?.length && (
          <section>
            {readiness.data ? <RequirementStatusList readiness={readiness.data} /> : (
              <>
                <h4 className="font-semibold text-text">{t("skills.requirements")}</h4>
                <ul className="mt-1 list-disc space-y-1 pl-4 text-muted">
                  {skill.requirements.map((requirement, index) => (
                    <li key={index}>
                      {requirement.name}{requirement.version && ` (${requirement.version})`}
                      {requirement.optional && ` · ${t("skills.optional")}`}
                    </li>
                  ))}
                </ul>
              </>
            )}
            {readiness.isFetching && <p role="status" className="mt-1 text-muted">{t("skills.readinessLoading")}</p>}
            {readiness.isError && (
              <p role="alert" className="mt-1 text-error-text">
                {t("skills.readinessError")} <button type="button" className="min-h-9 text-link hover:underline" onClick={() => void readiness.refetch()}>{t("skills.retry")}</button>
              </p>
            )}
          </section>
        )}
        {skill.skill_id && (
          <div className="flex flex-wrap items-center gap-x-4">
            <button type="button" aria-label={t("skills.view", { name: skill.name })} className="min-h-9 text-link hover:underline" onClick={onView}>{t("skills.tabSource")}</button>
            {skill.writable && (
              <>
                <button type="button" aria-label={t("skills.edit", { name: skill.name })} disabled={disabled} onClick={onEdit} className="min-h-9 text-link disabled:opacity-50"><Pencil size={14} aria-hidden="true" /></button>
                <button type="button" aria-label={t("skills.delete", { name: skill.name })} disabled={disabled} onClick={onDelete} className="min-h-9 text-error-text disabled:opacity-50"><Trash2 size={14} aria-hidden="true" /></button>
              </>
            )}
          </div>
        )}
      </div>
    </SettingsListItem>
  );
}

export function SkillsTab({ workspaceCwd }: { workspaceCwd: string | null }) {
  const { t } = useTranslation();
  const [error, setError] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<{ id: string; scope: SkillScope; cwd: string; name: string; description: string; body?: string } | null>(null);
  const [preview, setPreview] = useState<{ name: string; content: string } | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [githubOpen, setGithubOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState<Skill | null>(null);

  const catalogue = useQuery(settingsSkillsQuery<SkillsResponse>(workspaceCwd));
  const [saving] = useMutationState({
    filters: skillWrite,
    select: (mutation) => mutation.state.variables as SkillPolicyWrite,
  });
  const { mutateAsync } = useMutation({
    mutationKey: skillWrite.mutationKey,
    gcTime: 0,
    mutationFn: async (write: SkillPolicyWrite) => {
      let response: PolicyResponse;
      if (write === "reset") {
        response = await apiRequest("/api/settings/skills", { method: "DELETE" });
      } else if (write === "refresh") {
        response = await apiRequest("/api/settings/skills/refresh", { method: "POST" });
      } else {
        const cwd = write.skill.workspace ?? workspaceCwd;
        response = await apiRequest(`/api/settings/skills/toggle${cwd ? `?cwd=${encodeURIComponent(cwd)}` : ""}`, {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name: write.skill.name, enabled: write.enabled }),
        });
      }
      const skillQueries = { queryKey: settingsKey("skills") };
      await queryClient.cancelQueries(skillQueries);
      queryClient.setQueriesData<SkillsResponse>(skillQueries, (current) => current && ({
        ...current,
        configured: response.configured ?? current.configured,
        runtime_refresh_pending: response.runtime_refresh_pending === true,
        skills: current.skills?.map((skill) => applyPolicyWrite(skill, write)),
      }));
      await invalidateSkills();
    },
  });
  const runPolicyWrite = async (write: SkillPolicyWrite) => {
    if (queryClient.isMutating(skillWrite)) return;
    setError(null);
    try {
      await mutateAsync(write);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };
  const onSaved = (pending: boolean) => {
    if (pending) {
      queryClient.setQueriesData<SkillsResponse>({ queryKey: settingsKey("skills") }, (current) => current && ({ ...current, runtime_refresh_pending: true }));
    }
  };

  const openContent = async (skill: Skill, edit = false) => {
    if (edit && !skill.writable) return;
    const cwd = skill.workspace ?? workspaceCwd ?? "";
    const query = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
    setError(null);
    try {
      const { content } = await apiRequest<{ content: string }>(`/api/settings/skills/${encodeURIComponent(skill.skill_id)}/content${query}`);
      if (edit) {
        const body = content.replace(/^---\s*\n[\s\S]*?\n---\s*(?:\n|$)/, "").replace(/^\n/, "");
        setEditing({ id: skill.skill_id, scope: skill.source === "project" ? "project" : "user", cwd, name: skill.name, description: skill.description, body });
        setEditorOpen(true);
      } else {
        setPreview({ name: skill.name, content });
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const confirmDelete = async (skill: Skill) => {
    if (!skill.writable) return;
    setError(null);
    setDeleteConfirm(null);
    try {
      const result = await skillsMutations.remove(skill.workspace ?? workspaceCwd ?? "", skill.skill_id, skill.source === "project" ? "project" : "user");
      onSaved(result.runtime_refresh_pending === true);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  if (catalogue.isPending) return <div className="flex min-h-[240px] items-center justify-center text-sm text-muted"><Loader2 size={18} className="mr-2 animate-spin" />{t("common.loading")}</div>;

  const configured = catalogue.data?.configured;
  const workspaces = catalogue.data?.workspaces ?? [];
  const refreshPending = catalogue.data?.runtime_refresh_pending;
  const skills = (catalogue.data?.skills ?? []).map((skill) => applyPolicyWrite(skill, saving));
  const sources = [
    { id: "builtin", skills: skills.filter((skill) => skill.source === "builtin"), empty: "skills.noBuiltin" },
    { id: "user", skills: skills.filter((skill) => skill.source === "user" || !skill.source), empty: "skills.noUser" },
    { id: "project", skills: skills.filter((skill) => skill.source === "project"), empty: "skills.noProject" },
  ];

  return (
    <div className="space-y-card pt-card">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 max-w-2xl">
          <p className="text-ui-body text-muted">{t("skills.settingsDescription")}</p>
          <p className="mt-1 text-[13px] text-settings-secondary">{t("skills.selectionHint")}</p>
          {!workspaceCwd && <p className="mt-1 text-[13px] text-settings-secondary">{t("skills.globalStatusHint")}</p>}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button type="button" onClick={() => void runPolicyWrite("refresh")} disabled={saving !== undefined} className="flex min-h-10 items-center gap-1.5 rounded-input border border-border px-3 text-ui-caption text-muted hover:bg-surface-2 hover:text-text disabled:opacity-50">
            <RefreshCw size={12} className={saving === "refresh" ? "animate-spin" : undefined} />
            {t(refreshPending ? "skills.retryRefresh" : "skills.refreshDiscovery")}
          </button>
          {configured && (
            <button type="button" onClick={() => void runPolicyWrite("reset")} disabled={saving !== undefined} className="flex min-h-10 items-center gap-1.5 rounded-input border border-border px-3 text-ui-caption text-muted hover:bg-surface-2 hover:text-text disabled:opacity-50">
              {saving === "reset" ? <Loader2 size={12} className="animate-spin" /> : <RotateCcw size={12} />}
              {t("skills.resetDiscovery")}
            </button>
          )}
          <DropdownMenu
              placement="below"
              alignment="end"
              menuWidth={240}
              renderTrigger={(triggerProps) => (
                <button
                  {...triggerProps}
                  type="button"
                  disabled={saving !== undefined}
                  className="flex min-h-10 items-center gap-1.5 rounded-input bg-accent px-3 text-ui-caption text-white hover:opacity-90 disabled:opacity-50"
                >
                  <Plus size={12} />
                  {t("skills.add")}
                  <ChevronDown size={12} />
                </button>
              )}
            >
              <DropdownMenuItem label={t("skills.writeFromScratch")} onClick={() => { setEditing(null); setEditorOpen(true); }} />
              <DropdownMenuItem label={t("skills.uploadSkill")} onClick={() => setUploadOpen(true)} />
              <DropdownMenuItem label={t("skills.githubImport")} onClick={() => setGithubOpen(true)} />
              {(workspaceCwd || workspaces.length > 0) && <DropdownMenuItem label={t("skills.chatWithClaude")} onClick={() => setChatOpen(true)} />}
          </DropdownMenu>
        </div>
      </div>
      {refreshPending && <p role="status" className="rounded-input bg-surface-2 px-3 py-2 text-ui-caption text-muted">{t("skills.refreshPending")}</p>}
      {(error || catalogue.error) && <p role="alert" className="rounded-input bg-error/10 px-3 py-2 text-ui-caption text-error-text">{error ?? catalogue.error?.message}</p>}
      {(!catalogue.isError || catalogue.data) && sources
        .map((source) => (
          <SkillGroup
            key={source.id}
            id={`${source.id}-skills-heading`}
            title={t(`skills.${source.id}`)}
            emptyMessage={t(source.empty)}
            skills={source.skills}
            workspaceCwd={workspaceCwd}
            pending={saving}
            onToggle={(skill, enabled) => void runPolicyWrite({ skill, enabled })}
            onView={(skill) => void openContent(skill)}
            onEdit={(skill) => void openContent(skill, true)}
            onDelete={setDeleteConfirm}
          />
        ))}

      {preview && (
        <Modal title={preview.name} onClose={() => setPreview(null)} contentClassName="ui-dialog">
          <pre className="max-h-[65vh] overflow-auto whitespace-pre-wrap text-xs">{preview.content}</pre>
        </Modal>
      )}
      {deleteConfirm && (
        <AlertDialog
          isOpen
          onOpenChange={(open) => { if (!open) setDeleteConfirm(null); }}
          title={t("skills.deleteTitle", { name: deleteConfirm.name })}
          description={t("skills.deleteMessage", { name: deleteConfirm.name })}
          cancelLabel={t("common.cancel")}
          actionLabel={t("skills.deleteConfirm")}
          actionVariant="destructive"
          onAction={() => void confirmDelete(deleteConfirm)}
          className="ui-dialog"
        />
      )}

      <SkillEditorDialog open={editorOpen} cwd={editing?.cwd ?? workspaceCwd ?? ""} initial={editing} workspaces={workspaces} onSaved={onSaved} onClose={() => setEditorOpen(false)} />
      <SkillUploadDialog open={uploadOpen} cwd={workspaceCwd ?? ""} workspaces={workspaces} onSaved={onSaved} onClose={() => setUploadOpen(false)} />
      <SkillGithubDialog open={githubOpen} cwd={workspaceCwd ?? ""} workspaces={workspaces} onSaved={onSaved} onClose={() => setGithubOpen(false)} />
      <SkillChatDialog open={chatOpen} cwd={workspaceCwd} workspaces={workspaces} onClose={() => setChatOpen(false)} />
    </div>
  );
}


function applyPolicyWrite(skill: Skill, write?: SkillPolicyWrite): Skill {
  if (write === "reset") return { ...skill, enabled: true };
  if (typeof write === "object" && write.skill.name === skill.name) return { ...skill, enabled: write.enabled };
  return skill;
}
