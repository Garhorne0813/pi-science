import { inputClass } from "../ui/controls";
import { useContext, useEffect, useRef, useState } from "react";
import { useNewWorkspaceConversation } from "../sidebar/workspace-navigation";
import { Loader2, MessageSquarePlus, Upload } from "lucide-react";
import { useTranslation } from "react-i18next";
import { FeedbackContext } from "../feedback/feedback-context";
import { useUiStore } from "../../lib/ui";
import { skillsMutations, type SkillUploadCandidate, type GithubSkillCandidate, type SkillScope } from "../../lib/skills/skills-mutations";
import { Modal } from "../ui/Modal";

function DialogShell({ title, onClose, children }: { title: string; onClose: () => void; children: React.ReactNode }) {
  return <Modal title={title} onClose={onClose} contentClassName="ui-dialog">{children}</Modal>;
}

function ErrorNote({ message }: { message: string | null }) {
  if (!message) return null;
  return <p role="alert" className="rounded-input bg-error/10 px-3 py-2 text-ui-caption text-error-text">{message}</p>;
}

const textareaClass = "w-full rounded-input border border-border bg-surface-2 px-3 py-2 text-ui-label text-text outline-none focus:border-accent focus:ring-1 focus:ring-accent/25";

function useInstallTarget(open: boolean, cwd: string, workspaces: string[], initialScope: SkillScope = "user") {
  const [scope, setScope] = useState(initialScope);
  const [workspace, setWorkspace] = useState("");
  useEffect(() => {
    if (!open) return;
    setScope(initialScope);
    setWorkspace("");
  }, [open, initialScope]);

  return { scope, setScope, cwd: cwd || workspace || workspaces[0] || "", setWorkspace };
}

function WorkspaceSelect({ cwd, workspaces, setWorkspace, disabled }: {
  cwd: string;
  workspaces: string[];
  setWorkspace: (cwd: string) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  return (
    <label className="block text-ui-label text-muted">
      {t("skills.chatWorkspace")}
      <select className={`${inputClass} mt-1 w-full`} value={cwd} disabled={disabled} onChange={(event) => setWorkspace(event.target.value)}>
        {workspaces.map((path) => <option key={path} value={path}>{path}</option>)}
      </select>
    </label>
  );
}

function ScopeSelect({ target, fixedCwd, workspaces, disabled }: {
  target: ReturnType<typeof useInstallTarget>;
  fixedCwd: string;
  workspaces: string[];
  disabled: boolean;
}) {
  const { t } = useTranslation();
  return (
    <>
      <label className="block text-ui-label text-muted">
        {t("skills.installScope")}
        <select className={`${inputClass} mt-1 w-full`} value={target.scope} disabled={disabled} onChange={(event) => target.setScope(event.target.value === "project" ? "project" : "user")}>
          <option value="user">{t("skills.scopeUser")}</option>
          <option value="project" disabled={!target.cwd}>{t("skills.scopeProject")}</option>
        </select>
      </label>
      {target.scope === "project" && !fixedCwd && workspaces.length > 0 && (
        <WorkspaceSelect cwd={target.cwd} workspaces={workspaces} setWorkspace={target.setWorkspace} disabled={disabled} />
      )}
    </>
  );
}

type InstallDialogProps = {
  open: boolean;
  cwd: string;
  workspaces: string[];
  onClose: () => void;
  onSaved: (refreshPending: boolean) => void;
};

export function SkillEditorDialog({
  open,
  cwd,
  workspaces,
  initial,
  onClose,
  onSaved,
}: InstallDialogProps & {
  initial?: { id: string; scope: SkillScope; name: string; description: string; body?: string } | null;
}) {
  const { t } = useTranslation();
  const feedback = useContext(FeedbackContext);
  const target = useInstallTarget(open, cwd, workspaces, initial?.scope);
  const [name, setName] = useState(initial?.name ?? "");
  const [description, setDescription] = useState(initial?.description ?? "");
  const [body, setBody] = useState(initial?.body ?? "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setName(initial?.name ?? "");
    setDescription(initial?.description ?? "");
    setBody(initial?.body ?? "");
    setError(null);
  }, [open, initial]);

  if (!open) return null;

  const dirty = name !== (initial?.name ?? "") || description !== (initial?.description ?? "") || body !== (initial?.body ?? "");
  const requestClose = async () => {
    if (!dirty || !feedback) { onClose(); return; }
    const discard = await feedback.confirm({
      title: t("skills.leaveTitle"),
      message: t("skills.leaveMessage"),
      confirmLabel: t("skills.leaveDiscard"),
      destructive: true,
    });
    if (discard) onClose();
  };

  const submit = async () => {
    setSaving(true);
    setError(null);
    try {
      const input = { name, description, body };
      const result = initial
        ? await skillsMutations.update(target.cwd, initial.id, input, initial.scope)
        : await skillsMutations.create(target.cwd, input, target.scope);
      onSaved(result.runtime_refresh_pending === true);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setSaving(false);
    }
  };

  return (
    <DialogShell title={initial?.name ? t("skills.editTitle") : t("skills.createTitle")} onClose={() => void requestClose()}>
      <div className="space-y-3">
        <ScopeSelect target={target} fixedCwd={cwd} workspaces={workspaces} disabled={saving || Boolean(initial)} />
        <label className="block text-ui-label text-muted">
          {t("skills.formName")}
          <input className={`${inputClass} mt-1 w-full`} value={name} disabled={Boolean(initial?.name)} onChange={(event) => setName(event.target.value)} />
        </label>
        <label className="block text-ui-label text-muted">
          {t("skills.formDescription")}
          <textarea className={`${textareaClass} mt-1 min-h-16 resize-y`} value={description} onChange={(event) => setDescription(event.target.value)} />
        </label>
        <label className="block text-ui-label text-muted">
          {t("skills.formBody")}
          <textarea className={`${textareaClass} mt-1 min-h-48 resize-y font-mono text-xs`} value={body} onChange={(event) => setBody(event.target.value)} placeholder="---" />
        </label>
        <ErrorNote message={error} />
        <div className="flex justify-end gap-2">
          <button type="button" className="min-h-10 rounded-input border border-border px-3 text-ui-caption text-muted hover:bg-surface-2" onClick={() => void requestClose()}>{t("common.cancel")}</button>
          <button type="button" disabled={saving || !name || !description} onClick={() => void submit()} className="flex min-h-10 items-center gap-1.5 rounded-input bg-accent px-3 text-ui-caption text-white disabled:opacity-50">
            {saving && <Loader2 size={12} className="animate-spin" />}
            {t("common.save")}
          </button>
        </div>
      </div>
    </DialogShell>
  );
}

export function SkillUploadDialog({ open, cwd, workspaces, onClose, onSaved }: InstallDialogProps) {
  const { t } = useTranslation();
  const target = useInstallTarget(open, cwd, workspaces);
  const [filename, setFilename] = useState("");
  const [contentBase64, setContentBase64] = useState("");
  const [candidates, setCandidates] = useState<SkillUploadCandidate[]>([]);
  const [selected, setSelected] = useState<string>("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open) return;
    setFilename("");
    setContentBase64("");
    setCandidates([]);
    setSelected("");
    setError(null);
  }, [open]);

  if (!open) return null;

  const onFile = async (file: File) => {
    setError(null);
    const dataUrl = await new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result ?? ""));
      reader.onerror = () => reject(reader.error ?? new Error("read failed"));
      reader.readAsDataURL(file);
    });
    const base64 = dataUrl.includes(",") ? dataUrl.slice(dataUrl.indexOf(",") + 1) : dataUrl;
    setFilename(file.name);
    setContentBase64(base64);
    setBusy(true);
    try {
      const result = await skillsMutations.previewUpload(cwd, file.name, base64);
      const next = result.candidates ?? [];
      setCandidates(next);
      setSelected(next[0]?.root_path ?? "");
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setCandidates([]);
      setSelected("");
    } finally {
      setBusy(false);
    }
  };

  const confirmImport = async () => {
    if (!selected) return;
    setBusy(true);
    setError(null);
    try {
      const result = await skillsMutations.importUpload(target.cwd, filename, contentBase64, selected, target.scope);
      onSaved(result.runtime_refresh_pending === true);
      onClose();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <DialogShell title={t("skills.uploadTitle")} onClose={onClose}>
      <div className="space-y-3">
        <ScopeSelect target={target} fixedCwd={cwd} workspaces={workspaces} disabled={busy} />
        <button
          type="button"
          onClick={() => inputRef.current?.click()}
          className="flex min-h-28 w-full flex-col items-center justify-center gap-2 rounded-card border border-dashed border-border bg-surface-2 px-4 py-6 text-sm text-muted hover:border-accent"
        >
          <Upload size={18} />
          {t("skills.uploadDrop")}
          <span className="text-ui-caption">{t("skills.uploadHint")}</span>
        </button>
        <input ref={inputRef} type="file" accept=".md,.zip,.skill" className="hidden" onChange={(event) => { const file = event.target.files?.[0]; if (file) void onFile(file); }} />
        {busy && <p className="flex items-center gap-2 text-ui-caption text-muted"><Loader2 size={12} className="animate-spin" />{t("common.loading")}</p>}
        {candidates.length > 0 && (
          <div role="group" aria-label={t("skills.uploadSelect")} className="space-y-2">
            {candidates.map((candidate) => (
              <label key={candidate.root_path} className="flex cursor-pointer select-none items-center gap-2.5 rounded-input bg-surface px-3 py-2.5 transition-colors hover:bg-surface-hover">
                <input type="radio" name="skill-upload-root" checked={selected === candidate.root_path} onChange={() => setSelected(candidate.root_path)} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-text">{candidate.name}</span>
                  <span className="block truncate text-xs text-muted">{candidate.description || candidate.root_path}</span>
                  <span className="block text-[10px] text-muted">{candidate.files.length} files</span>
                </span>
              </label>
            ))}
          </div>
        )}
        <ErrorNote message={error} />
        <div className="flex justify-end gap-2">
          <button type="button" className="min-h-10 rounded-input border border-border px-3 text-ui-caption text-muted hover:bg-surface-2" onClick={onClose}>{t("common.cancel")}</button>
          <button type="button" disabled={busy || !selected} onClick={() => void confirmImport()} className="flex min-h-10 items-center gap-1.5 rounded-input bg-accent px-3 text-ui-caption text-white disabled:opacity-50">
            {busy && <Loader2 size={12} className="animate-spin" />}
            {t("skills.uploadImport")}
          </button>
        </div>
      </div>
    </DialogShell>
  );
}

export function SkillGithubDialog({ open, cwd, workspaces, onClose, onSaved }: InstallDialogProps) {
  const { t } = useTranslation();
  const target = useInstallTarget(open, cwd, workspaces);
  const [repo, setRepo] = useState("");
  const [candidates, setCandidates] = useState<GithubSkillCandidate[]>([]);
  const [selected, setSelected] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setRepo("");
    setCandidates([]);
    setSelected([]);
    setError(null);
  }, [open]);

  if (!open) return null;

  const preview = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await skillsMutations.previewGithub(repo);
      const next = result.candidates as GithubSkillCandidate[] ?? [];
      setCandidates(next);
      setSelected([]);
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      setCandidates([]);
      setSelected([]);
    } finally {
      setBusy(false);
    }
  };

  const confirmImport = async () => {
    setBusy(true);
    setError(null);
    try {
      const result = await skillsMutations.importGithub(target.cwd, repo, selected, target.scope);
      if (result.imported?.length) onSaved(result.runtime_refresh_pending === true);
      if (result.skipped?.length) {
        setError(`${result.skipped.length} skill(s) skipped: ${result.skipped.map((item) => `${item.name} (${item.reason})`).join("; ")}`);
      } else {
        onClose();
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <DialogShell title={t("skills.githubTitle")} onClose={onClose}>
      <div className="space-y-3">
        <ScopeSelect target={target} fixedCwd={cwd} workspaces={workspaces} disabled={busy} />
        <label className="block text-ui-label text-muted">
          {t("skills.githubRepo")}
          <input className={`${inputClass} mt-1 w-full font-mono`} value={repo} onChange={(event) => setRepo(event.target.value)} placeholder="owner/repo, owner/repo@ref, or https://github.com/..." />
        </label>
        <button type="button" disabled={busy || !repo.trim()} onClick={() => void preview()} className="flex min-h-10 items-center gap-1.5 rounded-input bg-accent px-3 text-ui-caption text-white disabled:opacity-50">
          {busy && <Loader2 size={12} className="animate-spin" />}
          {t("skills.githubPreview")}
        </button>
        {candidates.length > 0 && (
          <div role="group" aria-label={t("skills.uploadSelect")} className="space-y-2">
            {candidates.map((candidate) => (
              <label key={candidate.root_path} className="flex cursor-pointer select-none items-center gap-2.5 rounded-input bg-surface px-3 py-2.5 transition-colors hover:bg-surface-hover">
                <input type="checkbox" checked={selected.includes(candidate.root_path)} onChange={(event) => {
                  setSelected((current) => event.target.checked ? [...current, candidate.root_path] : current.filter((path) => path !== candidate.root_path));
                }} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm font-medium text-text">{candidate.name}</span>
                  <span className="block truncate text-xs text-muted">{candidate.root_path}</span>
                  <span className="block text-[10px] text-muted">{candidate.files.length} files</span>
                </span>
              </label>
            ))}
          </div>
        )}
        <ErrorNote message={error} />
        <div className="flex justify-end gap-2">
          <button type="button" className="min-h-10 rounded-input border border-border px-3 text-ui-caption text-muted hover:bg-surface-2" onClick={onClose}>{t("common.cancel")}</button>
          <button type="button" disabled={busy || selected.length === 0} onClick={() => void confirmImport()} className="flex min-h-10 items-center gap-1.5 rounded-input bg-accent px-3 text-ui-caption text-white disabled:opacity-50">
            {busy && <Loader2 size={12} className="animate-spin" />}
            {t("skills.githubImport")}
          </button>
        </div>
      </div>
    </DialogShell>
  );
}

export function SkillChatDialog({ open, cwd, workspaces, onClose }: {
  open: boolean;
  cwd: string | null;
  workspaces: string[];
  onClose: () => void;
}) {
  const { t } = useTranslation();
  const target = useInstallTarget(open, cwd ?? "", workspaces);
  const newConversation = useNewWorkspaceConversation(target.cwd || null);
  const prompt = t("skills.chatPrompt", { scope: t(target.scope === "user" ? "skills.scopeUser" : "skills.scopeProject") });
  if (!open) return null;
  const openNewChat = () => {
    if (!target.cwd) return;
    newConversation({ draft: prompt });
    useUiStore.getState().closeSettings();
    onClose();
  };
  return (
    <DialogShell title={t("skills.chatTitle")} onClose={onClose}>
      <div className="space-y-4">
        <p className="text-ui-body text-muted">{t("skills.chatDescription")}</p>
        {!cwd && target.scope === "user" && workspaces.length > 0 && (
          <WorkspaceSelect cwd={target.cwd} workspaces={workspaces} setWorkspace={target.setWorkspace} disabled={false} />
        )}
        <ScopeSelect target={target} fixedCwd={cwd ?? ""} workspaces={workspaces} disabled={false} />
        <div className="rounded-card bg-surface-2 px-4 py-3 text-ui-caption text-text">{prompt}</div>
        <div className="flex justify-end">
          {target.cwd && (
            <button type="button" onClick={openNewChat} className="flex min-h-8 items-center gap-1.5 rounded-input bg-accent px-3 text-ui-caption text-white hover:opacity-90">
              <MessageSquarePlus size={13} />
              {t("skills.openNewChat")}
            </button>
          )}
        </div>
      </div>
    </DialogShell>
  );
}
