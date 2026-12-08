# Pi-Science 前端接入 Astryx 组件库技术方案

当前主题、控件选型与页面验收见 [Pi-Science UI design system](design-system.md)。

> **适用分支**：`dev`（基线提交 `300611dc`，PR #289）  
> **目标组件库**：[Astryx Design System](https://astryx.atmeta.com/components)（`@astryxdesign/core`，Meta 开源，MIT 协议，当前 Beta `v0.7.x`）  
> **前置决策**：
> 1. **解除 DeepSeek 设计规范约束**：不再强制遵循 `docs/ui/deepseek-harness-reference.md` 中的冻结视觉参数；
> 2. **交互优先**：以提升科研工作台的真实操作效率、键盘流与无障碍质量为唯一准绳；
> 3. **不考虑向后兼容**：允许升级 Tailwind CSS（v3 -> v4）、重构设计 Token、淘汰现有 5 个 `@radix-ui/*` 依赖并重建视觉回归快照基线。

---

## 1. 目标定位与架构边界

### 1.1 为什么接入 Astryx

`dev` 分支在科研领域功能上已经非常成熟，但通用 UI 基础原语层依然单薄：

- `frontend/src/components/ui/` 仅有 `Icon.tsx`、`Modal.tsx`、`controls.tsx` 3 个文件；
- `@radix-ui/*` 只零散引入了 5 个包（其中 `@radix-ui/react-tabs` 甚至未被引用），分布在 13 个文件里；
- 焦点陷阱（`Modal.tsx`、`SettingsDialog.tsx`）、可搜索下拉（`SettingsSelectMenu.tsx`）、右键避障菜单（`FileContextMenu.tsx`）、开关（`SettingsToggle.tsx`）、Toast 栈（`FeedbackProvider.tsx`）、日期筛选器（`RunsToolbar.tsx`）和表格预览（`TablePreview.tsx`）均为手搓实现，且缺少全局命令面板（`Cmd+K`）。

Astryx 原生要求 `React >= 19`、官方已在 Vite 8 (Rolldown) + Vitest 环境下验证、内置 `lucide-react` 图标与 `data-theme` 暗色模式，且具备企业级 `Table`、`CommandPalette`、`Combobox/Typeahead`、`ContextMenu`、`DateTimeInput`、`Dialog/Drawer/Toast` 与 `swizzle` 源码弹射机制，非常适合作为 Pi-Science 的**通用交互底座**。

### 1.2 核心原则：分层引入，明确边界

```mermaid
flowchart TB
  subgraph Shell["保留自研：工作台外壳与分屏引擎"]
    Layout["ProjectsLayout / RightPane / PreviewFileTreePane<br/>三栏可换边、比例持久化、懒加载边界"]
  end

  subgraph AstryxLayer["全面接入 Astryx：通用交互底座与数据面"]
    Cmd["全局 CommandPalette (Cmd+K)"]
    Overlays["Dialog / AlertDialog / Drawer / BottomSheet / Popover / Tooltip / Toast"]
    Menus["DropdownMenu / ContextMenu / Tabs + TabMenu"]
    Forms["Button / Switch / InputGroup / Typeahead·Combobox / DateTimeInput"]
    Data["Enterprise Table 套件 (排序·筛选·列宽·虚拟化) + TreeList 键盘原语"]
  end

  subgraph DomainLayer["保留自研科研内核（仅局部吸收交互能力）"]
    Chat["MentionComposer / ConversationBlocks / MarkdownViewer / AgentActivity<br/>(可局部引入 useChatDictation / ChatComposerDrawer / ChatToolCalls 交互)"]
    Science["科学可视化引擎<br/>Mol* / OpenChemLib / ECharts / Three.js / FITS / Genome / Notebook"]
  end

  Shell --> AstryxLayer
  Shell --> DomainLayer
  DomainLayer -. "外围工具栏·菜单·弹窗·Toast 复用" .-> AstryxLayer
```

| 层次 | 决策 | 说明 |
| --- | --- | --- |
| **通用交互原语 & 浮层 & 表单** | **全面替换为 Astryx** | 消除手搓焦点陷阱、坐标避障与 typeahead hack，彻底移除 `@radix-ui/*` |
| **全局命令面板 & 高密度表格** | **直接采用 Astryx** | 新增 `Cmd+K` 命令面板；升级 CSV/XLSX 预览表与 Runs 执行台账 |
| **工作台三栏分屏骨架** | **保留自研骨架** | 保留 `ProjectsLayout` / `RightPane` 的左右换边、拖拽比例与懒加载隔离，不套用 `AppShell` |
| **科研对话引擎 & 科学预览器** | **保留自研内核，局部吸收** | 保留 `MentionComposer`、`ConversationBlocks`、`MarkdownViewer`、`AgentActivity` 及科学渲染器；按需引入语音听写等单点能力 |

---

## 2. 关键技术决策（ADR）

### ADR-1：样式编译路径（源码按需编译 vs 预编译 CSS）

Astryx 基于 StyleX 编写，对外提供两种消费模式：

| 对比项 | 模式 A：源码按需编译（`@astryxdesign/build/vite`） | 模式 B：预编译 CSS 零插件消费 |
| --- | --- | --- |
| CSS 体积 | 按实际导入组件生成原子 CSS，体积最小 | 全量 `astryx.css` 未压缩约 **~292 kB**（gzip ~49.3 kB） |
| `swizzle` 支持 | 原生支持弹射组件源码并在本地编译 StyleX | 若要 `swizzle` 仍需补装 `@stylexjs/unplugin` |
| 工具链风险 | 需在 Phase 0 实测与 `vite@8.1.1` (Rolldown) + `typescript@7.0.2` (`erasableSyntaxOnly`) 的兼容性 | 零插件介入，接入风险最低 |

**决策**：
- **Phase 0 优先验证模式 A**（`@astryxdesign/build/vite` 或 `@stylexjs/unplugin`）；若与 Vite 8 / TS 7 无冲突，作为默认生产方案；
- 若出现构建器不兼容阻断，立即回退到**模式 B（预编译 CSS + 子路径按需 JS 导入）**推进业务替换，待上游插件适配后再切换，不阻塞交互升级。

### ADR-2：Tailwind CSS 升级策略（推荐同步升至 Tailwind v4）

`dev` 当前为 `tailwindcss@^3.4.19` + `postcss@^8.5.16` + `autoprefixer@^10.5.2`。

- **推荐方案（路线 A：升级 Tailwind v4 + `@tailwindcss/vite`）**
  - 既然不考虑兼容，升级到 Tailwind v4 后可直接接入 Astryx 官方提供的 `@astryxdesign/core/tailwind-theme.css` Token 桥接层，让 Tailwind 工具类（如 `bg-surface`、`text-primary`、`rounded-lg`）与 Astryx 组件共享同一套 CSS 变量；同时移除 `postcss.config.js` 与 `autoprefixer`，构建链路更轻。
- **备选方案（路线 B：暂留 Tailwind v3，通过 `@layer` 严格分层共存）**
  - 若希望第一批 PR 变更面更小，可暂留 Tailwind v3，但必须在所有样式之前声明级联层顺序，并将 `@tailwind base` 包裹在 `@layer tw-preflight` 中（见第 3.3 节）。

### ADR-3：主题与 Token 体系映射

- **明暗模式同步**：`dev` 现有的 `frontend/src/lib/ui/store.ts` 已在 `applyTheme()` 中维护 `document.documentElement.setAttribute("data-theme", ...)`，并支持 `light | dark | system` 三态监听；接入 Astryx 后，将 `useUiStore((s) => s.theme)` 直接透传给根级 `<Theme theme={piScienceTheme} mode={theme}>`，保持单一数据源。
- **品牌定制**：使用 `@astryxdesign/theme-neutral` 作为基础静态主题（避免拉入 ~18.7 kB gzip 的运行时动态主题引擎），如需微调品牌强调色或圆角，使用构建期静态主题或 `defineTheme` 生成静态产物。
- **科学专属 Token 保留**：以下领域 Token 继续独立维护在 `frontend/src/index.css`，不交由 Astryx 覆盖：
  - 数据可视化色板：`--series-1` ~ `--series-8`、`--chart-grid`、`--chart-axis`；
  - 代码与 Notebook 语法高亮：`components/code-viewer/highlight-theme.css`、`.notebook-code-preview .hljs-*`；
  - 布局几何尺寸：`--rail-width`、`--conversation-content-width`、`--conversation-composer-width`。

### ADR-4：国际化（`i18next` ↔ `InternationalizationProvider`）

- `dev` 的语言码定义在 `frontend/src/i18n/config.ts`：`en`、`zh-Hans`（以及用户选项 `"system"`）。
- 新增薄桥接组件 `AstryxLocaleBridge`，订阅 `useUiStore((s) => s.locale)` 与 `resolveEffectiveLocale()`：
  - 将 `zh-Hans` 映射为 Astryx 对应的简体中文 locale（在 Phase 0 核对 `@astryxdesign/core/locales/` 中实际产出的文件名，如 `zh-CN.generated.js` 或 `zh-Hans`）；
  - **按需动态 `import()` 对应语言包**，严禁把所有语言字典静态打包进首屏；
  - 对产品专属文案（如确认框默认按钮、日期范围提示）通过 `overrides` 注入，保持与 `frontend/src/i18n/locales/*.json` 术语统一。

### ADR-5：组件封装边界与 `swizzle` 准入规范（应对 Beta 风险）

因为 `@astryxdesign/core` 处于 Beta（`v0.7.x`），所有接入必须遵守两条边界规则：

1. **薄封装收口**：常用高频组件（`Button`、`IconButton`、`Dialog`、`AlertDialog`、`Combobox`、`ContextMenu`、`Tabs`、`Switch`、`Toast`）统一在 `frontend/src/components/ui/` 下导出，业务页面优先从 `@/components/ui` 引用，降低未来升级 API 时的全局改动面；
2. **禁止裸 `barrel` 导入**：全部采用子路径导入（如 `@astryxdesign/core/Dialog`、`@astryxdesign/core/Table`），保证 Vite 8 / Rolldown 的 tree-shaking 与路由级分包生效；
3. **克制使用 `swizzle`**：仅当以下条件同时满足时才执行 `npx @astryxdesign/cli swizzle <Component>`：
   - props、`xstyle` 和 Token 覆盖均无法满足交互需求；
   - 已在目标文件顶部注释记录弹射版本号与修改原因，便于后续 `astryx upgrade` 人工核对。

### ADR-6：包体积门禁与 Vite 分包设计

`frontend/scripts/check-bundle-budget.mjs` 强制门禁：
- 单入口 chunk：`<= 300 KB`
- 首屏总 JS：`<= 1,250 KB`
- 首屏总 JS (gzip)：`<= 400 KB`
- 严禁懒加载重型模块（`SidebarMainArea`、`FileBrowser`、`InspectorTabs`、`SettingsDialog`、`vendor-echarts`、`vendor-progress` 等）被静态拉入首屏。

**关键改造点**：`frontend/vite.config.ts` 中现有规则会把除显式排除项外的所有 `node_modules` 合并进 `vendor-common`。引入 Astryx 后，**必须对 `@astryxdesign/*` 放行自动按路由/懒加载图拆包**（类似现有对 `@radix-ui` 返回 `undefined` 的做法），否则 `Table`、`DateTimeInput`、`CommandPalette` 等重型组件会被静态卷入首屏 `vendor-common`，直接击穿 400 KB gzip 预算。

---

## 3. 根基接入配置清单

### 3.1 依赖变更

```bash
# 1. 安装 Astryx 核心依赖（建议在 package.json 锁定精确版本，避免 0.x 意外破坏）
pnpm --filter frontend add @astryxdesign/core @astryxdesign/theme-neutral @stylexjs/stylex
pnpm --filter frontend add -D @astryxdesign/cli

# 如采用源码按需编译模式（ADR-1 模式 A），额外安装：
pnpm --filter frontend add -D @astryxdesign/build

# 如采用 Tailwind v4 路线（ADR-2 路线 A），替换 Tailwind 依赖：
pnpm --filter frontend add -D tailwindcss@^4 @tailwindcss/vite
pnpm --filter frontend remove autoprefixer postcss

# 2. 初始化 Astryx CLI 与 Agent 规则文档
pnpm --filter frontend exec astryx init
```

> **Phase 1 完成后移除的旧依赖**（全量迁移完 13 个 Radix 文件后执行）：
> ```bash
> pnpm --filter frontend remove \
>   @radix-ui/react-dialog \
>   @radix-ui/react-dropdown-menu \
>   @radix-ui/react-popover \
>   @radix-ui/react-tabs \
>   @radix-ui/react-tooltip
> ```

### 3.2 `frontend/vite.config.ts` 调整方案

```ts
// 1. plugins（以 Tailwind v4 + Astryx 源码编译模式为例；若用预编译 CSS 则省略 astryxVite）
import tailwindcss from "@tailwindcss/vite";
// import { astryxVite } from "@astryxdesign/build/vite"; // Phase 0 核对实际导出名

// 2. build.rollupOptions.output.manualChunks 关键新增：
// 让 bundler 跟随组件实际引用图拆分 Astryx（防止 Table / DateTimeInput / Settings 控件被打包进首屏 vendor-common）
if (id.includes("node_modules/@astryxdesign")) return undefined;
if (id.includes("node_modules/@stylexjs")) return "vendor-stylex";
```

> 注意：如果最终采用 StyleX 编译插件，务必**仅对自身源码与 swizzle 目录启用编译**，不要对已预编译的 `node_modules/@astryxdesign` 重复跑 StyleX transform。

### 3.3 全局 CSS 级联层编排（`frontend/src/index.css`）

#### 路线 A：Tailwind v4（推荐）

```css
@layer reset, theme, base, astryx-base, astryx-theme, components, utilities;

@import "@fontsource/inter/latin-400.css";
@import "@fontsource/inter/latin-500.css";
@import "@fontsource/inter/latin-600.css";
@import "@fontsource/jetbrains-mono/latin-400.css";
@import "@fontsource/jetbrains-mono/latin-500.css";

@import "tailwindcss/theme.css" layer(theme);
@import "tailwindcss/preflight.css" layer(base);

@import "@astryxdesign/core/reset.css";
@import "@astryxdesign/core/astryx.css";
@import "@astryxdesign/theme-neutral/theme.css";
@import "@astryxdesign/core/tailwind-theme.css";

@import "tailwindcss/utilities.css" layer(utilities);

/* 仅保留 Pi-Science 领域专属样式：科学图表色板、滚动条、容器查询、流式动效 */
```

#### 路线 B：暂留 Tailwind v3（降级备选）

新增 `frontend/src/styles/layers.css` 并在 `main.tsx` **绝对最顶部**引入：

```css
/* frontend/src/styles/layers.css */
@layer reset, tw-preflight, astryx-base, astryx-theme;
```

`frontend/src/index.css` 调整为：

```css
@import "@astryxdesign/core/reset.css";
@import "@astryxdesign/core/astryx.css";
@import "@astryxdesign/theme-neutral/theme.css";

@layer tw-preflight {
  @tailwind base;
}
@tailwind components;
@tailwind utilities;
```

### 3.4 根部 Provider 嵌套顺序（`frontend/src/main.tsx`）

```tsx
<StrictMode>
  <ErrorBoundary fallback={...}>
    <Suspense fallback={<AppLoading />}>
      <AstryxAppProviders>
        {/* 内部封装顺序：
            1. <Theme theme={neutralTheme} mode={themeChoice}>
            2. <InternationalizationProvider locale={astryxLocale} messages={messages} overrides={overrides}>
            3. <LayerProvider>
        */}
        <QueryClientProvider client={queryClient}>
          <FeedbackProvider>
            <RouterProvider router={router} />
          </FeedbackProvider>
        </QueryClientProvider>
      </AstryxAppProviders>
    </Suspense>
  </ErrorBoundary>
</StrictMode>
```

### 3.5 测试与规范文件同步

1. **`frontend/src/test-setup.ts`**：
   - 已有 `matchMedia`、`ResizeObserver`、`localStorage/sessionStorage` stub；
   - Phase 0 中检查 Astryx Overlay / Popover / Table 在 `jsdom@29` 下是否依赖 `PointerEvent`、`Element.prototype.scrollIntoView`、`IntersectionObserver` 或 `CSS.supports`，缺项统一补齐到 `test-setup.ts`。
   - 为测试辅助函数补充 `<AstryxTestWrapper>`（挂载 `Theme` + `LayerProvider` + `InternationalizationProvider`），减少单测样板代码。
2. **`CLAUDE.md` 与 `docs/ui/`**：
   - 将 `CLAUDE.md` 中 `## UI design standard` 指向本文档及 Astryx 官方/CLI 规范，将 `docs/ui/deepseek-harness-reference.md` 标记为历史归档（Deprecated / Historical），避免后续 Agent 继续按 DeepSeek 参数硬编码样式。

---

## 4. 全量组件映射与改造矩阵

### 4.1 现有 Radix UI 全量退场清单（13 个文件）

| 现有文件（`dev:frontend/src/...`） | 当前 Radix 依赖 | 目标 Astryx 组件 | 交互提升点 |
| --- | --- | --- | --- |
| `components/feedback/FeedbackProvider.tsx` | `Dialog` | `AlertDialog` + `useImperativeAlertDialog` + `Toast` / `useToast` | 去掉手动 focus restore & Escape capture hack；Toast 支持悬停暂停与动作按钮 |
| `components/settings/SettingsSelectMenu.tsx` | `DropdownMenu` | `Typeahead` / `useCombobox` / `Select` | 消除 `<input>` 拦截键盘防止触发 Radix typeahead 的 hack；原生支持模糊过滤与高亮 |
| `components/conversation/ModelControlMenu.tsx` | `DropdownMenu` | `DropdownMenu` / `Combobox` | 长模型列表支持键盘检索、分组与副标题元信息 |
| `components/conversation/ApprovalModeMenu.tsx` | `DropdownMenu`, `Dialog` | `DropdownMenu` + `Dialog` | 统一快捷键、焦点回退与移动端适配 |
| `components/conversation/QuestionnaireOptionDetails.tsx` | `Popover`, `Tooltip` | `Popover` + `Tooltip` (`useTooltip`) | 统一悬停延迟策略与 `aria-describedby` |
| `components/sidebar/WorkspaceProjectSwitcher.tsx` | `DropdownMenu` | `DropdownMenu` / `Combobox` | 项目多时支持即时搜索切换 |
| `components/sidebar/WorkspaceSessionList.tsx` | `DropdownMenu` | `DropdownMenu` | 统一会话右键/更多操作菜单动效与键盘导航 |
| `components/memory/MemoryDialog.tsx` | `Dialog` | `Dialog` + `DialogHeader` | 统一标题栏、滚动容器与焦点闭环 |
| `components/memory/MemoryBrowseControls.tsx` | `Dialog` | `Dialog` / `Popover` / `Select` | 过滤条件面板更轻盈，支持桌面 Popover 与移动端 Drawer/BottomSheet |
| `components/memory/MemoryRecordCard.tsx` | `DropdownMenu` | `DropdownMenu` | 统一样式与危险操作（删除）语义色 |
| `components/settings/SkillsTab.tsx` | `DropdownMenu` | `DropdownMenu` | 统一技能操作菜单 |
| `components/settings/models/NativeModelSettings.tsx` | `DropdownMenu` | `DropdownMenu` | 统一模型服务配置操作菜单 |
| `app/routes/ProjectsPage.tsx` | `DropdownMenu` | `DropdownMenu` + `ToggleButtonGroup` | 卡片操作菜单与 Grid/List 视图切换控件统一 |
| `frontend/package.json` | `@radix-ui/react-tabs`（未使用） | 直接删除依赖 | 减少冗余依赖 |

### 4.2 手搓交互组件升级清单

| 现有文件（`dev:frontend/src/...`） | 当前痛点 | 目标 Astryx 组件 / Hook | 预期交互提升 |
| --- | --- | --- | --- |
| `components/ui/Modal.tsx` | 手写 `inert` 遍历、Tab 循环、portal 事件隔离 | 封装 Astryx `Dialog` | 彻底消除焦点逃逸 bug，原生通过 axe-core |
| `components/settings/SettingsDialog.tsx` | 独立重造一套 modal 焦点陷阱与移动端响应式逻辑 | Astryx `Dialog`（桌面）+ `Drawer`/`BottomSheet`（窄屏） | 保持懒加载 `SettingsContent`，修复嵌套弹出层 Escape 穿透 |
| `components/sidebar/FileContextMenu.tsx` | 手算 `getBoundingClientRect` 翻转、无方向键导航 | Astryx `ContextMenu` | 支持键盘上下选择、子菜单、精确碰撞避障 |
| `components/inspector/InspectorTabs.tsx` | 多标签打开时横向拥挤、滚动操作不便 | Astryx `Tabs` + `TabMenu` | 溢出标签自动折叠进下拉 `TabMenu`，支持完整 roving focus |
| `components/runs/RunsToolbar.tsx` | `<details>` + 原生 `<input type="datetime-local">` | `DateTimeInput` / `DateRangeInput` + `Popover` + `InputGroup` | 跨浏览器一致的日历+时间选择、快捷时间区间（近 1h / 24h / 7d） |
| `components/inspector/TablePreview.tsx` | 纯原生 `<table>`，大表直接截断，无排序/筛选/调列宽 | Astryx `Table` + `useTableSortable` + `useTableFiltering` + `useTableColumnResize` + `useTableRowsVirtualization` + `useTableColumnsVirtualization` | 支持大数据集虚拟滚动、单/多列排序、快速列筛选、拖拽调列宽、数值列右对齐与首列冻结 |
| `components/runs/ExecutionLedger.tsx` | 自定义列表/表格渲染，缺少列配置与批量筛选交互 | Astryx `Table` + `useTableSelection` + `useTableRowExpansion` + `useTableColumnSettings` | 可展开查看执行摘要、自定义显示列、按状态/耗时快速排序 |
| `components/settings/SettingsToggle.tsx` | `<input type="checkbox">` + CSS 模拟开关 | Astryx `Switch` | 原生 `role="switch"` 语义、标准动效与禁用态 |
| `components/ui/controls.tsx`、`components/memory/memory-ui.ts` | 仅导出零散 class string 和 `primary?: boolean` 按钮 | 统一封装 Astryx `Button` / `IconButton` / `TextInput` / `EmptyState` / `Banner` | 统一 primary/secondary/ghost/destructive 语义、loading 态与表单一致性 |
| `components/sidebar/FileBrowser.tsx` | 树节点键盘导航与焦点管理较弱 | 保留业务树结构，接入 `useTreeFocus` / `TreeList` 交互原语 | 保留 Git 状态/行统计/拖拽引用/内联重命名，补齐标准树方向键与 typeahead |

### 4.3 新增核心高价值交互：全局命令面板（`Cmd+K` / `Ctrl+K`）

新增懒加载组件 `frontend/src/components/command-palette/WorkspaceCommandPalette.tsx`，挂载在 `ProjectsLayout.tsx` 中（**动态 `import()`，不占首屏 JS 预算**）：

- **触发方式**：全局监听 `Mod+K`（焦点在代码编辑器或预览 `iframe` 内部时注意透传与防冲突，并可在 `WorkspaceRail` 顶部放置明显搜索入口按钮）；
- **组件结构**：`CommandPalette` + `CommandPaletteInput` + `CommandPaletteList` + `CommandPaletteGroup` + `CommandPaletteItem` + `CommandPaletteEmpty` + `CommandPaletteFooter`；
- **命令分组与数据源**（复用现有 TanStack Query 缓存与 Zustand Store，不额外增加轮询）：
  1. **当前工作区快捷动作**：新建对话、切换文件树、切换暗色/浅色主题、打开设置（支持直达子 Tab 如「AI 模型」「MCP」「网络」）；
  2. **工作区文件跳转**：复用工作区文件索引，回车直接在右侧 `Inspector` 打开预览，或 `Shift+Enter` 插入为对话 `#file` 引用；
  3. **会话与页面导航**：快速搜索当前项目历史会话，或一键跳转 `Conversations` / `Memory` / `Runs` / `Projects`；
  4. **项目切换**：跨项目直达其他 Workspace。

### 4.4 显式保留区（不做整套替换）

| 模块 | 保留原因 | 允许的局部借用 |
| --- | --- | --- |
| `MentionComposer.tsx` / `CompletionMenu.tsx` | 已深度定制 `@subagent` / `#file` / `/slash` 文档模型、自定义 undo/redo 与 CJK IME 锁 | 可增量接入 `useChatDictation` / `useSpeechRecognition`（语音输入）与 `ChatComposerDrawer` |
| `ConversationBlocks.tsx` / `MarkdownViewer.tsx` | 强绑定 `react-virtuoso`、流式 Markdown 预算、KaTeX、引用编号/核验、划词引用与轮次产物快照 | `ChatLayoutScrollButton` 交互模式；消息操作菜单可用 Astryx `Tooltip` / `DropdownMenu` |
| `AgentActivity.tsx` & `components/progress/` | 强绑定 Pi-Science 感知聚合、持久化进度条语义与 `generative-loaders` | 参考或局部 `swizzle` `ChatToolCalls` 的折叠与 hover 细节 |
| `ProjectsLayout.tsx` / `RightPane.tsx` | 已有左右可换边预览、按比例持久化分屏、最大化与严格懒加载隔离 | 仅升级内部弹窗、抽屉、标签页与按钮控件 |
| 科学预览器（`Mol*`/`ECharts`/`FITS`/`Genome`/`Band`/`DOS`/`Phase`/`Notebook`） | 专业领域渲染器，与通用 UI 组件库正交 | 仅外围 `PreviewPaneControls` / `PreviewZoomControls` 统一用 Astryx 控件 |

---

## 5. 分阶段实施路线与分工

所有改动按「**每批独立可构建、可测试、可回滚**」切分，并严格遵守 `CLAUDE.md` 的多 Worker 测试分工：并行 Worker 只跑改动范围的单测与 `typecheck`，视觉回归与全量门禁由集成/视觉 Worker 串行执行。

### Phase 0：工具链 POC 与 Go/No-Go 验证（0.5 – 1 天）

**目标**：在不改业务逻辑的前提下，把最可能踩坑的工具链一次验证透。

- [ ] 基于 `dev` 切出工作分支（例如 `feat/astryx-foundation`）；
- [ ] 安装 `@astryxdesign/core`、`@astryxdesign/theme-neutral`、`@stylexjs/stylex`、`@astryxdesign/cli`；
- [ ] **二选一实测并定型**：
  1. 实测 `@astryxdesign/build/vite` 在 `vite@8.1.1` + `typescript@7.0.2` (`erasableSyntaxOnly`) 下是否畅通；
  2. 实测 Tailwind v4 升级（`@tailwindcss/vite` + `tailwind-theme.css`）对现有 `index.css` 迁移成本；
- [ ] 配置 `vite.config.ts` 的 `manualChunks` 规则（放开 `@astryxdesign` 自动拆包）；
- [ ] 挂载 `<Theme>` + `<InternationalizationProvider>` + `<LayerProvider>`，并在 `Settings` 里试替换 1 个 `Switch` 与 1 个 `Dialog` 做端到端冒烟；
- [ ] 核对 `@astryxdesign/core/locales/` 的简体中文资源路径与打包体积；
- [ ] 更新 `CLAUDE.md` 的 UI 规范章节，解除 `deepseek-harness-reference.md` 强制要求。

**Go / No-Go 退出门禁**：
```bash
pnpm typecheck
pnpm lint
pnpm build
pnpm --filter frontend test:bundle        # 首屏 JS <= 1.25 MB、gzip <= 400 KB、无重型 chunk 泄漏
pnpm --filter frontend test               # 237 个单测全绿
```

### Phase 1：Overlay、菜单与表单底座统一（2 – 3 天，可按模块并行）

拆分为 3 个互不冲突的独立子批：

- **Batch 1A（弹窗与全局反馈）**：
  - 封装 `frontend/src/components/ui/Dialog.tsx`（基于 Astryx `Dialog`），替换 `Modal.tsx`、`SettingsDialog.tsx`、`MemoryDialog.tsx`、`MemoryBrowseControls.tsx`；
  - 用 Astryx `AlertDialog` + `Toast`/`useToast` 重写 `FeedbackProvider.tsx`（保持 `useFeedback()` 对外签名兼容，零改动业务调用点）。
- **Batch 1B（菜单、搜索选择与基础控件）**：
  - 用 Astryx `Combobox` / `Typeahead` 重写 `SettingsSelectMenu.tsx`；
  - 用 Astryx `ContextMenu` 重写 `FileContextMenu.tsx`；
  - 统一 `Button`、`IconButton`、`Switch`（替换 `SettingsToggle.tsx`）、`controls.tsx`、`memory-ui.ts`；
  - 替换剩余 9 处 `Radix DropdownMenu` 与 1 处 `Popover/Tooltip`（见表 4.1）。
- **Batch 1C（预览标签栏）**：
  - 用 Astryx `Tabs` + `TabMenu` 升级 `InspectorTabs.tsx`，解决多文件标签溢出体验。

**退出标准**：彻底卸载全部 5 个 `@radix-ui/*` 依赖；手搓焦点陷阱代码清零；`test:accessibility`（axe-core）通过。

### Phase 2：全局 Command Palette (`Cmd+K`)（1 – 2 天）

- [ ] 实现懒加载的 `WorkspaceCommandPalette.tsx` 与快捷键注册钩子；
- [ ] 接入项目、历史会话、工作区文件、设置分区与常用动作数据源；
- [ ] 补齐单元测试（含中文 IME 组合输入不误触发、`Shift+Enter` 插入文件引用、关闭后焦点正确回退）与 Playwright 键盘流测试。

**退出标准**：`Mod+K` 响应迅速且零增加首屏 JS 体积（验证 `test:bundle`）。

### Phase 3：高密度数据面升级（2 – 3 天）

- **Batch 3A（科学表格预览 `TablePreview.tsx`）**：
  - 接入 Astryx `Table` + 排序、列筛选、列宽拖拽、行列虚拟化（确保大 CSV/XLSX 流畅滚动，仍保持懒加载在预览 chunk 内）；
  - 保留数值列自动右对齐与等宽字体特征。
- **Batch 3B（执行台账 `RunsPage` / `RunsToolbar` / `ExecutionLedger`）**：
  - 用 `DateTimeInput` / `DateRangeInput` + `Popover` 替换 `RunsToolbar.tsx` 的 `<details>` + 原生 `datetime-local`；
  - 用 Astryx `Table`（列设置、行展开、状态排序、批量选择）升级 `ExecutionLedger.tsx`。
- **Batch 3C（文件树键盘交互 `FileBrowser.tsx`）**：
  - 在不改动 Git 状态索引、拖拽引用与内联重命名的前提下，接入 `useTreeFocus` 补齐标准方向键展开/收起/首尾跳转。

### Phase 4：对话区局部增强与视觉基线收官（1 – 2 天）

- [ ] 按需在 `ConversationComposer` 评估并引入 `useChatDictation`（语音听写按钮，浏览器不支持 `SpeechRecognition` 时自动隐藏）与 `ChatComposerDrawer`；
- [ ] 视觉 Worker 独占执行全矩阵视觉回归基线重建与人工 diff 审查：
  ```bash
  pnpm --filter frontend test:visual:update
  pnpm --filter frontend test:accessibility
  pnpm --filter frontend check:sse-budget
  ```
- [ ] 集成 Worker 串行跑完最终全量门禁。

---

## 6. 质量门禁、风险与回滚预案

### 6.1 完整验证矩阵

| 阶段 | 必跑命令 |
| --- | --- |
| 每个子批提交前 | `pnpm --filter frontend typecheck`、`pnpm --filter frontend lint`、相关 `vitest` 单测 |
| Phase 0 / 每阶段合入 `dev` 前 | `pnpm typecheck`、`pnpm lint`（含 `check:boundaries`）、`pnpm test`、`pnpm build`、`pnpm --filter frontend test:bundle` |
| Phase 1 / Phase 4 视觉与端到端收官 | `pnpm --filter frontend test:accessibility`、`pnpm --filter frontend test:visual`、`pnpm --filter frontend check:sse-budget`、`pnpm uat:conversation` |

### 6.2 主要风险与缓解措施

| 风险 | 影响 | 缓解策略 |
| --- | --- | --- |
| **Beta `0.7.x` 破坏性变更** | 升级依赖时部分 props 或子路径变动 | `package.json` 锁精确版本；高频组件经 `components/ui/` 薄封装；升级时先跑 `astryx upgrade` 并在独立分支验证 |
| **首屏体积突破 400 KB gzip** | `test:bundle` 门禁失败 | 严格子路径导入；`vite.config.ts` 放开 `@astryxdesign` 按路由拆包；`CommandPalette` / `Table` / `DateTimeInput` 仅位于懒加载 chunk；优先验证源码按需编译模式 |
| **TS 7 `erasableSyntaxOnly` 与源码编译冲突** | `typecheck` 失败 | Phase 0 第一时间实测；若源码插件或 `swizzle` 代码使用非 erasable 语法，则切回预编译模式（依赖 `skipLibCheck: true`）或修正弹射后的本地源码 |
| **`Mod+K` 与预览区/输入法/快捷键冲突** | 误触发命令面板或抢占中文输入 | 组合输入期（`event.isComposing`）禁用；处理好 `iframe-focus.ts` 的焦点边界；支持一键关闭并恢复先前焦点 |
| **单测大面积 DOM 断言失效** | 237 个单测中依赖旧 DOM 结构的用例失败 | 保留 `useFeedback()`、`Modal` props 等上层接口；优先使用无障碍角色断言（`getByRole("dialog")`、`getByRole("switch")`），同步更新受影响测试 |
| **架构边界检查误报** | `pnpm check:boundaries` 报错 | `check-boundaries.mjs` 主要约束 `apps/server` 与 `packages/contracts` 依赖环，但在前端内部也避免在 `components/ui/` 中形成循环引用 |

### 6.3 完成定义（Definition of Done）

1. `frontend/package.json` 中不再包含任何 `@radix-ui/*` 依赖，且手搓焦点陷阱（`Modal` / `SettingsDialog`）、手搓坐标右键菜单（`FileContextMenu`）与手搓搜索下拉 hack（`SettingsSelectMenu`）全部替换为 Astryx；
2. 全局 `Cmd+K` 命令面板、可排序/筛选/虚拟化 `TablePreview`、`Runs` 日历时间选择器与台账表格、`InspectorTabs` 溢出菜单均上线且中英文与暗色/浅色主题一致；
3. `pnpm typecheck`、`pnpm lint`、`pnpm test`、`pnpm build`、`test:bundle`、`test:sse-budget`、`test:accessibility`、`test:visual` 与核心 UAT 全部通过。
