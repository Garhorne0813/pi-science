/** UI verification scenarios selectable with `pnpm verify:ui --scenario <name>`.
 *  `spec` is relative to frontend/tests/visual; `grep` must match the test title
 *  exactly as Playwright reports it. */

export const SCENARIOS = {
  "conversation-baseline": {
    description: "Settled conversation: user message first, tool cards and markdown, artifact strip anchored to the turn.",
    spec: "conversation.visual.spec.ts",
    grep: "conversation renders with the user message first and the artifact strip anchored to the turn",
  },
  "conversation-running": {
    description: "Running conversation: queue, send and stop controls stay inside the composer card.",
    spec: "conversation.visual.spec.ts",
    grep: "running composer keeps the queue send and stop controls inside the card",
  },
  "settings-navigation": {
    description: "Settings dialog: navigation, model facts and saved compaction across viewports, with the theme switch.",
    spec: "settings.spec.ts",
    grep: "settings navigation, model facts and saved compaction across viewports",
  },
  "mobile-sidebar-drawer": {
    description: "Mobile sidebar: the drawer stays operable, navigation closes it, and the rail remains compact.",
    spec: "sidebar.spec.ts",
    grep: "the rail is operable while the mobile drawer is open and navigating closes it",
  },
  "projects-page": {
    description: "Projects page: workspace cards and the projects toolbar render at desktop width.",
    spec: "app-shell.visual.spec.ts",
    grep: "projects page renders workspace cards",
  },
};
