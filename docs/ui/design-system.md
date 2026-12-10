# Pi-Science UI design system

Pi-Science uses Astryx for shared controls and interaction states. The product
theme uses cobalt for actions and slate for workspace surfaces. Conversation keeps
the main reading column and Composer aligned. The workspace uses one collapsible
Sidebar, a main workspace, and an optional Scientific Inspector.

## Theme and tokens

[piScienceTheme.ts](../../frontend/src/theme/piScienceTheme.ts) is the source of
the shared palette, typography, radii, shadows, focus, and motion. It extends the
Neutral theme from Astryx 0.7.17 and ships static CSS and a built theme descriptor.
The descriptor supplies the same theme and icon registry to the app, overlays,
and test providers. Rebuild the generated files when changing the source.

```sh
pnpm --filter frontend theme:build
pnpm --filter frontend theme:check
```

[index.css](../../frontend/src/index.css) maps Tailwind utilities and existing
product aliases to public Astryx tokens. For example, `text-accent` uses the
accent text role and `bg-accent-fill text-accent-fg` uses the solid fill and its
matching foreground. A light accent text color of `#2651dd` remains readable on
the selected tint. The primary fills `#325df5` and `#3868e0` provide 5.22:1 and
4.97:1 contrast with white. The dark canvas is `#111317`.

The HTML entry applies the persisted appearance before loading the app. The
provider and Appearance thumbnails use the same CSS color schemes. Keep the
existing layer order so Astryx defaults, scoped theme rules, and product
utilities have predictable precedence. Keep labels and visible focus for
keyboard use, and pair status colors with a label, icon, or state attribute.

Use Inter for UI and JetBrains Mono for source and measurements. Both have
system and CJK fallbacks. Use body or label typography for routine reading and
controls, and caption size for subordinate metadata. Use the existing density
utilities for panel, toolbar, and Composer geometry. Check actual touch targets
on narrow layouts.

## Desktop visual refinement (issue #337)

The desktop workbench is neutral-first and content-led. Surfaces carry the
hierarchy; brand cobalt stays on links, focus rings, selection indicators, and
semantic status. It is not the default fill for large areas.

- **Actions.** New conversation is a quiet bordered control. Send and
  stop use the high-contrast neutral pair `bg-text text-bg`; disabled send
  keeps `bg-surface-2 text-muted`. Workspace creation and Memory creation use
  the same neutral solid treatment so the main action stays unambiguous
  without turning the page blue.
- **Surfaces.** Sidebar, selected navigation rows, file-tree selection, and
  user bubbles use neutral background tokens (`surface`, `surface-selected`,
  `background-muted`). Selected rows rely on the neutral fill plus the existing
  accent indicator, not a raised shadow. Ordinary cards use a hairline border;
  only popovers, dialogs, and the Composer keep elevation.
- **Typography.** Body copy is 14px, navigation and controls are 13–14px,
  supporting metadata is 12px, tool-page titles are 20px, and the Projects
  page title is 24–28px. Keep Inter and JetBrains Mono and the existing
  `text-ui-*` utilities.
- **Density.** The shell keeps one 240px context panel with its drag and
  collapse behavior. Composer toolbar controls are 32px, the New conversation
  control is 38px (`h-new-session`), the conversation header is 40px, and the
  Inspector tab bar is 40px. Tool pages share `WorkspacePage`: 20px title,
  13px description, 16px vertical rhythm, one back link, and one toolbar row.
- **States.** Model configuration loading is a Composer notice; a failed model
  or approval read stays an error notice with a retry or Settings destination.
  The inline approval and model controls own selection, so setup notices do
  not repeat those actions. Files show a retryable error instead of an empty
  folder. Memory separates a truly empty collection from a filtered/search
  miss. Executions separates an empty history from a filtered miss and keeps
  the `Executions` term consistent with its navigation label.
- **Scope.** This refinement changes tokens, classes, and shared state
  components only. It does not add a component library, provider, rail, route,
  animation, or viewer behavior, and scientific chart and document palettes
  remain unchanged.

## Research workspace navigation (issue #340)

Research is the workspace's organizing unit, so the Sidebar is one flat
navigation column plus the research history list. New research, Research
memory, and Research tools are its destinations; Files, Executions, and search
are not Sidebar entries. New research uses the Compass icon and the shared 38px
navigation row.
Research memory uses the Brain icon, shows a pending badge, marks itself with
the accent indicator while open, and returns to the source research when
activated again. The project switcher exposes All executions so the execution
history stays reachable.

- **Files.** The conversation header's file-tree control is the main file entry.
  It stays visible on research, Memory, Executions, and future tool pages and
  toggles the Inspector tree without leaving the current route. Files remains a
  full page only for direct navigation, and its back link returns to the
  research that opened it.
- **Search.** Search lives in the command palette, not the Sidebar. Research
  history results come from the loaded session list, and the footer's
  Search older research history action loads another page without closing the
  palette while the current query re-runs.
- **Return routing.** Auxiliary pages remember the per-workspace source
  research route, including its query string. A blank `/new` entry restores its
  composer draft and workspace references; auxiliary pages never replace the
  source, so switching among them returns to the same research. If the source
  research was deleted, return falls back to the active or last research, then
  to a fresh blank entry.
- **Terminology.** User-facing copy says Research, Research history, Research
  memory, Research tools, and Executions. The shell keeps one 240px context
  panel and its drag and collapse behavior.

## Research tools hub

`/workspace/:cwd/tools` is the first-phase capability directory. It reuses the
existing Settings managers instead of copying their data, dialogs, or mutation
paths: Project Subagents, Skills, MCP connectors, and Software & environment
open inside the hub. The hub uses the wide WorkspacePage width and container
queries rather than the conversation reading width: the category rail appears
when the content container is at least 896px wide (not merely when the viewport
crosses a breakpoint), so opening the context panel and file preview together
switches to the scrollable chip row without squeezing card columns. The
overview uses one, two, or three card columns from the same container width.
The overview search filters the categories, shows the result count, and uses
`/` to focus; inside a category the manager keeps its own search and `Mod+K`
stays owned by the command palette. Category cards show the same real count, a
status hint (enabled skills, connector errors, environment binding), and a
quick action into the manager. Counts come from the managers' reads, never
from fixtures or guesses; loading and failed reads render a placeholder
instead of a fabricated number.

A bare `/tools` entry restores the category last used in that workspace; the
global hub keeps a separate preference. `?section=agents|skills|mcp|environment`
is an explicit deep link and wins over the remembered view, while
`?section=overview` is the shareable "All research tools" destination, so the
back link never bounces into the remembered category. The category view keeps a
compact breadcrumb header (back link, icon, title, status hint) and lets the
manager own its description instead of repeating the overview card as a full
cover page. Skills supports list and card views over the same inventory and
handlers; cards surface the real name, description, source, scope, dependency
count, availability state, and a disclosure with validation details and the
existing edit/delete/source actions.

The Environment category shows the built-in capability guidance and sends Web
access to the Settings dialog, keeping MCP management inside the hub.

`/tools` is the global scope for skills, MCP connectors, and shared
environments; project subagents are hidden there because they need a workspace.
The Projects masthead links to it. Settings no longer lists the four capability
tabs: old `?section=skills|mcp|capabilities|environments` links and
`openSettings` callers redirect to the matching tools route, and Settings keeps
eight sections (General, Models, Agent behavior, Research memory, Progress, Web
access, Network, Compute).

Environment inventory and `EnvironmentSettings` share the
`environmentsQuery`/`environmentBindingQuery` cache. Create, delete, and bind
invalidate or update those entries, so the rail and cards update immediately;
the summary distinguishes a bound-but-not-ready environment and failed
revisions. Managers with unsaved state register a navigation guard: MCP
confirms before leaving an edited connector form.

The Sidebar entry uses the FlaskConical icon and the same flat navigation row
as New research and Research memory. It is marked current while open and
returns to the source research on a second activation. Research tools is an
auxiliary route, so the source research, drafts, and references are preserved.
Do not add empty categories or placeholder resources; a category appears only
when an existing manager backs it. Web search, network policy, models, and
execution permissions stay in Settings.

## Choosing controls

Import public components from `@astryxdesign/core/<Component>`. Use Astryx
Button, TextInput, or TextArea where they carry the required form semantics.
Use the existing Icon and IconButton, SettingsRow, SettingsToggle,
SettingsSelectMenu, and Dialog or AnchoredDropdownMenu for their established
behavior. Preserve keyboard navigation, Escape dismissal, anchored placement,
and focus restoration when changing a trigger.

Keep native fields where browser validation or attributes are part of the
contract. Memory's capped title and search inputs and its native selects are
examples. Memory and Runs use WorkspacePage, shared control styles, and the
same surface and typography tokens for lists and details. Each page owns its
workflow and record structure.

## Scientific and document surfaces

Composer and Inspector geometry, scientific data colors, document Paper Palette,
and read-only syntax colors belong to the product. `series-1` through
`series-8` are categorical, `chart-grid` supports orientation, and
`chart-axis` draws axes and ticks. Keep existing series assignments for the same
data. Use legend labels and shape, line pattern, or markers where categories
must be distinguishable without hue. Use a monotonic-lightness sequential
scale for ordered magnitudes and a diverging scale with an explicitly labeled
center for signed differences. Existing professional viewers retain their
calibrated colormaps, units, and data mappings.

CodeViewer and Notebook's read-only preview share Highlight.js syntax styling.
CodeViewer normalizes newlines for display and maps selected offsets back to
source for copy. The display omits the phantom row after a terminal newline.
Keep the existing 20,000-character auto-detection cap and the
1,000,000-character / 20,000-line highlighting limits. Conversation's
CodeBlockFrame owns streaming, Run, and Copy behavior.

## Reviewing a change

Review Conversation, Settings, Runs, Memory, and Inspector on light and dark
desktop and a narrow touch viewport. Use the Playwright fixtures to check actual
routes, file previews, keyboard and focus, theme and locale, and Composer
container resizing. Inspect diffs before updating snapshots. Run the existing
typecheck, lint, unit, build, bundle, SSE, visual, and accessibility gates.

For Astryx upgrades, rebuild the static theme and check the public token names,
scoped CSS, focus and popover geometry, and bundle. Review the SpeechRecognition
patch under `patches/` against the new Core implementation and exercise the
existing dictation workflow before changing the patch.

### CodeBlock evaluation for issue #298

The production-mode Chromium PoC mounted the same synthetic PDB, FASTA, log,
and Python sources three times per renderer. Times include mount, layout, and
two animation frames. Heap is the page's live JavaScript heap after collection.
Cloud load varied during the run, so timings are observations and the DOM
counts are the more repeatable comparison.

| Preview | Renderer | Elements | Median render | Median live heap |
| --- | --- | ---: | ---: | ---: |
| PDB, 4.90M chars | Previous CodeViewer | 62,007 | 13.35 s | 16.4 MiB |
| | Astryx CodeBlock, plaintext | 127,117 | 8.97 s | 62.8 MiB |
| | CodeViewer | 7 | 8.14 s | 5.2 MiB |
| FASTA, 2.18M chars | Previous CodeViewer | 44,007 | 7.23 s | 15.9 MiB |
| | Astryx CodeBlock, plaintext | 90,217 | 2.87 s | 48.6 MiB |
| | CodeViewer | 7 | 3.83 s | 5.3 MiB |
| Log, 2.45M chars | Previous CodeViewer | 36,007 | 5.36 s | 12.4 MiB |
| | Astryx CodeBlock, plaintext | 73,817 | 1.41 s | 39.8 MiB |
| | CodeViewer | 7 | 2.14 s | 5.4 MiB |
| Python, 315K chars | Previous CodeViewer | 45,005 | 3.52 s | 13.8 MiB |
| | Astryx CodeBlock, Python | 18,467 | 1.06 s | 19.5 MiB |
| | CodeViewer | 36,005 | 3.23 s | 12.2 MiB |

Astryx CodeBlock's tokenizer and per-line rendering change the highlighting
and memory profile. Its native line splitting also left a bare CR inside a
numbered row in the mixed-newline fixture. Pi-Science keeps CodeViewer for
arbitrary file previews with a single text gutter and its existing highlight
policy. The browser regression covers alignment, horizontal scroll, zoom, and
selection copy. Linux Chromium was available locally. WebView2 and macOS
WebKit require their deployment environments.
