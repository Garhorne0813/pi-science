import { blankComposerDraftKey } from "../../lib/client/session-key";
import { useTranslation } from "react-i18next";
import { ArrowRight, Link2, Trash2 } from "lucide-react";
import { Link, useLocation, useSearchParams } from "react-router-dom";
import { useEffect, useState } from "react";

import { WorkspacePage, WorkspacePageHeader } from "../../components/layout/WorkspacePage";
import { FileBrowser } from "../../components/sidebar/FileBrowser";
import { useResearchReturnTarget } from "../../components/sidebar/workspace-navigation";
import { useRequiredWorkspaceCwd } from "../../lib/workspace";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { getClient, getSessionName } from "../../lib/client/pi-science-client";
import { useUiStore } from "../../lib/ui";

export function FilesPage() {
  const { t } = useTranslation();
  const workspaceCwd = useRequiredWorkspaceCwd();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const fileType = searchParams.get("type") === "notebook"
    ? "notebook"
    : "all";
  const researchReturn = useResearchReturnTarget(workspaceCwd);
  const sessions = useRuntimeStore((state) => state.sessions);
  const querySessionId = searchParams.get("session_id");
  const targetsNewConversation = searchParams.get("conversation") === "new";
  const conversationKey = targetsNewConversation ? null : querySessionId || researchReturn.sessionId || null;
  const sourceBlankKey = targetsNewConversation
    ? blankComposerDraftKey(workspaceCwd, location.key)
    : conversationKey ? null : researchReturn.blankKey ?? blankComposerDraftKey(workspaceCwd, location.key);
  const referenceScope = conversationKey ?? sourceBlankKey!;
  const allReferences = useUiStore((state) => state.workspaceReferences);
  const references = allReferences.filter((reference) => reference.cwd === workspaceCwd && reference.conversationKey === referenceScope);
  const clearWorkspaceReferences = useUiStore((state) => state.clearWorkspaceReferences);
  const session = conversationKey ? sessions.find((item) => item.id === conversationKey) : null;
  const [resolvedConversationName, setResolvedConversationName] = useState("");
  useEffect(() => {
    setResolvedConversationName("");
    if (!conversationKey || session?.name) return;
    let cancelled = false;
    void getClient().listSessions(workspaceCwd).then((items) => {
      const match = items.find((item) => item.id === conversationKey);
      if (!cancelled && match?.name) setResolvedConversationName(match.name);
    }).catch(() => undefined);
    return () => { cancelled = true; };
  }, [conversationKey, session?.name, workspaceCwd]);
  const conversationLabel = conversationKey
    ? session?.name || resolvedConversationName || getSessionName(workspaceCwd, conversationKey) || conversationKey.slice(0, 8)
    : t("files.newConversationTarget");
  const workspaceRoot = `/workspace/${encodeURIComponent(workspaceCwd)}`;
  // Only rebuild a target when the Files URL explicitly overrides it. Otherwise
  // return to the saved source research verbatim so its search (for example a
  // focused block) survives the round trip.
  const conversationHref = targetsNewConversation
    ? `${workspaceRoot}/new`
    : querySessionId
      ? `${workspaceRoot}/session/${encodeURIComponent(querySessionId)}`
      : researchReturn.to;
  const backState = targetsNewConversation
    ? { workspaceReferenceSource: referenceScope }
    : querySessionId || researchReturn.sessionId
      ? undefined
      : { ...researchReturn.state, workspaceReferenceSource: referenceScope };

  return (
    <WorkspacePage
      className="overflow-hidden"
      contentClassName="flex h-full max-w-none flex-col px-4 py-4 sm:px-6 lg:px-6 lg:py-5"
    >
      <WorkspacePageHeader
        title={t("nav.files")}
        description={t("files.pageDescription")}
        backTo={conversationHref}
        backState={backState}
      />
      <div className="mt-4 flex min-h-0 flex-1 flex-col overflow-hidden">
        <FileBrowser cwd={workspaceCwd} embedded mode="page" fileType={fileType} conversationKey={referenceScope} />
        {references.length > 0 && <div role="status" className="mt-3 flex shrink-0 flex-wrap items-center gap-3 rounded-card border border-border bg-surface-raised px-3.5 py-2.5">
          <span className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full bg-surface-2 text-muted"><Link2 size={15} /></span>
          <div className="min-w-0 flex-1">
            <div className="text-xs font-medium text-text">{t("files.pendingReferences", { count: references.length })}</div>
            <div className="truncate text-[11px] text-muted">{t("files.referenceTarget", { conversation: conversationLabel })}</div>
          </div>
          <button type="button" onClick={() => clearWorkspaceReferences(workspaceCwd, referenceScope)} className="inline-flex min-h-8 items-center gap-1.5 rounded-input px-2 text-xs text-muted hover:bg-surface-hover hover:text-error-text"><Trash2 size={13} />{t("files.clearReferences")}</button>
          <Link to={conversationHref} state={backState} className="inline-flex min-h-8 items-center gap-1.5 rounded-input bg-text px-3 text-ui-label font-medium text-bg hover:opacity-90">{t("files.returnToConversation")}<ArrowRight size={13} /></Link>
        </div>}
      </div>
    </WorkspacePage>
  );
}
