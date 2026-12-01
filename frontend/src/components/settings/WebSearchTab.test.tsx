import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import i18n from "../../i18n";
import { WebSearchTab } from "./WebSearchTab";
import { SettingsDraftProvider } from "./settings-draft";

let state = { search_enabled: true, fetch_enabled: true, provider: "brave", api_keys: { brave: true } };
let writes: Record<string, unknown>[] = [];
let failSave = false;
let keySaveGate: Promise<void> | null = null;
let releaseKeySave: (() => void) | null = null;
const holdKeySaves = () => { keySaveGate = new Promise<void>((resolve) => { releaseKeySave = resolve; }); };
beforeEach(async () => {
  await i18n.changeLanguage("en");
  state = { search_enabled: true, fetch_enabled: true, provider: "brave", api_keys: { brave: true } }; writes = []; failSave = false; keySaveGate = null; releaseKeySave = null;
  vi.stubGlobal("fetch", vi.fn(async (_url, init) => {
    if (init?.method === "PUT") {
      const patch = JSON.parse(init.body); writes.push(patch);
      if (patch.api_keys && keySaveGate) await keySaveGate;
      if (failSave) return Response.json({ ok: false, error: "Reload failed" });
      state = { ...state, ...patch, api_keys: { ...state.api_keys, ...Object.fromEntries(Object.entries(patch.api_keys ?? {}).map(([name, value]) => [name, Boolean(value)])) } };
    }
    return Response.json({ ok: true, web_access: state, session_replacements: [] });
  }));
});
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });
it("saves switches without resending or exposing a configured key", async () => {
  render(<SettingsDraftProvider initialTab="web-search"><WebSearchTab /></SettingsDraftProvider>);
  const checkbox = await screen.findByRole("switch", { name: "Enable web search" });
  expect(screen.getByLabelText("API key")).toHaveAttribute("type", "password");
  expect(screen.getByLabelText("API key")).toHaveValue("");
  fireEvent.click(checkbox);
  await screen.findByText("Settings saved");
  expect(writes).toEqual([{ search_enabled: false, fetch_enabled: true, provider: "brave" }]);
});
it("replaces and removes the selected provider key", async () => {
  render(<SettingsDraftProvider initialTab="web-search"><WebSearchTab /></SettingsDraftProvider>);
  const key = await screen.findByLabelText("API key");
  fireEvent.change(key, { target: { value: "replacement-key" } });
  fireEvent.click(screen.getByRole("button", { name: "Update API key" }));
  await screen.findByText("Settings saved");
  expect(writes[0].api_keys).toEqual({ brave: "replacement-key" });
  expect(key).toHaveValue("");
  fireEvent.click(screen.getByRole("button", { name: "Remove saved key" }));
  await waitFor(() => expect(writes).toHaveLength(2));
  expect(writes[1].api_keys).toEqual({ brave: "" });
  await waitFor(() => expect(screen.queryByRole("button", { name: "Remove saved key" })).not.toBeInTheDocument());
});
it("trims a padded API key and clears the draft it submitted", async () => {
  render(<SettingsDraftProvider initialTab="web-search"><WebSearchTab /></SettingsDraftProvider>);
  const key = await screen.findByLabelText("API key");
  fireEvent.change(key, { target: { value: "  padded-key  " } });
  fireEvent.click(screen.getByRole("button", { name: "Update API key" }));
  await screen.findByText("Settings saved");
  expect(writes[0].api_keys).toEqual({ brave: "padded-key" });
  expect(key).toHaveValue("");
});
it("keeps edits available after save errors and keeps an unsaved key per provider", async () => {
  render(<SettingsDraftProvider initialTab="web-search"><WebSearchTab /></SettingsDraftProvider>);
  const key = await screen.findByLabelText("API key");
  fireEvent.change(key, { target: { value: "brave-only-key" } });
  const provider = screen.getByRole("button", { name: /^Search provider:/ });
  fireEvent.pointerDown(provider); fireEvent.click(provider);
  fireEvent.click(await screen.findByRole("menuitemradio", { name: "Exa" }));
  expect(key).toHaveValue("");
  failSave = true;
  expect(await screen.findByRole("alert")).toHaveTextContent("Reload failed");
  expect(screen.getByRole("button", { name: /^Search provider:/ })).toHaveTextContent("Exa");
  expect(screen.getByRole("button", { name: "Retry" })).toBeEnabled();
  failSave = false;
  fireEvent.pointerDown(provider); fireEvent.click(provider);
  fireEvent.click(await screen.findByRole("menuitemradio", { name: "Brave" }));
  expect(key).toHaveValue("brave-only-key");
});

it("clears only the credential draft that was submitted", async () => {
  render(<SettingsDraftProvider initialTab="web-search"><WebSearchTab /></SettingsDraftProvider>);
  const key = await screen.findByLabelText("API key");
  fireEvent.change(key, { target: { value: "first-key" } });
  holdKeySaves();
  fireEvent.click(screen.getByRole("button", { name: "Update API key" }));
  await waitFor(() => expect(writes).toHaveLength(1));
  fireEvent.change(key, { target: { value: "newer-key" } });
  releaseKeySave?.();
  await screen.findByText("Settings saved");
  expect(writes[0].api_keys).toEqual({ brave: "first-key" });
  expect(key).toHaveValue("newer-key");
});

it("offers DeepSeek with Search/Fetch guidance and saves its own API key", async () => {
  render(<SettingsDraftProvider initialTab="web-search"><WebSearchTab /></SettingsDraftProvider>);
  const provider = await screen.findByRole("button", { name: /^Search provider:/ });
  fireEvent.pointerDown(provider); fireEvent.click(provider);
  fireEvent.click(await screen.findByRole("menuitemradio", { name: "DeepSeek" }));
  expect(screen.getByText(/Uses DeepSeek Search and Fetch/)).toBeInTheDocument();
  fireEvent.change(screen.getByLabelText("API key"), { target: { value: "deepseek-fixture" } });
  fireEvent.click(screen.getByRole("button", { name: "Update API key" }));
  await screen.findByText("Settings saved");
  await waitFor(() => expect(writes).toEqual([{ api_keys: { deepseek: "deepseek-fixture" } }, { search_enabled: true, fetch_enabled: true, provider: "deepseek" }]));
  expect(screen.getByLabelText("API key")).toHaveValue("");
});

it("collapses shared provider settings only when both tools are off and keeps values", async () => {
  render(<SettingsDraftProvider initialTab="web-search"><WebSearchTab /></SettingsDraftProvider>);
  fireEvent.click(await screen.findByRole("switch", { name: "Enable web search" }));
  expect(screen.getByLabelText("API key")).toBeInTheDocument();
  fireEvent.click(screen.getByRole("switch", { name: "Enable webpage and PDF reading" }));
  expect(screen.queryByLabelText("API key")).not.toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
  expect(screen.getByRole("switch", { name: "Enable web search" })).toBeChecked();
  expect(screen.getByLabelText("API key")).toBeInTheDocument();
});
it("removes only a credential without committing unrelated switch drafts", async () => {
  render(<SettingsDraftProvider initialTab="web-search"><WebSearchTab /></SettingsDraftProvider>);
  fireEvent.click(await screen.findByRole("switch", { name: "Enable web search" }));
  fireEvent.click(screen.getByRole("button", { name: "Remove saved key" }));
  await waitFor(() => expect(writes).toEqual([{ api_keys: { brave: "" } }, { search_enabled: false, fetch_enabled: true, provider: "brave" }]));
  expect(screen.getByRole("switch", { name: "Enable web search" })).not.toBeChecked();
});
