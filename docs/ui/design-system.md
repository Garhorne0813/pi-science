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
