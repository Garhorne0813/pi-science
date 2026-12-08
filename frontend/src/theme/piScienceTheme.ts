import { defineTheme } from "@astryxdesign/core/theme";
import { neutralTheme } from "@astryxdesign/theme-neutral/built";

export const piScienceTheme = defineTheme({
  name: "pi-science",
  extends: neutralTheme,
  typography: {
    scale: { base: 14, ratio: 1.2 },
    body: {
      family: "Inter",
      fallbacks: 'system-ui, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif',
    },
    heading: {
      family: "Inter",
      fallbacks: 'system-ui, "PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", sans-serif',
    },
    code: {
      family: "JetBrains Mono",
      fallbacks: 'ui-monospace, "SF Mono", Consolas, "Noto Sans Mono CJK SC", monospace',
    },
  },
  motion: { fast: 140, medium: 200, slow: 260, ratio: 0.75 },
  components: {
    toast: {
      base: {
        backgroundColor: "var(--color-background-popover)",
        border: "1px solid var(--color-border)",
        width: "360px",
        paddingBlock: "12px",
      },
    },
  },
  tokens: {
    "--color-background-body": ["#ffffff", "#111317"],
    "--color-background-surface": ["#f8f9fb", "#17191f"],
    "--color-background-card": ["#ffffff", "#1e2129"],
    "--color-background-popover": ["#ffffff", "#242832"],
    "--color-background-muted": ["#ebeff5", "#15171c"],
    "--color-neutral": ["#f1f4f8", "#242832"],
    "--color-overlay-hover": ["#0f172a0c", "#f1f5f914"],
    "--color-overlay-pressed": ["#0f172a18", "#f1f5f926"],
    "--color-tint-hover": ["#0f172a", "#f1f5f9"],
    "--color-text-primary": ["#0e131b", "#f3f5f8"],
    "--color-text-secondary": ["#5a6472", "#a6b0bf"],
    "--color-icon-primary": "var(--color-text-primary)",
    "--color-icon-secondary": "var(--color-text-secondary)",
    "--color-accent": ["#325df5", "#3868e0"],
    "--color-on-accent": "#ffffff",
    "--color-text-accent": ["#2651dd", "#6ea3ff"],
    "--color-icon-accent": "var(--color-text-accent)",
    "--color-accent-muted": ["#e7effe", "#253452"],
    "--focus-outline-color": "var(--color-text-accent)",
    "--focus-outline-offset": "2px",
    "--color-border": ["#0f172a17", "#f1f5f91c"],
    "--color-border-emphasized": ["#0f172a29", "#f1f5f933"],
    "--color-success": "#15803d",
    "--color-warning": "#a34b09",
    "--color-error": ["#c81e1e", "#d61010"],
    "--color-on-success": "#ffffff",
    "--color-on-warning": "#ffffff",
    "--color-on-error": "#ffffff",
    // Status text colors are for the regular workspace surfaces.
    "--color-text-success": ["#15743a", "#4ed17e"],
    "--color-text-warning": ["#a34b09", "#f7ad31"],
    "--color-text-error": ["#c81e1e", "#ff7878"],
    // Keep the light Neutral foreground and brighten dark destructive text
    // so it still clears AA when the press overlay lightens the muted fill.
    "--color-on-error-muted": ["#76000c", "#ffdad5"],
    "--color-border-error": "var(--color-text-error)",
    "--color-border-success": "var(--color-text-success)",
    "--color-border-warning": "var(--color-text-warning)",
    "--radius-inner": "0.5rem",
    "--radius-element": "0.625rem",
    "--radius-container": "0.875rem",
    "--radius-chat": "1.375rem",
    "--shadow-low":
      "0 1px 2px light-dark(rgb(14 19 27 / 4%), rgb(0 0 0 / 28%)), " +
      "0 4px 16px light-dark(rgb(14 19 27 / 4%), rgb(0 0 0 / 16%))",
    "--shadow-med":
      "0 2px 6px light-dark(rgb(14 19 27 / 6%), rgb(0 0 0 / 34%)), " +
      "0 12px 30px light-dark(rgb(14 19 27 / 7%), rgb(0 0 0 / 24%))",
    "--shadow-high":
      "0 16px 40px light-dark(rgb(14 19 27 / 13%), rgb(0 0 0 / 44%)), " +
      "0 2px 8px light-dark(rgb(14 19 27 / 6%), rgb(0 0 0 / 28%))",
    "--shadow-inset-hover": "inset 0 0 0 2px color-mix(in srgb, var(--color-text-accent) 30%, transparent)",
    "--shadow-inset-selected": "inset 0 0 0 2px color-mix(in srgb, var(--color-text-accent) 55%, transparent)",
  },
});
