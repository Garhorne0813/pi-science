import { useEffect, useState } from "react";
import { AlertDialog } from "@astryxdesign/core/AlertDialog";
import { DropdownMenu, DropdownMenuItem } from "@astryxdesign/core/DropdownMenu";
import { AlertTriangle, ChevronDown, Eye, Loader2, Package, Pencil, Plus, RefreshCw, RotateCcw, ShieldCheck, Trash2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { apiRequest } from "../../lib/client/api";
import { queryClient } from "../../lib/client/query-client";
import { slashCommandsRoot } from "../../lib/conversation/slash-commands";
import { invalidateSettings, settingsApi, settingsKey } from "../../lib/settings";
import { skillsKey } from "../../lib/skills/skills-api";
import { skillsMutations, type SkillScope } from "../../lib/skills/skills-mutations";
import { Modal } from "../ui/Modal";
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
  validation?: { valid: boolean };
  requirements?: Array<{ name: string; optional?: boolean; version?: string | null }>;
};

type SkillsResponse = { skills?: Skill[]; configured?: boolean; workspaces?: string[]; runtime_refresh_pending?: boolean };

function invalidateSkills() {
  void queryClient.invalidateQueries({ queryKey: slashCommandsRoot });
  void queryClient.invalidateQueries({ queryKey: skillsKey() });
  void queryClient.invalidateQueries({ queryKey: settingsKey("skills") });
  invalidateSettings();
}

function SkillTable({
  id,
  title,
  emptyMessage,
  skills,
  saving,
  onView,
  onToggle,
  onEdit,
  onDelete,
}: {
  id: string;
  title: string;
  emptyMessage: string;
  skills: Skill[];
  onView: (skill: Skill) => void;
  saving: string | null;
  onToggle: (skill: Skill, enabled: boolean) => void;
  onEdit: (skill: Skill) => void;
  onDelete: (skill: Skill) => void;
}) {
  const { t } = useTranslation();

  return (
    <section aria-labelledby={id} className="space-y-2">
      <div className="flex items-baseline justify-between gap-3 px-1">
        <h2 id={id} className="text-ui-body font-semibold text-text">{title}</h2>
        <span className="text-ui-caption tabular-nums text-muted">{skills.length}</span>
      </div>
      <div className="settings-studio-card overflow-hidden rounded-card">
        <div className="overflow-x-auto">
          <table className="w-full min-w-[620px] text-left">
            <thead className="border-b border-faint bg-surface">
              <tr>
                <th scope="col" className="px-4 py-2.5 text-ui-caption font-medium text-muted">{t("skills.tableName")}</th>
                  <th scope="col" className="px-4 py-2.5 text-ui-caption font-medium text-muted">{t("skills.tableDescription")}</th>
                  <th scope="col" className="px-4 py-2.5 text-ui-caption font-medium text-muted">{t("skills.tableStatus")}</th>
                  <th scope="col" className="px-4 py-2.5 text-ui-caption font-medium text-muted">{t("skills.tableActions")}</th>
                  <th scope="col" className="w-16 px-4 py-2.5 text-center text-ui-caption font-medium text-muted">{t("skills.tableEnabled")}</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-border">
              {skills.length === 0 ? (
                <tr>
                  <td colSpan={5} className="px-4 py-8 text-center text-sm text-muted">{emptyMessage}</td>
                </tr>
              ) : (
                skills.map((skill) => {
                  const valid = skill.validation?.valid !== false;
                  return (
                    <tr key={skill.skill_id || skill.name} className="align-top hover:bg-surface-2/30">
                      <td className="px-4 py-3">
                        <div className="flex min-w-44 items-start gap-2">
                          <Package size={16} className="mt-0.5 shrink-0 text-muted" />
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-baseline gap-2 text-ui-body font-medium text-text">
                              <span className="truncate">{skill.name}</span>
                              {skill.version && <span className="text-ui-caption text-muted">{t("skills.instanceVersion", { version: skill.version })}</span>}
                            </div>
                            {skill.workspace && <p className="break-all text-ui-caption text-muted">{skill.workspace}</p>}
                            {!!skill.requirements?.length && <p className="mt-1 text-[13px] text-settings-secondary">{t("skills.requirements")}: {skill.requirements.map((item) => `${item.name}${item.version ? ` ${item.version}` : ""}`).join(", ")}</p>}
                          </div>
                        </div>
                      </td>
                      <td className="max-w-[28rem] px-4 py-3 text-xs text-muted">
                        <p className="line-clamp-2">{skill.description}</p>
                      </td>
                      <td className="whitespace-nowrap px-4 py-3">
                        {valid ? (
                          <span className="inline-flex items-center gap-1.5 text-xs text-ok-text"><ShieldCheck size={13} />{t("skills.validated")}</span>
                        ) : (
                          <span className="inline-flex items-center gap-1.5 text-xs text-error-text"><AlertTriangle size={13} />{t("skills.needsAttention")}</span>
                        )}
                        {skill.builtin_conflict && <p className="mt-1 text-ui-caption text-muted">{t("skills.builtinConflict")}</p>}
                        {skill.effective !== undefined && <p className="mt-1 text-ui-caption text-muted">{t(skill.runtime_discoverable === false ? "skills.unavailableToRuntime" : skill.effective ? (skill.enabled === false ? "skills.disabled" : "skills.effective") : "skills.shadowed")}</p>}
                      </td>
                      <td className="px-4 py-3">
                        <div className="flex items-center gap-1">
                          <button type="button" aria-label={t("skills.view", { name: skill.name })} onClick={() => onView(skill)} className="rounded p-1.5 text-muted hover:bg-surface-2 hover:text-text">
                            <Eye size={13} />
                          </button>
                          {skill.writable && (
                            <>
                              <button type="button" aria-label={t("skills.edit", { name: skill.name })} onClick={() => onEdit(skill)} className="rounded p-1.5 text-muted hover:bg-surface-2 hover:text-text">
                                <Pencil size={13} />
                              </button>
                              <button type="button" aria-label={t("skills.delete", { name: skill.name })} onClick={() => onDelete(skill)} className="rounded p-1.5 text-muted hover:bg-surface-2 hover:text-error-text">
                                <Trash2 size={13} />
                              </button>
                            </>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-center">
                        <div className="flex items-center justify-center gap-2">
                          {saving === skill.name && <Loader2 size={12} className="shrink-0 animate-spin text-muted" />}
                          <input type="checkbox" aria-label={t("skills.enable", { name: skill.name })} checked={skill.enabled !== false} disabled={saving !== null} onChange={(event) => onToggle(skill, event.target.checked)} />
                        </div>
                      </td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>
      </div>
    </section>
  );
}

export function SkillsTab({ workspaceCwd }: { workspaceCwd: string | null }) {
  const { t } = useTranslation();
  const [skills, setSkills] = useState<Skill[]>([]);
  const [workspaces, setWorkspaces] = useState<string[]>([]);
  const [refreshPending, setRefreshPending] = useState(false);
  const [preview, setPreview] = useState<{ name: string; content: string } | null>(null);
  const [configured, setConfigured] = useState(false);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [editorOpen, setEditorOpen] = useState(false);
  const [editing, setEditing] = useState<{ id: string; scope: SkillScope; cwd: string; name: string; description: string; body?: string } | null>(null);
  const [uploadOpen, setUploadOpen] = useState(false);
  const [githubOpen, setGithubOpen] = useState(false);
  const [chatOpen, setChatOpen] = useState(false);
  const [deleteConfirm, setDeleteConfirm] = useState<Skill | null>(null);

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    settingsApi.skills<SkillsResponse>(workspaceCwd).then((response) => {
      if (cancelled) return;
      setSkills(response.skills ?? []);
      setWorkspaces(response.workspaces ?? []);
      setConfigured(response.configured === true);
      setRefreshPending(response.runtime_refresh_pending === true);
    }).catch((cause) => {
      if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause));
    }).finally(() => {
      if (!cancelled) setLoading(false);
    });
    return () => { cancelled = true; };
  }, [workspaceCwd]);

  const reload = async () => {
    try {
      const response = await settingsApi.skills<SkillsResponse>(workspaceCwd);
      setSkills(response.skills ?? []);
      setWorkspaces(response.workspaces ?? []);
      setConfigured(response.configured === true);
      setRefreshPending(response.runtime_refresh_pending === true);
      setError(null);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const toggle = async (skill: Skill, enabled: boolean) => {
    setSaving(skill.name);
    setError(null);
    setSkills((current) => current.map((item) => item.name === skill.name ? { ...item, enabled } : item));
    try {
      const response = await apiRequest<{ configured?: boolean; runtime_refresh_pending?: boolean }>(`/api/settings/skills/toggle${workspaceCwd ? `?cwd=${encodeURIComponent(workspaceCwd)}` : ""}`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ name: skill.name, enabled }),
      });
      setConfigured(response.configured === true);
      setRefreshPending(response.runtime_refresh_pending === true);
      invalidateSkills();
    } catch (cause) {
      setSkills((current) => current.map((item) => item.name === skill.name ? { ...item, enabled: skill.enabled } : item));
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(null);
    }
  };

  const reset = async () => {
    setSaving("reset");
    setError(null);
    try {
      const response = await apiRequest<{ runtime_refresh_pending?: boolean }>("/api/settings/skills", { method: "DELETE" });
      setRefreshPending(response.runtime_refresh_pending === true);
      setSkills((current) => current.map((skill) => ({ ...skill, enabled: true })));
      setConfigured(false);
      invalidateSkills();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(null);
    }
  };

  const openContent = async (skill: Skill, edit = false) => {
    const cwd = skill.workspace ?? workspaceCwd ?? "";
    const query = cwd ? `?cwd=${encodeURIComponent(cwd)}` : "";
    setError(null);
    try {
      const response = await apiRequest<{ content: string }>(`/api/settings/skills/${encodeURIComponent(skill.skill_id)}/content${query}`);
      if (edit && skill.writable) {
        const body = response.content.replace(/^---\s*\n[\s\S]*?\n---\s*(?:\n|$)/, "").replace(/^\n/, "");
        setEditing({ id: skill.skill_id, scope: skill.source === "project" ? "project" : "user", cwd, name: skill.name, description: skill.description, body });
        setEditorOpen(true);
      } else {
        setPreview({ name: skill.name, content: response.content });
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    }
  };

  const onSaved = (pending: boolean) => {
    if (pending) setRefreshPending(true);
    void reload();
  };

  const refresh = async () => {
    setSaving("refresh");
    try {
      const response = await apiRequest<{ runtime_refresh_pending?: boolean }>("/api/settings/skills/refresh", { method: "POST" });
      setRefreshPending(response.runtime_refresh_pending === true);
      invalidateSkills();
      await reload();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(null);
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

  if (loading) return <div className="flex min-h-[240px] items-center justify-center text-sm text-muted"><Loader2 size={18} className="mr-2 animate-spin" />{t("common.loading")}</div>;

  return (
    <div className="space-y-card pt-card">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0 max-w-2xl">
          <p className="text-ui-body text-muted">{t("skills.settingsDescription")}</p>
          <p className="mt-1 text-[13px] text-settings-secondary">{t("skills.selectionHint")}</p>
          {!workspaceCwd && <p className="mt-1 text-[13px] text-settings-secondary">{t("skills.globalStatusHint")}</p>}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button type="button" onClick={() => void refresh()} disabled={saving !== null} className="flex min-h-10 items-center gap-1.5 rounded-input border border-border px-3 text-ui-caption text-muted hover:bg-surface-2 hover:text-text disabled:opacity-50">
            <RefreshCw size={12} className={saving === "refresh" ? "animate-spin" : undefined} />
            {t(refreshPending ? "skills.retryRefresh" : "skills.refreshDiscovery")}
          </button>
          {configured && (
            <button type="button" onClick={() => void reset()} disabled={saving !== null} className="flex min-h-10 items-center gap-1.5 rounded-input border border-border px-3 text-ui-caption text-muted hover:bg-surface-2 hover:text-text disabled:opacity-50">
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
                  disabled={saving !== null}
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
      {refreshPending && (
        <div role="status" className="flex items-center gap-3 rounded-input bg-surface-2 px-3 py-2 text-ui-caption text-muted">
          <span>{t("skills.refreshPending")}</span>
        </div>
      )}
      {error && <p role="alert" className="rounded-input bg-error/10 px-3 py-2 text-ui-caption text-error-text">{error}</p>}
      <div className="space-y-card">
        {([
          ["builtin", "skills.builtin", "skills.noBuiltin"],
          ["user", "skills.user", "skills.noUser"],
          ["project", "skills.project", "skills.noProject"],
        ] as const).map(([scope, title, empty]) => (
          <SkillTable
            key={scope}
            id={`${scope}-skills-heading`}
            title={t(title)}
            emptyMessage={t(empty)}
            skills={skills.filter((skill) => skill.source === scope)}
            saving={saving}
            onToggle={(skill, enabled) => void toggle(skill, enabled)}
            onView={(skill) => void openContent(skill)}
            onEdit={(skill) => void openContent(skill, true)}
            onDelete={setDeleteConfirm}
          />
        ))}
      </div>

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
