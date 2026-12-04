# DeepSeek Harness — UI Style Reference (Deprecated / Historical)

> **Deprecated / Historical**: As specified in `docs/ui/astryx-integration-plan.md`, Pi-Science has
> lifted the mandatory DeepSeek visual parameter freeze in favor of the Astryx Design System
> (`@astryxdesign/core`) and Tailwind CSS v4. This file is preserved solely as historical
> documentation for untouched domain-specific conversation and progress geometry.

This document freezes the upstream evidence used by the frontend UI refresh.
It exists so every visual value in the Pi-Science restyle can be traced to a
source, and so values we invent are clearly marked as our own proposals.

## Upstream source

- Repository: `https://github.com/deepseek-ai/deepseek-harness`
- Branch: `master`
- Frozen commit: `47f943859bef60e4160492346772ded9b24f765a`
- License: MIT (upstream). We copy **design parameters** (colors, radii,
  spacing, motion) — not code wholesale, and never the DeepSeek logo,
  wordmark, or product copy.
- Upstream tech: React 18, Vite, CSS Modules + a global design-token sheet
  (`packages/client/ui-theme/src/styles/design-platform.css`), light/dark
  theme via `body[data-ds-dark-theme]`. We keep Tailwind + our CSS variables
  and only adopt the parameter values.

## Evidence files (as of the frozen commit)

| Upstream file | What we read from it |
|---|---|
| `packages/client/ui-theme/src/styles/design-platform.css` | Neutral (bluish) scale, DeepSeek blue scale, alias tokens (text/border/state/specific), light+dark values |
| `packages/client/ui-theme/src/styles/base.css` | Font stack, easing curve, transition durations |
| `packages/client/ui-layout/src/client/AppFrame.module.css` | Three-column layout, inspector columns |
| `packages/client/ui-sidebar/src/client/SidebarRoot.module.css` | Rail geometry (56px, 36px controls, padding 18/10), new-session button (38px, radius 12px), collapse motion 150–200ms, expanded padding/logo row/icon buttons |
| `packages/client/ui-settings-general/src/client/SettingsRoot.module.css` | Settings modal mask/panel, 188px nav rail, nav cells, header/options geometry |
| `packages/client/ui-workspace/src/client/WorkspaceBrowser.module.css` | Sidebar session-list region: section header, search capsule, list rows, scrollbar seat, bottom fade |
| `packages/client/ui-theme/src/client/AppearanceRow.module.css` | Settings section rows (padding/gap/separator) and selector cubes |
| `packages/client/ui-theme/src/styles/scrollbar.css` | Scrollbar skin (8px thumb), l1/l2 elevation rebind, quietBars contract |
| `packages/client/ui-theme/src/styles/gradient-shadow-text.css` | Shadow lv1–3, mask blur, markdown + UI type scale |
| `packages/client/ui-conversation/src/client/skeleton/ConversationRoot.module.css` | Chat content width 748px, composer width = content + 32px, 36px fade mask, tabs 13px/2px active bar |
| `packages/client/ui-conversation/src/client/skeleton/InputBar.module.css` | Composer card: radius 22px, 1px border `rgba(0,0,0,0.10)` light / `rgba(255,255,255,0.06)` dark, send button 34px circular `#4176e6` (dark `#679efe`) |
| `packages/client/ui-conversation/src/client/chat/MessageItem.module.css` | User bubble: max-width `min(525px, 82%)`, radius 22px, padding 10px 16px |
| `packages/client/ui-conversation/src/client/chat/ReasoningRow.module.css` | Borderless reasoning row, title weight 400, muted summary at 14px/24px, running sweep overlay |
| `packages/client/ui-tool/src/client/tool/components/ToolRow.module.css` | Borderless tool summary row, 2px separator dot, title + tertiary summary hierarchy at 14px/24px |
| `packages/client/ui-primitives/src/markdown/CodeBlock.module.css` | Code block radius 12px, sticky banner |
| `packages/client/ui-primitives/src/markdown/MarkdownText.module.css` | Markdown spacing (16px paragraph rhythm), link color = business blue |

## Pi-Science proposal: tool progress layer

The tool progress layer uses a 3 px rounded track, a `14px marker + 8px gap = 22px` left inset under the tool row, 11 px text, and a 500 ms reveal delay. The inset is derived from the activity row's marker slot and spacing step, not a new token. These values are a Pi-Science proposal, not an upstream citation.

| Tier | Bar | Right `%` readout | Text |
|---|---|---|---|
| determinate | yes, solid | yes | `{{scope}} · {{current}} / {{total}}{{unitSuffix}}` |
| estimated | yes, solid | no | `{{scope}} · {{current}} / {{total}}{{unitSuffix}} (estimated)` |
| percent | yes, solid | yes | `{{scope}}`, share as the producer published it |
| count | no | no | `{{scope}} · {{count}}{{unitSuffix}} · total unknown` |
| indeterminate | no | no | the producer's label, when it published one |

Three decisions belong to this proposal: an estimate is a text property, not a bar property, because at 3 px a stripe is indistinguishable from a solid line and a 60% accent fill mixed with white measures 2.25:1 on the light surface, below the 3:1 graphical minimum; byte counts are formatted in powers of 1000 with at most one decimal below ten; and a settled row keeps its last measurement frozen instead of hiding the layer — the fill switches to `--muted`, the reveal and width transitions are off, and the track is `aria-hidden` while its text still carries the numbers, so a finished step never reads as success through the bar.

## Confirmed values (have a file + selector source)

### Color — light theme

| Parameter | Value | Source |
|---|---|---|
| App base background | `#ffffff` | `--dsw-alias-bg-base` → `neutral-bluish-00` |
| Sidebar fill | `#f9fafb` | `--dsw-specific-sidebar-fill` → `bluish-50` |
| Secondary surface | `#f5f6f7` | `--dsw-specific-selector` / `--dsw-alias-bg-module-platform` → `bluish-60` |
| Hover surface | `#f1f3f5` | `--dsw-specific-sidebar-nav-item-hover` / `--dsw-alias-interactive-bg-hover-solid` → `bluish-75` |
| Selected surface | `#ebeff2` | `--dsw-specific-sidebar-nav-item-active` → `bluish-100` |
| Primary text | `#0f1115` | `--dsw-alias-label-primary` → `bluish-1000` |
| Secondary text | `#61666b` | `--dsw-alias-label-secondary` → `bluish-700` |
| Tertiary text | `#81858c` | `--dsw-alias-label-tertiary` → `bluish-600` |
| Caption text | `#adb2b8` | `--dsw-alias-label-caption` → `bluish-400` |
| Accent (business blue) | `#4176e6` | `--dsw-alias-state-business-primary` → `deepseek-500` |
| Accent hover | `#679efe` | `--dsw-alias-button-info-hover` → `deepseek-400` |
| Accent soft bg | `#e4edfd` | `--dsw-alias-state-business-tertiary` → `deepseek-100` |
| User bubble bg | `#edf3fe` | `--dsw-specific-bubble` → `deepseek-50` |
| Border l1 (hairline) | `rgba(0,0,0,0.04)` | `--dsw-alias-border-l1` |
| Border l2 (default) | `rgba(0,0,0,0.10)` | `--dsw-alias-border-l2` |
| Border l4 (strong) | `rgba(0,0,0,0.16)` | `--dsw-alias-border-l4` |
| Hover overlay | `rgba(38,49,72,0.06)` | `--dsw-alias-interactive-bg-hover` |
| Success | `#22c55e` / `#4ed17e` | `state-success-primary/secondary` → green-500/400 |
| Warning | `#f59e0b` / `#f7ad31` | `state-warn-primary/secondary` → amber-500/400 |
| Error | `#ec1313` / `#f25a5a` | `state-error-primary/secondary` → red-600/400 |
| Code block bg | `#f9fafb` | `--dsw-alias-markdown-code-block` → bluish-50 |
| Inline code bg | `#ebeff2` | `--dsw-alias-markdown-inline-code` → bluish-100 |

### Color — dark theme

| Parameter | Value | Source |
|---|---|---|
| App base background | `#151517` | `bg-base` → `bluish-950` |
| Sidebar fill | `#1b1b1c` | `specific-sidebar-fill` → `bluish-900` |
| Elevated surface (composer, menus) | `#2c2c2e` | `specific-input-major` / `button-floating-fill` → `bluish-850` |
| Selected surface | `#43454a` | `sidebar-nav-item-active` → `bluish-750` |
| Hover surface | `#353638` | `interactive-bg-hover-solid` → `bluish-800` |
| Primary text | `#f9fafb` | `label-primary` → `bluish-50` |
| Secondary text | `#cfd3d6` | `label-secondary` → `bluish-300` |
| Accent | `#679efe` | `state-business-primary` → `deepseek-400` |
| Border l1 | `rgba(255,255,255,0.06)` | `border-l1` |
| Border l2 | `rgba(255,255,255,0.12)` | `border-l2` |
| Border l4 | `rgba(255,255,255,0.20)` | `border-l4` |
| Hover overlay | `rgba(255,255,255,0.08)` | `interactive-bg-hover` |
| User bubble bg | `#2c2c2e` | `specific-bubble` → `bluish-850` |
| Code block bg | `#1b1b1c` | `markdown-code-block` → `bluish-900` |

### Geometry and motion (both themes)

| Parameter | Value | Source |
|---|---|---|
| Chat content column | `748px` | `ConversationRoot.module.css` `--dsh-chat-content-width` |
| Composer card width | content + `32px` (`780px`) | `--dsh-composer-card-max-width` |
| Composer fade mask | `36px` fixed band | `.composerSeat` gradient |
| Composer card radius | `22px` | `InputBar.module.css` `.card` |
| Composer border | `1px` l2 (thin pair) | `.card` `border` |
| User bubble max width | `min(525px, 82%)` | `MessageItem.module.css` `.userStack` |
| User bubble radius / padding | `22px` / `10px 16px` | `.bubble` |
| Send button | `34px` circle, info-fill, white glyph | `InputBar.module.css` `.primary` |
| Collapsed sidebar rail | `56px` (10px side padding, 36px controls) | `SidebarRoot.module.css` rail spec |
| New session button | height `38px`, radius `12px`, l2 border | `.newSession` |
| Code block radius | `12px` | `CodeBlock.module.css` |
| Tabs | `13px/16px` text, `2px` active bar, `36px` gap | `ConversationRoot.module.css` `.tabs` |
| Sidebar collapse motion | `150–200ms` ease-in-out | `.fading` 150ms, track 200ms |
| Easing curve | `cubic-bezier(0.4, 0, 0.2, 1)` | `base.css` `--ds-ease-in-out` |
| Transition durations | fast `100ms`, normal `200ms`, slow `300ms` | `base.css` |
| Font | system UI stack (SF/Segoe/PingFang) | `base.css` `--dsw-font-family` |

### Settings panel & rows

| Parameter | Value | Source |
|---|---|---|
| Settings modal mask | `rgba(0,0,0,0.24)` light / `rgba(0,0,0,0.50)` dark + `blur(2px)` | `SettingsRoot.module.css` `.mask` → `--dsw-alias-bg-mask-1` / `--dsw-mask-blur` |
| Settings panel | `800px` wide, `min(800px, calc(100vh - 48px))` tall, radius `24px`, bg `--dsw-alias-bg-layer-2`, `800px` replaces the figma 1080×700 | `.panel` |
| Panel shadow | lv3 `0 0 1px rgba(0,0,0,.2), 0 0 4px rgba(0,0,0,.02), 0 12px 32px rgba(0,0,0,.08)` | `.panel` → `--dsw-shadow-lv3` (`gradient-shadow-text.css`) |
| Nav rail column | `188px` wide, padding `22px 12px 0` (figma pad 12/22/12/0), column gap `18px` | `.nav` |
| Nav title | `16px/24px` weight 500, pad `0 12px` | `.navTitle` |
| Nav cell | `40px` tall, radius `12px`, pad `12px 16px 9px 12px`, inner gap `8px`, `14px/22px` weight 400 | `.navCell` |
| Nav cell selected | fill bluish-100 `#EBEFF2` (dark bluish-750 `#43454A`) | `.navCell.active` → `--dsw-specific-sidebar-nav-item-active` |
| Nav cell hover | fill bluish-75 `#F1F3F5` (dark bluish-850 `#353638`) | `.navCell:hover` → `--dsw-specific-sidebar-nav-item-hover` |
| Nav cell list gap | `4px` | `.navList` |
| Content header | `54px` tall, pad `20px 14px 8px 10px` (figma pad 10/20/14/8), close right | `.header` |
| Close button | `28×28` circle (radius `28px`) | `.close` |
| Options area | pad `0 24px 24px`, scrolls inside the panel | `.options` |
| Settings trigger (sidebar) | `34px` tall row, radius `12px`, pad `6px 10px 6px 2px`; rail variant `36×36` circle | `.trigger` / `.trigger.rail` |
| Setting row group | pad `16px 0`, column gap `8px`, hairline `border-bottom` l2 (stripped on last row) | `AppearanceRow.module.css` `.group` |
| Row title | `14px/22px` weight 400 | `.title` |
| Selector cube | `flex 1 1 180px`, pad `20px 32px`, gap `4px`, radius `16px`, `14px/22px` | `.themeCube` |
| Selected cube | fill bluish-60 `#F5F6F7` (dark bluish-800 `#353638`), border bluish-400 `#ADB2B8` | `.selected` → `--dsw-alias-bg-module-platform` / `--dsw-static-neutral-bluish-400` |

### Sidebar & session list (rail)

| Parameter | Value | Source |
|---|---|---|
| Sidebar padding | `12px` inline / `6px` vertical (`--dsh-sidebar-inline-padding: 12px`), text `14px` | `SidebarRoot.module.css` `.root` |
| Collapsed rail | `56px` wide, pad `18px 10px 6px`, `36×36` icon controls, `12px` vertical rhythm | `.root.collapsed` (figma rail spec) |
| Logo row | `60px` tall, pad `8px 4px 8px 0`, gap `8px`, mb `8px`; collapsed `36px`/mb `12px` | `.logoRow` / `.collapsed .logoRow` |
| Sidebar icon button | `28×28` circle, hover = interactive-bg-hover | `.iconButton` |
| New session button | `38px` tall, pad `8px 16px`, radius `12px`, `1px` l2 border, elevated fill, `14px/22px` weight 500 | `.newSession` |
| Session-list header | `36px` tall, radius `12px`, pad-left `4px`, gap `4px`, tertiary ink, mb `4px` | `WorkspaceBrowser.module.css` `.sectionHeader` |
| Search capsule (idle) | `28×28` circle | `.search` |
| Search capsule (expanded) | `30px` tall, radius `10px`, `1px` l2 border | `.searchExpanded` |
| Search input | `13px/18px` | `.searchInput` |
| Clear button | `24×24` circle | `.clearButton` |
| List row rhythm | `2px` between rows | `.flatList > * + *` |
| Workspace group gap | `4px` | `.groupSection + .groupSection` |
| List scroll seat | `scrollbar-gutter: stable`, `8px` bar, `2px` offset, right pad = inset(12) − bar(8) − offset(2), bottom pad `16px` | `.list` |
| Bottom fade | `24px` gradient to sidebar fill | `.fade` |
| List seat bleed | `-4px` left / `-(inset)` right so the bar sits at the sidebar edge | `.listArea` / `.regionArea` |

### Overlays, scrollbar, drag handles, type

| Parameter | Value | Source |
|---|---|---|
| Scrollbar | `8px` thumb; l1 pair on base surfaces, l2 on elevated (rebind `--dsh-scrollbar-thumb{,-hover}`); `quietBars` = transparent thumb, reservation kept | `scrollbar.css` |
| Column drag handle | `8px` hit strip centered on the column border (`margin-left: -4px`); no visible chrome for the sidebar edge | `AppFrame.module.css` `.handle` |
| Details resize pill | `12×32`, radius `10px`, floating fill, revealed on column hover/drag | `.handle[data-side='details']::after` |
| Column borders | sidebar right `1px` l1; details left `1px` l2 (dropped when collapsed) | `.sidebarCol` / `.detailsCol` |
| Frame collapse motion | grid tracks `300ms` curve `0.4,0,0.2,1`; transitions pause while dragging | `.frame` |
| UI type scale | `11/14`, `12/18`, `13/20`, `14/22`, `16/24`, `16/28`(500), `20/28`(500), `24/32`(600); markdown base `16/28` | `gradient-shadow-text.css` `--dsw-font-*` |

## Design rules to follow (设计规范)

Every future frontend UI change must follow this reference:

- Use the existing Tailwind semantic tokens (`frontend/tailwind.config.js` +
  `frontend/src/index.css`) and the migration mapping above — no ad-hoc
  hex/rgb/spacing/motion values.
- Geometry from the confirmed tables: radius scale `8/10/12/16/22`; borders
  l1 hairline / l2 default / l4 strong; session-row rhythm `2px`; new-session
  button `38px`/r12; nav cell `40px`/r12; settings panel `r24`; selector cube
  `flex 1 1 180px`/r16.
- Motion: curve `cubic-bezier(0.4, 0, 0.2, 1)` with `100/200/300ms`
  durations; honor `prefers-reduced-motion`.
- Scrollbars: `8px`-width themed thumb; elevated surfaces rebind the l2 pair;
  keep `scrollbar-gutter: stable` so revealing the bar never reflows rows.
- Type: reuse the `ui-micro/meta/caption/label/body/title` tokens instead of
  fresh font sizes; upstream equivalents are in the type-scale row above.
  `text-ui-*` may be paired with a `text-<colour>` utility inside `cn()`:
  `frontend/src/lib/ui/cn.ts:14-22` registers `ui-micro…ui-title` in
  tailwind-merge's font-size group (#234), so size and colour fall into
  different groups instead of one silently replacing the other. Before that
  registration (measured 2026-11-01) the step rows lost `text-ui-label` and
  inherited 15px; keep the registration when adding a new `ui-*` step.
- Any visual value not listed here must be added to this document with an
  upstream file + selector citation before it ships, or recorded under
  "Provisional values" as an explicit Pi-Science proposal.

## Provisional values (Pi-Science proposals, no upstream selector)

These keep our app readable without an exact upstream counterpart; a design
owner should confirm or revise them:

- V4 workspace shell: context panel default width `240px`, owned by
  `useUiStore.sidebarWidth`. The panel collapses independently of the rail, and the
  branch keeps its drag-resize with a `220px` to `420px` clamp. An existing
  saved width remains in effect; `240px` applies only without a saved value.
  Pi-Science Sidebar V4 Visual Refinement PRD v1.1 §3 updates the earlier V4
  proposal's `299px` default; no upstream selector.
- Workspace primary navigation rail width `60px` on desktop and `58px` below
  `768px`; tokens `--rail-width` and `--rail-width-mobile`. Pi-Science
  Sidebar V4 Visual Refinement PRD v1.1 §3 updates the earlier V4 proposal's
  `68px` desktop width; `768px` remains the project breakpoint.
  This supersedes the confirmed upstream `56px` collapsed-rail value for this
  surface; the upstream `56px` row stays as the frozen record.
- Rail item box `44px`, reusing the existing `--density-header` value
  (`2.75rem`), inside an `8px` horizontal desktop rail gutter. Rail active indicator: a
  `3px` bar, radius `3px`, height `26px`, `--accent` fill, offset `8px` outside
  the item's leading edge. V4 Pi-Science proposal citing PRD §4.1 "Rail 一级按钮"
  row and prototype `.rail-button` / `.rail-button[aria-current=page]::before`
  (`width:3px;height:26px;border-radius:3px;left:-8px`). The prototype box is
  `45px` inside an `8px` rail padding; this proposal takes `44px` so the rail
  math is `8 + 44 + 8 = 60px` and the box reuses `--density-header`.
- The project panel header shows one Projects link with `pi-science` at
  `18px/24px`, weight `600`, letter spacing `-0.03em`, and the project name
  below at `12px/16px` with truncation. The Rail uses a text `pi` mark;
  New conversation uses a soft accent and border instead of a solid fill.
  Pi-Science Sidebar V4 Visual Refinement PRD v1.1 §§3.1–3.5.
- Context panel tab active indicator: a `2px` `--accent` bar inset `5px` from
  each end of the tab trigger, and the tab list stops using a filled pill. V4
  Pi-Science proposal for the tab geometry, citing prototype
  `.context-tab[aria-selected=true]::after` (`left:5px;right:5px;height:2px`);
  the `2px` active bar itself reuses the confirmed conversation-tabs value from
  `ConversationRoot.module.css` `.tabs`.
- Hover/focus-expanded workspace Rail width: `220px` (Pi-Science
  interaction proposal, not an upstream measurement). The reserved rail slot
  remains `60px` desktop / `58px` mobile; at desktop widths (>=768px) the Rail
  expands as a floating layer above adjacent panes and displays each primary
  action's translated label. Hover applies only on hover-capable devices;
  visible keyboard focus also reveals labels; pointer clicks do not keep
  the overlay open after the pointer leaves. Mobile remains icon-only. Expansion
  uses `--motion-normal` / `--ease-standard` and `--shadow-pop`; reduced-motion
  preferences are honored by the shared motion override.
- Rail count badge: minimum width `17px`, height `17px`, radius `9px`,
  `--accent-fg` ink on `--accent-fill`, `text-ui-micro` type (`0.625rem`). V4
  Pi-Science proposal citing prototype `.rail-button .count`
  (`min-width:17px;height:17px;border-radius:9px`); it replaces the ad-hoc
  `text-[10px]` badge currently in `frontend/src/app/layout/ProjectsLayout.tsx`.
  `text-ui-micro` is the existing utility class at `frontend/src/index.css:43`,
  not a `--text-ui-micro` custom property, which does not exist. The prototype
  badge ink is `#e77e39`; this proposal keeps the Pi-Science `--accent-fill` /
  `--accent-fg` pair instead.
- Rail to context panel divider: `1px` l1 using `--border-faint`. V4 Pi-Science
  proposal; the branch currently ships l2 (`--border`) on this edge and this
  aligns it with the confirmed sidebar rule (upstream `AppFrame.module.css`
  `.sidebarCol`, rail right `1px` l1) and with prototype `.rail`
  (`border-right:1px solid var(--line)`).
- App `body` base font-size stays `15px` (existing); UI labels `13px`.
- Page title scale: `20–28px` sans, weight 500.
- Inspector default width `420px` (existing, unchanged).
- Scrollbar: upstream spec confirms an `8px` thumb and stable gutter; the
  existing thin border-color thumb stays as the Pi-Science implementation and
  should align to `8px`.
- Focus ring: `2px` accent at `38%` alpha (existing pattern, kept).
- Motion tokens mapped to upstream curve: fast `100ms`, normal `200ms`,
  slow `300ms`.
- Card radius token moves `14px → 12px` to match upstream code-block radius.
- Chart grid/axis colors move from warm neutrals to the bluish scale.

## Migration mapping (upstream → Pi-Science token)

| Upstream | Pi-Science CSS var |
|---|---|
| `bg-base` | `--bg` |
| `specific-sidebar-fill` | `--sidebar` |
| `bluish-60` | `--surface-2` |
| `bluish-75` | `--surface-hover`, `--surface-inset` |
| `bluish-100` | `--surface-selected` |
| `input-major` / `button-floating-fill` | `--surface-raised` |
| `label-primary` | `--text` |
| `label-secondary` | `--muted` |
| `state-business-primary` | `--accent`, `--link` |
| `state-business-tertiary` | `--accent-soft` |
| `deepseek-300` | `--accent-border` |
| `border-l1/l2/l4` | `--border-faint` / `--border` / `--border-strong` |
| `specific-bubble` | `--bubble` |
| `state-success/warn/error-*` | `--ok` / `--warn` / `--error` |
| `--dsh-chat-content-width` | `--conversation-content-width` |
| `--dsh-composer-card-max-width` | `--conversation-composer-width` |
| `.composerSeat` 36px band | `--composer-fade-height` |
| rail 56px | `--sidebar-collapsed-width` (frozen upstream record; V4 replaces this token with `--rail-width` and `--rail-width-mobile` for the workspace shell, and `--sidebar-collapsed-width` is removed by that change) |
| `--ds-ease-in-out` | `--ease-standard` |
| `--ds-transition-duration(-fast/-slow)` | `--motion-normal` / `--motion-fast` / `--motion-slow` |

## Brand and licensing boundaries

- Do not copy the DeepSeek name, whale logo, wordmark, favicon, or product
  strings into Pi-Science.
- Do not copy upstream source files wholesale; only parameter values and
  interaction patterns (collapse motion, sticky code banner) are in scope.
- Pi-Science keeps its own product name and "Pi" identity.

## Progress pattern proposal

The progress-pattern layer uses bundled MIT-licensed primitives from
[Generative Loaders](https://generativeloaders.com/docs) v0.1.1. It exposes only
allowlisted variants through `ProgressPatternCatalog.ts`; remote pages and
runtime CDN assets are never loaded. AICSS free components remain a visual
reference for agent states and may be copied only under its MIT terms; licensed
AICSS components are excluded until a commercial license is recorded. The public
AICSS React package is vendored at commit `4556a918fd8c9358d42d2b24a3866301b8ea10a2`
under `frontend/src/components/progress/aicss/`; Activity uses the MIT-licensed
`packages/react/src/orbs/Orb.tsx` component and its CSS module. Website-only and
Pro components are not copied.

The imported loader stylesheet owns only the internal animation geometry. The
application owns layout, semantic colors, typography, radii, accessibility
labels, reduced-motion behavior, and the settings contract. Current Activity
keeps its narrative text outside the loader so the animation cannot replace
meaning or affect Markdown and KaTeX rendering.

### Semantic Activity mapping

`aicss-auto` is the default pattern for Thinking, Current Activity, and Waiting.
The turn lifecycle controls whether progress is running, waiting, completed, or
failed. The narrative state independently selects the AICSS Orb geometry:

| Narrative state | Orb | Meaning |
| --- | --- | --- |
| orient | S1 | Understand the request |
| explore | S4 | Read or search local context |
| research | B2 | Search external sources |
| analyze | C4 | Analyze information |
| implementation | B4 | Edit or solve |
| compute | G1 | Run scientific computation |
| verify | C5 | Test, build, or validate |
| generate | B3 | Generate images or other outputs |
| interaction | C2 | Wait for user input |
| recover | G4 | Reconnect or restore state |
| complete | S5 | Finalize the turn |

A user-selected fixed pattern overrides this automatic mapping. Recoverable tool
errors remain in Execution Trace and do not change the lifecycle to failed.

### Activity hierarchy (Pi-Science proposal)

DeepSeek Harness uses quiet, borderless reasoning and tool rows. Pi-Science
keeps that treatment and uses a stacked hierarchy for the requested live status:

- one existing semantic progress glyph in a 32px stage;
- phase title: 20px, 1.4 line height, 500 weight, primary text;
- current task: 13px, 1.6 line height, muted text, wrapping on narrow screens;
- 6px between title and task, 8px vertical padding, no enclosing border or fill;
- completed/stopped/error status contracts to a 14px title.

Pi-Science implementation note (2026-11-01; measured against the real component
in Chromium at DPR 2, viewports 320/375/1024, both themes): inside the
conversation thread the status row is one compact line, so it keeps a 15px/1.6
500 phase title rather than the 20px
stacked-stage title above — 20px would out-weigh the 14px/15px conversation text
the row sits in, which the "quiet, borderless" treatment argues against. The row
uses the same 14px marker slot and 8px gap as the step rows, so the phase title
and every step label start on the shared x46 edge (24px gutter + 14px slot + 8px
gap). Step rows carry the 13px/18px task line (`text-ui-label`); with 8px vertical padding their
line box still clears the row minimum, which is a viewport switch rather than a
pointer/touch split: 40px below the `sm` breakpoint (`min-h-primary`) and 36px
from `sm` up (`sm:min-h-control`), both static `--density-*` values
(`frontend/src/index.css:210-211`). A touch screen 640px or wider is still 36px.

The title holds a stable phase while the subtitle updates with each tool or
plan event. Purpose comes from an explicit task description, current model
narration, or the latest in-progress plan. File names and raw tool labels stay
in Execution details. A localized phase description is used when the model
has not supplied a task description; the UI does not invent a task from a path.

### Live process disclosure

Each active turn owns one status header, including the initial thinking state.
Pending interaction controls live above the Composer, outside the virtual list. The current answer
streams outside the process panel. Intermediate prose is available in the
process panel; short prose used as the current subtitle is not repeated there.
Execution details are a separate, initially collapsed disclosure. Completion,
failure, and stop collapse the process; its status row can reopen it for review.
Manual disclosure survives phase updates and resets at the run boundary.

The existing progress pattern is the only continuous animation. No external
rotating glow, second loader, title shimmer, or tool waveform is layered over
it. Content enters with the existing normal-motion duration and easing, using
a 3px translation and opacity. Motion-off and reduced-motion disable these
effects. Existing progress settings continue to select the pattern and color.

### Conversation following

Virtuoso owns scrolling; native scroll writes are only a fallback before its
handle exists. Sending a message resumes following immediately and subsequent
list-height measurements keep the new turn pinned through token growth and
activity collapse. Scroll position changes alone never disable following:
wheel, touch, keyboard, scrollbar dragging, and history navigation supply user
intent. Scrolling upward pauses, scrolling down to the bottom resumes, and
Back to latest explicitly resumes. A pending follow frame is cancelled when
the user pauses. This avoids stale scroll events from the first answer trapping
the second turn above the viewport.

## Settings redesign (Pi-Science proposal)

The Agent Core settings refresh keeps the frozen 188px desktop / 56px mobile
rail, 40px / 36px navigation cells, semantic colors and 920px existing dialog.
It takes grouped navigation and explicit resource scope from ZCode
(`packages/ui/src/SettingsPage.tsx`, `settings/SettingsResourceGroup.tsx`),
and quiet resource rows from DeepSeek Harness SettingsRoot. No upstream code
or branding is copied.

- Navigation has three groups, 16px between groups, 12px horizontal section
  labels, and a scope footer with a wrapping workspace path.
- Content uses a 24px rhythm, 16px padded cards with 12px radii, and a 16px
  radius theme selector with a 56px abstract preview.
- Model service cards use a 40px initial tile; inventory wraps into two
  columns below 640px. Search has 40px height and a clear button.
- Context capacity is a 8px horizontal bar; it previews the configured
  compaction point, never measured session usage. Labels wrap on mobile.
- Switch geometry retains 36×20px with a 16px thumb; focus uses the existing
  2px accent ring. Muted surfaces use semantic colors without extra opacity.

### Pi-Science proposal: AI Models inventory (2026-10)

No upstream selector; this records the shipped shape of the model inventory
inside the frozen Settings panel so later changes stay inside the same budget.

- Inventory rows are `40px` tall, single line, in a real `<table>` with a
  visually hidden `<caption>` and `<th scope="col">` headers: Model, Context,
  Output, Input, Thinking. The Input column drops below the `sm` breakpoint.
- Numbers use `tabular-nums`; context and output reuse the existing
  `formatContext` abbreviations (`1M`, `131K`) instead of the long labels.
- Input capabilities render as `20px` square chips (`T` text, `I` image) with a
  translated `title`, replacing the spelled-out format list.
- Thinking levels fold to `N levels` with the level names in the `title`
  attribute, so a six-level model costs one row line instead of six words.
- Availability is exception-only: a row states `Unavailable` when the model is
  not selectable and says nothing otherwise. The previous per-row
  `Selectable · Inference not verified` label appeared on every row and never
  changed, because `inference_verified` is hardcoded `false`.
- The declared-capabilities caveat appears once, in the panel footer, next to
  the secondary `Advanced model configuration` button.
- Service headers carry a `40px` initial tile (already required above), a
  status dot with `Ready` / `Needs attention`, credential-source chips, and a
  count that reads `All N available` or `A / B available` instead of `A / B`.
- The optional endpoint row prints the provider `baseUrl` in mono with a copy
  control. Long inventories open with ten rows and a `Show remaining N`
  button instead of paging controls.
- The toolbar pairs a `40px` search field with a `40px` refresh icon control and
  the primary `Connect` button. Refresh re-reads the runtime catalog and the
  composer model query, then shows a transient notice; it never writes config.
- Connect dialog rows are `40px` and carry no leading or trailing icon: the
  service name plus a monospace id is the whole row. The custom-API entry is a
  single `40px` accent-bordered row, and subscription rows use the same height.
- A discovery row is editable in place: context window, max output, text and image input, and reasoning. Declared values prefill the inputs, and the user's edit wins over the declaration.
- A model whose provider declares no context window defaults to `1000000` tokens, and the row says the value is a default rather than a declaration. `DEFAULT_MODEL_CONTEXT_WINDOW` in the contracts package is the one source for it.
- A reasoning model exposes seven thinking levels. `xhigh` and `max` map to `high` on OpenAI-compatible endpoints through `thinkingLevelMap`, because pi hides both levels unless the map names them.
- A refresh reports whether the runtime reloaded at once or waits for the current turn, using the `runtime` field the PATCH response returns.
- Discovery carries the capabilities the provider reports (context window, max output, reasoning, vision), and a refresh rewrites them on models that already exist. Manual corrections belong in `modelOverrides`.
- Form selects left-align their value like the neighbouring inputs. The settings select menu paints at z-index `130`, above the `115` modal overlay, because a nested dialog otherwise covers its own popup.
- A discovery result is a bordered list with a `32px` summary header
  (`Found N · selected M` plus select all / clear) and `36px` rows that scroll
  inside `224px`. Every discovered model starts selected, because the
  connection exists to use its models rather than to browse them.

### Pi-Science proposal: narrow Composer submenus

Below the existing `sm` breakpoint (640 px), model/effort submenus overlap their
parent menu using a negative offset equal to the measured trigger width.
Adjacent menus cannot fit in a 375 px viewport; the previous submenu extended
past its left edge. Existing menu widths, collision padding, surfaces and
spacing stay in use. Above `sm`, the existing 4 px side offset applies.

### Pi-Science proposal: compact Composer question mode

The final accepted interaction is Composer replacement, superseding the earlier
proposal to place a separate Ask User card above a visible Composer. While a
question is pending, both expanded and collapsed modes keep the ordinary input
hidden; answering or cancelling restores it. Acceptance checks must cover this
replacement behavior rather than requiring a visible input placeholder.

Pending interactions replace the Composer in its existing seat. The ordinary
Composer stays mounted but hidden to preserve unsent text, attachments and
mentions. Structured questions share the Composer width and 22px radius, with
16px mobile / 32px desktop gutters and 8px bottom spacing. The expanded card
has one question heading, a text position indicator, a collapse control, quiet
numbered option rows (36px minimum height, 12px horizontal padding) and one
action row. Selected rows use the semantic selected surface. Short desktop
questions target 220–280px; the card is capped at min(320px, 50dvh), with only
the body scrolling. Unusually long question headings scroll within 80px. Mobile uses min(360px, 60dvh), wrapping labels and actions.
Collapsed mode is a single 40px minimum row with completion count and resume.

Descriptions appear through the option info button as a short hover/focus
tooltip (280px max width, three-line excerpt). Clicking opens a nonmodal, collision-aware detail
popover: 420px max width, 16px viewport gutters, max height min(360px, 50dvh,
available space). Markdown scrolls within it. The detail popover uses existing
popover surface/shadow tokens and does not change the question card height.
The question, review, notes and custom editors use existing 12/16px spacing.
No new animation is introduced. Escape closes details before collapsing;
cancellation is a separate labeled action. Permission controls retain their
existing allow/deny semantics within the same seat.

Blank custom drafts never clear a saved selection, multi-select answer or custom
answer. Navigation and submission apply nonempty custom drafts; an empty editor
falls back to the saved answer. An unanswered question still fails validation.
Every failed validation explicitly requests heading focus and resets body scroll,
even when the current question does not change. On question completion, Composer
focus is restored only from body, a detached node or hidden/inert content; another
visible editor or control keeps focus.

Single-select questions follow the WAI-ARIA APG radio group keyboard pattern:
Right/Down select and focus the next radio, Left/Up the previous, wrapping at
both ends. The selected radio alone has tabIndex 0, or the first radio when
none is selected; other radios have tabIndex -1. Space selects the focused
radio. The custom answer button is outside the radiogroup and its arrow cycle,
with its own Tab stop. Option detail buttons remain separately keyboard
accessible. Multi-select checkboxes keep independent Tab stops and their
existing focus-only arrow navigation; Space toggles each checkbox independently.

For single-select options, all radio buttons precede all detail buttons in DOM
order. Two aligned CSS subgrids share the same option rows: radios in the main
column and their information buttons in the existing 32px end column. Rows grow
together when labels wrap, without measuring or writing absolute positions. Tab
enters the checked radio (or first), then visits each available detail button in
option order, then the custom entry; Shift+Tab reverses that order. Details stay
visually beside their options and retain Enter/Space activation and Escape focus
return. Checkbox rows keep their existing interleaved checkbox/detail DOM order.

## Desktop usability consolidation (Pi-Science proposal)

Reuse WorkspacePage geometry (1120px, 24/28px title), 12/16px spacing,
36/40px semantic controls, 13px labels and 14px readable content. Memory
uses underline navigation and a primary create action; organization is a
separate dialog. Settings keep the existing rail width with wrapping labels.
Long forms use a sticky surface-colored save row with visible draft state.
Projects prioritize recent work and a compact inline summary over decoration.
Files use full-height row buttons, persistent actions, and explicit error states.
Confirmation dialogs share the application modal, above other dialogs (z 140/141),
with keyboard focus containment. No new palette or motion is introduced.

### Pi-Science implementation note: activity categories

Pi-Science proposal (`packages/contracts/src/tool-activity.ts`,
`frontend/src/components/conversation/activity-renderers/ActivityCategoryIcon.tsx`).
The step glyph describes the tool category, not its status, so a row cannot
claim a category through colour and a finished step cannot claim a state through
a checkmark. Every category shares one monochrome Lucide look at the existing
14px marker slot: `text-muted`, Lucide's default 2px stroke, no per-category
colour. Status keeps its own markers — the accent dot while running, `CircleX`
on failure, no marker that pretends success for an unknown status. The glyph is
`aria-hidden`; the row's text still carries the accessible name.

Reasoning is not one of those categories and stays out of the table below. A
settled reasoning row labels itself with the neutral `Brain` glyph at the same
14px `text-muted` slot, while the accent dot (streaming) and the phase duration
(ended) carry running versus finished. The checkmark rule above covers reasoning
too — no finished thinking phase claims completion with a checkmark.

| Category | Lucide glyph |
|---|---|
| read | FileText |
| search | Search |
| browse | FolderOpen |
| edit | Pencil |
| execute | Terminal |
| compute | Sigma |
| web | Globe |
| literature | BookOpen |
| generate | Sparkles |
| delegate | Bot |
| other | Wrench |

Classification priority is child session, exact lowercased tool name,
`presentation.kind` for tools the table does not name, then `other`. The kind
fallback is how an unknown MCP or extension tool still gets a sensible category,
and an exact name always wins over it so a precise mapping can refine the
server's coarser semantic. This table is the single source: the presentation
adapter reads its literature names from it instead of keeping a second copy.

Row titles follow one safety rule, owned by the same module. A title the server
stored is a fallback for events without structured data, never a replacement
for it: the client rebuilds the row from the call's own kind and the active
locale, so a search row reads 搜索 … in Chinese rather than the server's
English `Searching for …`. A shell row names, in order, the purpose the model
wrote, a stored `Running …` title, then the program it starts; a stored title
is trusted only when it already matches the `Running …` shape, because older
events can carry a whole command preview as the title. The program basename appears only when `command` is a single line of
plain text: any assignment, quoting, escape, glob, redirection, pipe,
substitution, shell keyword or wrapper (`env`, `export`, `sudo`, `xargs`, …)
falls back to the tool's own neutral name, so `Running bash` is the floor, not
`Running TOKEN=secret`. Arguments never reach the row, and `code` or `script`
bodies are never read for a program name. A read row adds the 1-based `offset` and the
requested window (`a.ts:120-159`). `limit` is what the call asked for; the tool
clamps it to the file, so the row describes the request and not a promise about
bytes returned.

Continuation content — the progress line and expanded details — shares the row
label's left baseline through `--activity-text-inset`, which is the existing
14px marker slot plus the 8px `gap-2` spacing step combined, not a new token.
Do not write a 24px padding: that measures the marker slot's edge, not the
label's.
