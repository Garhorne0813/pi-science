import { researchToolsPath } from "../../lib/settings/settings-sections";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { CommandPalette, CommandPaletteFooter, CommandPaletteInput } from "@astryxdesign/core/CommandPalette";
import { Kbd } from "@astryxdesign/core/Kbd";
import type { SearchSource, SearchableItem } from "@astryxdesign/core/Typeahead";
import { Compass, FileText, FlaskConical, FolderOpen, Globe, MessageSquare, Moon, Plus, Settings, Sun } from "lucide-react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router-dom";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { pinnedFileInspector } from "../../lib/artifacts";
import { useUiStore } from "../../lib/ui";
import { workspaceFiles, workspaceFilesQuery } from "../../lib/workspace";
import { useFeedback } from "../feedback/feedback-context";
import { preloadSettingsContent } from "../settings/settings-loading";
import type { FileListEntry } from "../../lib/workspace/workspace-files";
import { closeSidebarOnNarrow, useNewWorkspaceConversation } from "../sidebar/workspace-navigation";

type CommandIconKind = "new" | "session" | "file" | "folder" | "settings" | "nav" | "tools" | "sun" | "moon" | "locale";

interface PaletteItemAux {
  group: string;
  keywords: string[];
  subtitle?: string;
  shortcut?: string;
  icon: CommandIconKind;
  run: () => void;
}

type PaletteCommandItem = SearchableItem<PaletteItemAux>;

const SESSION_RECOMMENDATION_LIMIT = 8;

function renderCommandIcon(kind: CommandIconKind) {
  switch (kind) {
    case "new": return <Plus size={15} className="shrink-0 text-accent" aria-hidden="true" />;
    case "session": return <MessageSquare size={15} className="shrink-0 text-muted" aria-hidden="true" />;
    case "file": return <FileText size={15} className="shrink-0 text-muted" aria-hidden="true" />;
    case "folder": return <FolderOpen size={15} className="shrink-0 text-muted" aria-hidden="true" />;
    case "settings": return <Settings size={15} className="shrink-0 text-muted" aria-hidden="true" />;
    case "sun": return <Sun size={15} className="shrink-0 text-muted" aria-hidden="true" />;
    case "moon": return <Moon size={15} className="shrink-0 text-muted" aria-hidden="true" />;
    case "locale": return <Globe size={15} className="shrink-0 text-muted" aria-hidden="true" />;
    case "nav": return <Compass size={15} className="shrink-0 text-muted" aria-hidden="true" />;
    case "tools": return <FlaskConical size={15} className="shrink-0 text-muted" aria-hidden="true" />;
  }
}

function matchesQuery(item: PaletteCommandItem, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  if (item.label.toLowerCase().includes(q)) return true;
  const aux = item.auxiliaryData;
  if (!aux) return false;
  if (aux.subtitle?.toLowerCase().includes(q)) return true;
  return aux.keywords.some((kw) => kw.toLowerCase().includes(q));
}

/** Lazy-loaded global Cmd+K / Ctrl+K command palette backed by Astryx CommandPalette. */
export function WorkspaceCommandPalette({
  isOpen,
  onOpenChange,
  cwd,
}: {
  isOpen: boolean;
  onOpenChange: (open: boolean) => void;
  cwd: string | null;
}) {
  const { t } = useTranslation();
  const { toast } = useFeedback();
  const navigate = useNavigate();
  const sessions = useRuntimeStore((state) => state.sessions);
  const runtimeCwd = useRuntimeStore((state) => state.cwd);
  const sessionsHasMore = useRuntimeStore((state) => Boolean(cwd) && state.cwd === cwd && state.sessionsHasMore);
  const sessionsLoading = useRuntimeStore((state) => Boolean(cwd) && state.cwd === cwd && state.sessionsLoading);
  const loadMoreSessions = useRuntimeStore((state) => state.loadMoreSessions);
  const newConversation = useNewWorkspaceConversation(cwd);
  const itemsByIdRef = useRef(new Map<string, PaletteCommandItem>());
  const openRequestRef = useRef(0);
  const searchGenerationRef = useRef(0);
  const searchAbortRef = useRef<AbortController | null>(null);
  const pendingCommitGenRef = useRef<number | null>(null);
  const [settledRemote, setSettledRemote] = useState<{
    cwd: string;
    query: string;
    generation: number;
    entries: FileListEntry[];
  } | null>(null);
  const settledRemoteRef = useRef(settledRemote);
  settledRemoteRef.current = settledRemote;
  const cwdRef = useRef(cwd);
  cwdRef.current = cwd;
  // Every workspace transition is a new visit: returning to a previous cwd
  // (A → B → A) must still invalidate work started in the earlier visit.
  const workspaceVisitRef = useRef(0);

  // Root directory entries are cached by the file browser; observe that cache
  // instead of reading it once inside useMemo, so add/remove/rename refreshes
  // the static file commands.
  const cachedDirectory = useQuery({ ...workspaceFilesQuery(cwd ?? "", ""), enabled: false });
  const cachedEntries = cwd ? cachedDirectory.data?.entries : undefined;

  const cancelSearch = useCallback(() => {
    searchGenerationRef.current += 1;
    searchAbortRef.current?.abort();
    searchAbortRef.current = null;
  }, []);

  useEffect(() => {
    return () => {
      workspaceVisitRef.current += 1;
      openRequestRef.current += 1;
      cancelSearch();
    };
  }, [cancelSearch]);
  useEffect(() => {
    workspaceVisitRef.current += 1;
    pendingCommitGenRef.current = null;
    cancelSearch();
    setSettledRemote(null);
  }, [cwd, cancelSearch]);
  useEffect(() => {
    if (!isOpen) {
      pendingCommitGenRef.current = null;
      cancelSearch();
      setSettledRemote(null);
    }
  }, [cancelSearch, isOpen]);

  const openFileEntry = useCallback((entry: FileListEntry) => {
    if (!cwd) return;
    // Bump before branching: revealing a directory is the newer intent, so it
    // must invalidate a file open that is still resolving.
    const requestId = openRequestRef.current + 1;
    openRequestRef.current = requestId;
    const requestCwd = cwd;
    const requestVisit = workspaceVisitRef.current;
    const isCurrentRequest = () => cwdRef.current === requestCwd && workspaceVisitRef.current === requestVisit;
    const ui = useUiStore.getState();
    if (entry.isDir) {
      ui.setFileTreeOpen(true);
      ui.setInspectorVisible(true);
      ui.revealInFileTree(cwd, entry.path);
      return;
    }
    ui.setInspectorVisible(true);
    void pinnedFileInspector(entry.path, entry.name, undefined, requestCwd)
      .then((inspector) => {
        if (!isCurrentRequest()) return;
        if (openRequestRef.current !== requestId) return;
        useUiStore.getState().openInspector(inspector);
      })
      .catch(() => {
        if (!isCurrentRequest() || openRequestRef.current !== requestId) return;
        toast(t("commandPalette.openFileFailed"), "error");
      });
  }, [cwd, t, toast]);

  const commandItems = useMemo(() => {
    const groups = {
      sessions: t("commandPalette.group.sessions"),
      files: t("commandPalette.group.files"),
      settings: t("commandPalette.group.settings"),
      navigation: t("commandPalette.group.navigation"),
    };
    const root = cwd ? `/workspace/${encodeURIComponent(cwd)}` : "";
    let newSessionItem: PaletteCommandItem | null = null;
    const sessionItems: PaletteCommandItem[] = [];
    const otherItems: PaletteCommandItem[] = [];

    // 1. Sessions group (every loaded session of this workspace is searchable;
    // the empty-query list only recommends the most recent few).
    if (cwd) {
      newSessionItem = {
        id: "session:new",
        label: t("conversation.newSession"),
        auxiliaryData: {
          group: groups.sessions,
          keywords: ["new", "research", "chat", "conversation", "session", "新建研究", "新研究", "研究", "对话", "会话"],
          icon: "new",
          run: () => newConversation(),
        },
      };
      const scopedSessions = runtimeCwd === cwd ? sessions : [];
      for (const session of scopedSessions) {
        const title = session.name === "New Session"
          ? t("conversation.newSession")
          : session.name || session.id.slice(0, 8);
        sessionItems.push({
          id: `session:${session.id}`,
          label: title,
          auxiliaryData: {
            group: groups.sessions,
            keywords: [session.id, title, "research", "session", "chat", "conversation", "研究", "对话", "会话"],
            subtitle: t("sidebar.conversations"),
            icon: "session",
            run: () => {
              navigate(`${root}/session/${encodeURIComponent(session.id)}`);
              closeSidebarOnNarrow();
            },
          },
        });
      }
    }

    // 2. Files group (browse + cached workspace entries; live search adds deep paths)
    if (cwd) {
      otherItems.push({
        id: "files:browse",
        label: t("commandPalette.browseFiles"),
        auxiliaryData: {
          group: groups.files,
          keywords: ["files", "tree", "explorer", "browse", "research files", "文件", "目录"],
          icon: "folder",
          run: () => {
            useUiStore.getState().setFileTreeOpen(true);
            useUiStore.getState().setInspectorVisible(true);
            closeSidebarOnNarrow();
          },
        },
      });
      for (const entry of (cachedEntries ?? []).filter((e) => !e.name.startsWith(".")).slice(0, 8)) {
        otherItems.push({
          id: `file:${entry.path}`,
          label: entry.name,
          auxiliaryData: {
            group: groups.files,
            keywords: [entry.path, entry.name],
            subtitle: entry.path !== entry.name ? entry.path : undefined,
            icon: entry.isDir ? "folder" : "file",
            run: () => openFileEntry(entry),
          },
        });
      }
    }

    // 3. Settings group
    const settingsTargets = [
      { id: "general", label: t("settings.general"), keywords: ["theme", "language", "appearance", "general"] },
      { id: "models", label: t("settings.models.title"), keywords: ["model", "provider", "api key", "models"] },
      { id: "agent", label: t("settings.agent.title"), keywords: ["agent", "compaction", "behavior"] },
      { id: "memory", label: t("nav.knowledge"), keywords: ["memory", "knowledge", "recall", "research memory", "研究记忆"] },
      { id: "web-search", label: t("settings.webSearch.title"), keywords: ["web", "search", "fetch"] },
    ] as const;

    for (const target of settingsTargets) {
      otherItems.push({
        id: `settings:${target.id}`,
        label: `${t("nav.settings")}: ${target.label}`,
        auxiliaryData: {
          group: groups.settings,
          keywords: [...target.keywords, "settings", "设置"],
          icon: "settings",
          run: () => {
            preloadSettingsContent();
            useUiStore.getState().openSettings(cwd, target.id);
            closeSidebarOnNarrow();
          },
        },
      });
    }

    otherItems.push(
      {
        id: "settings:theme:light",
        label: `${t("settings.appearance.label")}: ${t("settings.appearance.light")}`,
        auxiliaryData: {
          group: groups.settings,
          keywords: ["theme", "light", "appearance", "浅色", "主题"],
          icon: "sun",
          run: () => useUiStore.getState().setTheme("light"),
        },
      },
      {
        id: "settings:theme:dark",
        label: `${t("settings.appearance.label")}: ${t("settings.appearance.dark")}`,
        auxiliaryData: {
          group: groups.settings,
          keywords: ["theme", "dark", "appearance", "深色", "主题"],
          icon: "moon",
          run: () => useUiStore.getState().setTheme("dark"),
        },
      },
      {
        id: "settings:locale:en",
        label: `${t("settings.language.label")}: English`,
        auxiliaryData: {
          group: groups.settings,
          keywords: ["language", "locale", "english", "语言"],
          icon: "locale",
          run: () => useUiStore.getState().setLocale("en"),
        },
      },
      {
        id: "settings:locale:zh-Hans",
        label: `${t("settings.language.label")}: 简体中文`,
        auxiliaryData: {
          group: groups.settings,
          keywords: ["language", "locale", "chinese", "zh", "简体中文", "语言"],
          icon: "locale",
          run: () => useUiStore.getState().setLocale("zh-Hans"),
        },
      },
    );

    // 4. Navigation group
    otherItems.push(
      {
        id: "nav:tools",
        label: t("nav.tools"),
        auxiliaryData: {
          group: groups.navigation,
          keywords: ["tools", "research tools", "capabilities", "agents", "skills", "mcp", "environment", "科研工具", "能力", "技能", "连接器", "环境"],
          icon: "tools",
          run: () => {
            navigate(researchToolsPath(cwd));
            closeSidebarOnNarrow();
          },
        },
      },
      {
        id: "tool:skills",
        label: t("skills.title"),
        auxiliaryData: {
          group: groups.navigation,
          subtitle: t("nav.tools"),
          keywords: ["tools", "research tools", "skills", "技能", "能力"],
          icon: "tools",
          run: () => { navigate(researchToolsPath(cwd, "skills")); closeSidebarOnNarrow(); },
        },
      },
      {
        id: "tool:mcp",
        label: t("settings.mcp"),
        auxiliaryData: {
          group: groups.navigation,
          subtitle: t("nav.tools"),
          keywords: ["tools", "research tools", "mcp", "connector", "connectors", "连接器"],
          icon: "tools",
          run: () => { navigate(researchToolsPath(cwd, "mcp")); closeSidebarOnNarrow(); },
        },
      },
      {
        id: "tool:environment",
        label: t(cwd ? "settings.environments" : "settings.environments.title"),
        auxiliaryData: {
          group: groups.navigation,
          subtitle: t("nav.tools"),
          keywords: ["tools", "research tools", "environment", "environments", "compute", "环境", "计算"],
          icon: "tools",
          run: () => { navigate(researchToolsPath(cwd, "environment")); closeSidebarOnNarrow(); },
        },
      },
    );

    if (cwd) {
      otherItems.push(
        {
          id: "nav:workspace",
          label: t("sidebar.conversations"),
          auxiliaryData: {
            group: groups.navigation,
            keywords: ["workspace", "research", "research history", "conversations", "home", "研究", "研究记录", "对话"],
            icon: "session",
            run: () => {
              navigate(root);
              closeSidebarOnNarrow();
            },
          },
        },
        {
          id: "nav:memory",
          label: t("nav.knowledge"),
          auxiliaryData: {
            group: groups.navigation,
            keywords: ["memory", "knowledge", "research memory", "记忆", "研究记忆"],
            icon: "nav",
            run: () => {
              navigate(`${root}/memory`);
              closeSidebarOnNarrow();
            },
          },
        },
        {
          id: "tool:agents",
          label: t("settings.subagents.title"),
          auxiliaryData: {
            group: groups.navigation,
            subtitle: t("nav.tools"),
            keywords: ["tools", "research tools", "agents", "subagents", "agent", "智能体", "子智能体"],
            icon: "tools",
            run: () => { navigate(`${root}/tools?section=agents`); closeSidebarOnNarrow(); },
          },
        },
        {
          id: "nav:runs",
          label: t("runs.allExecutions"),
          auxiliaryData: {
            group: groups.navigation,
            keywords: ["runs", "executions", "research history", "运行", "执行记录"],
            icon: "nav",
            run: () => {
              navigate(`${root}/runs`);
              closeSidebarOnNarrow();
            },
          },
        },
        {
          id: "nav:files",
          label: t("nav.files"),
          auxiliaryData: {
            group: groups.navigation,
            keywords: ["files", "all files", "research files", "文件"],
            icon: "folder",
            run: () => {
              navigate(`${root}/files`);
              closeSidebarOnNarrow();
            },
          },
        },
      );
    }

    otherItems.push({
      id: "nav:projects",
      label: t("nav.projects"),
      auxiliaryData: {
        group: groups.navigation,
        keywords: ["projects", "home", "all projects", "项目"],
        icon: "nav",
        run: () => {
          navigate("/");
          closeSidebarOnNarrow();
        },
      },
    });

    return { newSessionItem, sessionItems, otherItems };
  }, [cachedEntries, cwd, navigate, newConversation, openFileEntry, runtimeCwd, sessions, t]);

  const staticCommands = useMemo<PaletteCommandItem[]>(() => {
    const items: PaletteCommandItem[] = [];
    if (commandItems.newSessionItem) items.push(commandItems.newSessionItem);
    items.push(...commandItems.sessionItems.slice(0, SESSION_RECOMMENDATION_LIMIT));
    items.push(...commandItems.otherItems);
    return items;
  }, [commandItems]);

  const buildStaticMatches = useCallback((query: string) => {
    const trimmed = query.trim();
    if (!trimmed) return staticCommands;
    const matches: PaletteCommandItem[] = [];
    const { newSessionItem, sessionItems, otherItems } = commandItems;
    if (newSessionItem && matchesQuery(newSessionItem, trimmed)) matches.push(newSessionItem);
    matches.push(...sessionItems.filter((item) => matchesQuery(item, trimmed)));
    matches.push(...otherItems.filter((item) => matchesQuery(item, trimmed)));
    return matches;
  }, [commandItems, staticCommands]);

  const registerItems = useCallback((items: PaletteCommandItem[]) => {
    const map = new Map<string, PaletteCommandItem>();
    for (const item of items) map.set(item.id, item);
    itemsByIdRef.current = map;
    return items;
  }, []);

  const mergeRemoteFileItems = useCallback((staticMatches: PaletteCommandItem[], entries: FileListEntry[]) => {
    const existingIds = new Set(staticMatches.map((item) => item.id));
    const fileItems: PaletteCommandItem[] = [];
    for (const entry of entries.slice(0, 12)) {
      const id = `file:${entry.path}`;
      if (existingIds.has(id)) continue;
      existingIds.add(id);
      fileItems.push({
        id,
        label: entry.name,
        auxiliaryData: {
          group: t("commandPalette.group.files"),
          keywords: [entry.path, entry.name],
          subtitle: entry.path,
          icon: entry.isDir ? "folder" : "file",
          run: () => openFileEntry(entry),
        },
      });
    }
    return fileItems;
  }, [openFileEntry, t]);

  const searchSource = useMemo<SearchSource<PaletteCommandItem>>(() => {
    return {
      cancel() {
        cancelSearch();
      },
      bootstrap() {
        pendingCommitGenRef.current = null;
        cancelSearch();
        return registerItems(staticCommands);
      },
      search(query) {
        const trimmed = query.trim();
        const staticMatches = buildStaticMatches(trimmed);
        if (!cwd || !trimmed) {
          pendingCommitGenRef.current = null;
          cancelSearch();
          return registerItems(staticMatches);
        }
        // Only treat `settledRemote` as an immediate commit re-run when it was
        // just produced by the latest settled remote request for this exact
        // (cwd, query). Any new user query change (including A -> B -> A) or
        // external directory refresh always cancels in-flight work and
        // revalidates fresh remote files.
        const isCommitRerun =
          settledRemote !== null &&
          pendingCommitGenRef.current === settledRemote.generation &&
          settledRemote.cwd === cwd &&
          settledRemote.query === trimmed;
        if (isCommitRerun) {
          pendingCommitGenRef.current = null;
          cancelSearch();
          const fileItems = mergeRemoteFileItems(staticMatches, settledRemote.entries);
          return registerItems(fileItems.length > 0 ? [...staticMatches, ...fileItems] : staticMatches);
        }
        pendingCommitGenRef.current = null;
        cancelSearch();
        const generation = searchGenerationRef.current;
        const requestCwd = cwd;
        const controller = new AbortController();
        searchAbortRef.current = controller;
        const isCurrent = () =>
          !controller.signal.aborted &&
          generation === searchGenerationRef.current &&
          cwdRef.current === requestCwd;
        // Astryx CommandPalette does not pass a streaming update context to
        // searchSource.search(). Return local matches synchronously so typing
        // never blocks on network latency, then publish remote file matches
        // when they add or update results for the still-active query.
        void workspaceFiles.search(requestCwd, trimmed, controller.signal).then(
          (remote) => {
            if (!isCurrent()) return;
            const trimmedRemote = remote.slice(0, 12);
            const existingIds = new Set(staticMatches.map((item) => item.id));
            const addsNewFile = trimmedRemote.some((entry) => !existingIds.has(`file:${entry.path}`));
            const prev = settledRemoteRef.current;
            const prevHadEntriesForQuery =
              prev !== null && prev.cwd === requestCwd && prev.query === trimmed && prev.entries.length > 0;
            if (!addsNewFile && !prevHadEntriesForQuery) return;
            pendingCommitGenRef.current = generation;
            setSettledRemote({ cwd: requestCwd, query: trimmed, generation, entries: trimmedRemote });
          },
          () => {
            // Best-effort remote search: local static matches are already visible.
          },
        );
        return registerItems(staticMatches);
      },
    };
  }, [buildStaticMatches, cancelSearch, cwd, mergeRemoteFileItems, registerItems, settledRemote, staticCommands]);

  return (
    <CommandPalette
      isOpen={isOpen}
      onOpenChange={onOpenChange}
      searchSource={searchSource}
      label={t("commandPalette.title")}
      emptySearchText={t("commandPalette.empty")}
      emptyBootstrapText={t("commandPalette.emptyBootstrap")}
      input={
        <CommandPaletteInput
          label={t("commandPalette.searchLabel")}
          placeholder={t("commandPalette.placeholder")}
          endContent={<Kbd keys="esc" />}
        />
      }
      footer={
        <CommandPaletteFooter>
          <span className="inline-flex items-center gap-3 text-ui-caption text-muted">
            <span className="inline-flex items-center gap-1"><Kbd keys="up" /><Kbd keys="down" /> {t("commandPalette.hintMove")}</span>
            <span className="inline-flex items-center gap-1"><Kbd keys="enter" /> {t("commandPalette.hintSelect")}</span>
            <span className="inline-flex items-center gap-1"><Kbd keys="esc" /> {t("commandPalette.hintClose")}</span>
          </span>
          {sessionsHasMore && (
            <button
              type="button"
              disabled={sessionsLoading}
              onClick={() => void loadMoreSessions().catch((error: unknown) => {
                toast(error instanceof Error ? error.message : t("sidebar.loadError"), "error");
              })}
              className="shrink-0 rounded-input px-2 py-1 text-ui-label font-medium text-link transition-colors hover:bg-surface-hover disabled:opacity-50"
            >
              {t(sessionsLoading ? "commandPalette.loadingResearch" : "commandPalette.loadMoreResearch")}
            </button>
          )}
        </CommandPaletteFooter>
      }
      renderItem={(item) => (
        <span className="flex min-w-0 flex-1 items-center gap-2.5">
          {item.auxiliaryData ? renderCommandIcon(item.auxiliaryData.icon) : null}
          <span className="min-w-0 flex-1 truncate">{item.label}</span>
          {item.auxiliaryData?.subtitle && (
            <span className="max-w-[14rem] shrink-0 truncate text-ui-caption text-muted">
              {item.auxiliaryData.subtitle}
            </span>
          )}
        </span>
      )}
      onValueChange={(value) => {
        const selected = itemsByIdRef.current.get(value);
        selected?.auxiliaryData?.run();
      }}
      className="ui-dialog"
    />
  );
}
