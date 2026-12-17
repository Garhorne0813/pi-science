# Visual regression + accessibility suite

Playwright-based screenshot baselines and an axe-core gate for the Pi-Science
frontend. All fixtures are deterministic: fixed data, fixed clock, fixed
locale/timezone, animations disabled, caret hidden.

## Requirements

- A production build: `pnpm --filter frontend build` (the suite serves `dist/`).
- A system Chrome, Chromium or Edge executable (same resolution as the UAT
  scripts). Override with `CHROME_PATH` if needed.
- No Playwright browser download is needed — install with
  `PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1` (the config always launches the system
  browser via `executablePath`).

## Commands

```bash
pnpm --filter frontend test:visual              # build + full visual matrix
pnpm --filter frontend test:visual:update       # rebuild baselines (review the diff!)
pnpm --filter frontend test:visual:typecheck    # typecheck specs, fixtures and the config
pnpm --filter frontend test:accessibility       # axe gate only (@accessibility tags)
pnpm --filter frontend check:sse-budget         # build + browser SSE lifecycle and connection budget
pnpm --filter frontend test:sse-budget          # same gate against an existing dist/ (what CI runs)
```

### Faster iteration with `ui-verify`

`pnpm verify:ui` runs one registered scenario from
`frontend/scripts/ui-verify/scenarios.mjs` through the same production build
and visual configuration, so iteration can target only the affected projects:

```bash
pnpm verify:ui --list
pnpm verify:ui --scenario conversation-baseline --project desktop-light --project mobile
pnpm --filter frontend build
node frontend/scripts/ui-verify.mjs --scenario settings-navigation --project desktop-light --project desktop-dark --no-build
```

- `--list` prints each scenario's description, spec file and exact grep, plus
  the valid project names, without building or launching Playwright.
- `--project <name>` is repeatable (`desktop-light`, `desktop-dark`,
  `desktop-lg`, `mobile`, `tablet`, `wide`); omit it to run all six projects,
  which is the default. Unknown names fail with the valid list.
- `--no-build` skips `pnpm --filter frontend build` and reuses an existing
  `frontend/dist`; it fails with a readable error when that build is missing.
- Running `playwright test` directly after a build is the fastest path once
  the build is current; keep `pnpm --filter frontend test:visual` for the final
  full-matrix gate.

The Linux quality job also runs `sidebar.spec.ts` for desktop-light, mobile
and tablet, plus the collapsed-rail screenshot across all five desktop/tablet
projects. The screenshot gate uses `--update-snapshots=none`: a missing or changed
baseline fails CI. Screenshots and diffs are uploaded as
`workspace-sidebar-interactions` before the performance suite runs. Uploads
explicitly include hidden files because Playwright writes into `.artifacts/`.

```bash
pnpm --filter frontend exec playwright test --config playwright.visual.config.ts sidebar.spec.ts --project desktop-light --project mobile --project tablet
pnpm --filter frontend exec playwright test --config playwright.visual.config.ts app-shell.visual.spec.ts --grep "collapsed context panel" --project desktop-light --project desktop-dark --project desktop-lg --project tablet --project wide --update-snapshots=none
```

The Playwright `webServer` block starts the fixture mock server
(`tests/visual/fixtures/mock-server.mjs`) for the duration of the run and
serves a fixed `/api/*` surface from `tests/visual/fixtures/data.mjs`
(including a keep-alive SSE stream). The same `playwright.visual.config.ts`
backs both `test:visual` and `test:accessibility`, so the server also runs
for the axe gate; `test:sse-budget` starts the same fixture server on its own
port (4174) rather than through Playwright's `webServer`. It never runs
persistently outside those commands.
The mock server is hardened: malformed requests get 400, handler failures get
500, and it never crashes the run; SIGTERM/SIGINT shut it down cleanly so no
zombie process keeps its port.

## Viewport / theme matrix

`playwright.visual.config.ts` defines six projects:

| Project | Viewport | Theme |
|---|---|---|
| desktop-light | 1440×1000 | light |
| desktop-dark | 1440×1000 | dark |
| desktop-lg | 1024×768 | light |
| mobile | 375×812 | light |
| tablet | 768×1024 | light |
| wide | 1920×1080 | light |

`desktop-lg` pins the 1024px boundary where the layout switches between the
mobile full-screen inspector overlay and the desktop split pane.

Dark theme is applied through the app's own persisted setting
(`pi-science.theme` localStorage), because `colorScheme` alone does not switch
the app — the theme is user-controlled and defaults to light.

## Baseline policy

- `toHaveScreenshot` uses `maxDiffPixelRatio: 0.005`, `animations: "disabled"`
  and `caret: "hide"`.
- Baselines live in Playwright's per-spec snapshot directories,
  `tests/visual/<spec>.spec.ts-snapshots/<project>/` — one directory per
  project. Every baseline update must be reviewed: a `test:visual:update` run
  with unrelated pixel drift means the fixture is not deterministic —
  investigate before committing.
- The collapsed-rail Linux baselines include the compact interaction dock. Moving
  prompts out of the virtual list removed its empty 32px footer, so the settled
  thread is anchored without that spacer; keep the full-page baselines in sync
  with intentional layout changes while retaining the screenshot threshold.
- Collapsed-rail screenshots have separate Linux and macOS baselines; keep
  platform-specific font rendering differences out of cross-platform comparisons.
- Screenshot failures produce a diff image in `tests/visual/.artifacts/`.
- A baseline that flakes (passes once, fails on a clean re-run) must be
  deleted and rebuilt rather than kept as a false green.

## Current coverage and known skips

Covered:

- Projects page, workspace landing hero, collapsed sidebar rail. The landing
  test uses a dedicated session-free cwd (`/tmp/visual-landing`) so the route
  can never auto-navigate into a conversation; it asserts the real hero copy
  and the composer.
- Settled conversation: user bubble, bash tool card, assistant markdown
  (headings, lists, tables, blockquote, inline code), code block toolbar,
  artifact strip, no horizontal overflow at 375px.
- Inspector: the sidebar file browser is actually expanded and the fixture
  file is opened from the sidebar tree (scoped to the `<aside>`), with the
  composer present.
- axe (critical/serious only) on projects, landing, conversation and the
  settings dialog. No rule ids are exempted: the palette ships WCAG AA
  accent (light `#3964fe`, dark accent-fill `#3a6de0` for white-on-fill text,
  dark text accent `#679efe`), AA-safe status text tokens
  (`--ok-text`/`--warn-text`/`--error-text` in light, bright status colors in
  dark), AA-safe status fills (`--*-fill`) for white-on-fill buttons, muted
  text, and the markdown code block scroller is keyboard-focusable. Any
  critical/serious violation fails the run.

Intentionally not covered yet (streaming/tool-state visuals belong to the
conversation UI milestone; the SSE fixture is ready to push scripted
`message.delta` / `operation.started` / `tool.updated` events):

- Mid-stream rendering (streaming text, open code fences, running tool cards).
- Tool error states, interaction/question prompts, research-loop cards.
- Inspector maximize/mobile dialog states.

Do not fake these gaps: if a scenario cannot be made deterministic, mark it
skipped with a reason instead of asserting a screenshot that can drift.

## SSE connection budget

`pnpm --filter frontend check:sse-budget` builds the production bundle, starts
the same fixture server on port 4174, and drives a system Chrome, Chromium, or
Edge through the conversation and executions routes. `test:sse-budget` is the
same check without the build step; the Linux `verify` job runs it right after
`pnpm build`, beside `test:bundle`.

It checks two visible conversation tabs, each background tab released to zero
streams before the assertions run, a first connection resumed before it opens,
the no-cursor recovery sentinel, document reload, execution stream resume, and
`/api/health`.

Each route is also held to its whole subscription set, not just the endpoint
under test: a conversation route must hold exactly one conversation stream,
and the executions route exactly one execution invalidation stream. Memory
counts refresh over REST and consume no SSE socket. Any additional stream —
the session header's executions subscription, for instance — fails the run and
names itself. The suite also checks Memory badge catch-up and historical
Research redirects to the Run history archives. Set
`CHROME_PATH` or `PI_SCIENCE_SSE_BUDGET_PORT` to override the browser executable
or port.
