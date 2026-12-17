import { createBrowserRouter } from "react-router-dom";
import { Suspense, lazy, type ReactElement } from "react";
import { ProjectsLayout } from "./layout/ProjectsLayout";
import { RoutedErrorBoundary } from "../components/ErrorBoundary";
import { setFileTreeNavigator } from "../lib/files/file-tree-navigation";
import { WorkspaceProvider } from "../lib/workspace";
import { useTranslation } from "react-i18next";

const ProjectsPage = lazy(() => import("./routes/ProjectsPage").then((m) => ({ default: m.ProjectsPage })));
const LiveSessionPage = lazy(() => import("./routes/LiveSessionPage").then((m) => ({ default: m.LiveSessionPage })));
const SettingsPage = lazy(() => import("./routes/SettingsPage").then((m) => ({ default: m.SettingsPage })));
const FilesPage = lazy(() => import("./routes/FilesPage").then((m) => ({ default: m.FilesPage })));
const RunsPage = lazy(() => import("./routes/RunsPage").then((m) => ({ default: m.RunsPage })));
const MemoryPage = lazy(() => import("./routes/MemoryPage").then((m) => ({ default: m.MemoryPage })));
const WorkbenchListPage = lazy(() => import("./routes/WorkbenchPage").then((m) => ({ default: m.WorkbenchListPage })));
const WorkbenchBoardPage = lazy(() => import("./routes/WorkbenchPage").then((m) => ({ default: m.WorkbenchBoardPage })));
const ToolsPage = lazy(() => import("./routes/ToolsPage").then((m) => ({ default: m.ToolsPage })));

function LoadingFallback() {
  const { t } = useTranslation();
  return <div style={{ padding: "2rem", color: "var(--muted)" }}>{t("common.loading")}</div>;
}
const wrap = (element: ReactElement) => <Suspense fallback={<LoadingFallback />}>{element}</Suspense>;

export const router = createBrowserRouter([
  {
    path: "/",
    element: <RoutedErrorBoundary><WorkspaceProvider><ProjectsLayout /></WorkspaceProvider></RoutedErrorBoundary>,
    children: [
      { index: true, element: wrap(<ProjectsPage />) },
      { path: "tools", element: wrap(<ToolsPage />) },
      { path: "settings", element: wrap(<SettingsPage />) },
      { path: "workspace/:cwd", element: wrap(<LiveSessionPage />) },
      { path: "workspace/:cwd/new", element: wrap(<LiveSessionPage />) },
      { path: "workspace/:cwd/session/:sessionId", element: wrap(<LiveSessionPage />) },
      { path: "workspace/:cwd/files", element: wrap(<FilesPage />) },
      { path: "workspace/:cwd/runs", element: wrap(<RunsPage />) },
      { path: "workspace/:cwd/memory", element: wrap(<MemoryPage />) },
      { path: "workspace/:cwd/tools", element: wrap(<ToolsPage />) },
      { path: "workspace/:cwd/settings", element: wrap(<SettingsPage />) },
      { path: "workspace/:cwd/workbench", element: wrap(<WorkbenchListPage />) },
      { path: "workspace/:cwd/workbench/:boardId", element: wrap(<WorkbenchBoardPage />) },
    ],
  },
]);

setFileTreeNavigator((url) => { void router.navigate(url); });
