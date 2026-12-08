import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import i18n from "@/i18n";
import { ModelControlMenu } from "./ModelControlMenu";

const model = {
  id: "test:model",
  provider: "test",
  model: "model",
  label: "Model",
  context_window: 100_000,
};

const multiModels = [
  { id: "prov1/alpha", provider: "prov1", model: "alpha", label: "Alpha" },
  { id: "prov1/beta", provider: "prov1", model: "beta", label: "Beta" },
  { id: "prov2/gamma", provider: "prov2", model: "gamma", label: "Gamma" },
];

beforeAll(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubNarrowMatchMedia(matches: boolean) {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query.includes("639") ? matches : false,
    media: query,
    onchange: null,
    addListener: () => {},
    removeListener: () => {},
    addEventListener: () => {},
    removeEventListener: () => {},
    dispatchEvent: () => false,
  }));
}

describe("ModelControlMenu", () => {
  it("does not rebuild its 10,000-model indexes on context-only rerenders", () => {
    const models = Array.from({ length: 10000 }, (_, index) => ({ ...model, id: `test/model-${index}`, model: `model-${index}` }));
    const map = vi.spyOn(models, "map");
    const props = { models, selectedModel: models[0].id, thinking: "off", thinkingLevels: ["off"], onModelChange: vi.fn(), onThinkingChange: vi.fn() };
    const { rerender } = render(<ModelControlMenu {...props} contextTokens={0} />);
    expect(map).toHaveBeenCalledTimes(2);
    map.mockClear();
    for (let index = 1; index <= 20; index++) rerender(<ModelControlMenu {...props} contextTokens={index * 100} contextPercent={index} />);
    expect(map).not.toHaveBeenCalled();
    rerender(<ModelControlMenu {...props} models={[...models, { ...model, id: "test/new" }]} />);
    map.mockRestore();
  });
  it("prompts to switch when the saved model is unavailable", () => {
    render(
      <ModelControlMenu
        models={[model]}
        selectedModel=""
        needsModelSwitch
        thinking="off"
        thinkingLevels={[]}
        onModelChange={vi.fn()}
        onThinkingChange={vi.fn()}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Select model and thinking level and view context" });
    expect(trigger).toHaveAccessibleDescription(/Switch model/);
    expect(trigger.querySelector(".lucide-cpu")).toHaveClass("text-warn-text");
  });

  it("shows context usage as a proportional ring without visible usage text", () => {
    render(
      <ModelControlMenu
        models={[model]}
        selectedModel={model.id}
        thinking="high"
        thinkingLevels={["high"]}
        contextTokens={25_000}
        contextWindow={100_000}
        contextPercent={25}
        onModelChange={vi.fn()}
        onThinkingChange={vi.fn()}
      />,
    );

    const ring = screen.getByRole("img", { name: "Context: 25.0K / 100K · 25%" });
    expect(screen.getByRole("button", { name: "Select model and thinking level and view context" })).toHaveClass("h-8", "min-h-0");
    const progress = ring.querySelectorAll("circle")[1];
    expect(progress).toHaveAttribute("stroke-dasharray", "25 100");
    expect(progress).toHaveAttribute("stroke", "var(--accent)");
    expect(screen.queryByText(/25\.0K\/100K/)).toBeNull();
  });

  it("exposes context details and uses the warning color near the compaction threshold", async () => {
    render(
      <ModelControlMenu
        models={[model]}
        selectedModel={model.id}
        thinking="high"
        thinkingLevels={["high"]}
        contextTokens={75_000}
        contextWindow={100_000}
        contextPercent={75}
        compactionEnabled
        compactionThresholdPercent={80}
        onModelChange={vi.fn()}
        onThinkingChange={vi.fn()}
      />,
    );

    const ring = screen.getByRole("img", { name: /Context: 75.0K \/ 100K · 75%/ });
    expect(ring.querySelectorAll("circle")[1]).toHaveAttribute("stroke", "var(--warn)");
    const trigger = screen.getByRole("button", { name: "Select model and thinking level and view context" });
    expect(trigger).toHaveAccessibleDescription("Model: model · Effort: High · Context: 75.0K / 100K · 75% · Auto-compaction threshold: 80% · Approaching auto-compaction threshold");
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    await screen.findByRole("menu");
    expect(screen.getByText("Context: 75.0K / 100K · 75%", { exact: true })).toBeVisible();
    expect(screen.getByText("Auto-compaction threshold: 80%", { exact: true })).toBeVisible();
  });

  it("opens a two-level menu with Model and Effort rows showing current values", async () => {
    render(
      <ModelControlMenu
        models={[model]}
        selectedModel={model.id}
        thinking="high"
        thinkingLevels={["high"]}
        onModelChange={vi.fn()}
        onThinkingChange={vi.fn()}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Select model and thinking level and view context" });
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    const menu = await screen.findByRole("menu");
    // The root menu floats above the composer card (side=top) and shows the
    // two drill-down rows with the current values and a right chevron.
    expect(menu.getAttribute("data-side")).toBe("top");
    const modelRow = screen.getByRole("menuitem", { name: /Model/ });
    const effortRow = screen.getByRole("menuitem", { name: /Effort/ });
    expect(modelRow.textContent).toContain("model");
    expect(effortRow.textContent).toContain("High");
    expect(menu.querySelectorAll(".astryx-dropdown-menu-indicator-icon").length).toBe(2);
  });

  it("groups the model list by provider, filters by search, and calls onModelChange", async () => {
    const onModelChange = vi.fn();
    render(
      <ModelControlMenu
        models={multiModels as typeof model[]}
        selectedModel="prov1/beta"
        thinking="high"
        thinkingLevels={["high"]}
        onModelChange={onModelChange}
        onThinkingChange={vi.fn()}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Select model and thinking level and view context" });
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: /Model/ }));

    const search = await screen.findByLabelText("Search models");
    // Provider group headers are rendered in first-seen order.
    await waitFor(() => {
      expect(screen.getAllByText("prov1").length).toBeGreaterThan(0);
      expect(screen.getAllByText("prov2").length).toBeGreaterThan(0);
    });
    // The selection remains a radio item while using the shared checkmark style.
    const current = screen.getByRole("menuitemradio", { name: "beta" });
    expect(current).toHaveAttribute("aria-checked", "true");
    expect(current).toHaveClass("bg-accent-soft", "[&_.astryx-dropdown-menu-radio]:hidden");
    expect(current.querySelector(".lucide-check")).not.toBeNull();
    const other = screen.getByRole("menuitemradio", { name: "alpha" });
    expect(other).toHaveAttribute("aria-checked", "false");
    expect(other.querySelector(".lucide-check")).toBeNull();

    // Search narrows the list across providers.
    fireEvent.change(search, { target: { value: "gamma" } });
    expect(screen.getByRole("menuitemradio", { name: "gamma" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitemradio", { name: "alpha" })).toBeNull();
    fireEvent.click(screen.getByRole("menuitemradio", { name: "gamma" }));
    expect(onModelChange).toHaveBeenCalledWith("prov2/gamma");
  });

  it.each([false, true])("keeps long model names readable and selectable in %s narrow mode", async (narrow) => {
    stubNarrowMatchMedia(narrow);
    const longName = "very-long-model-identifier-with-many-segments-and-a-suffix-that-needs-to-wrap";
    const longModel = { ...model, id: `test/${longName}`, model: longName };
    const onModelChange = vi.fn();
    render(<ModelControlMenu models={[longModel]} selectedModel={longModel.id} thinking="high" thinkingLevels={["high"]} onModelChange={onModelChange} onThinkingChange={vi.fn()} />);
    const trigger = screen.getByRole("button", { name: "Select model and thinking level and view context" });
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: /Model/ }));

    const item = await screen.findByRole("menuitemradio", { name: longName });
    expect(item).toHaveAttribute("aria-checked", "true");
    expect(item.querySelector(".lucide-check")).not.toBeNull();
    expect(screen.getByText(longName, { selector: ".whitespace-normal" })).toHaveClass("[overflow-wrap:anywhere]");
    fireEvent.click(item);
    expect(onModelChange).toHaveBeenCalledWith(longModel.id);
  });

  it("opens the Effort submenu and calls onThinkingChange with the picked level", async () => {
    const onThinkingChange = vi.fn();
    render(
      <ModelControlMenu
        models={[model]}
        selectedModel={model.id}
        thinking="low"
        thinkingLevels={["low", "high"]}
        onModelChange={vi.fn()}
        onThinkingChange={onThinkingChange}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Select model and thinking level and view context" });
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: /Effort/ }));
    const high = await screen.findByRole("menuitemradio", { name: "High" });
    const low = screen.getByRole("menuitemradio", { name: "Low" });
    expect(low).toHaveAttribute("aria-checked", "true");
    expect(low).toHaveClass("bg-accent-soft", "[&_.astryx-dropdown-menu-radio]:hidden");
    expect(low.querySelector(".lucide-check")).not.toBeNull();
    expect(high).toHaveAttribute("aria-checked", "false");
    expect(high.querySelector(".lucide-check")).toBeNull();
    fireEvent.click(high);
    expect(onThinkingChange).toHaveBeenCalledWith("high");
  });

  it("bounds a 10,000-model catalog, pages without closing, and reaches its last model by search", async () => {
    const models = Array.from({ length: 10000 }, (_, index) => ({ id: `provider-${index % 100}/model-${index}`, provider: `provider-${index % 100}`, model: `model-${index}`, label: `Model ${index}` }));
    const onModelChange = vi.fn();
    render(<ModelControlMenu models={models} selectedModel={models[0].id} thinking="off" thinkingLevels={["off"]} onModelChange={onModelChange} onThinkingChange={vi.fn()} />);
    const trigger = screen.getByRole("button", { name: "Select model and thinking level and view context" });
    fireEvent.pointerDown(trigger); fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: /Model/ }));
    expect(await screen.findAllByRole("menuitemradio")).toHaveLength(50);
    fireEvent.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() => expect(screen.getByRole("menuitemradio", { name: "model-50" })).toBeInTheDocument());
    expect(screen.getAllByRole("menuitemradio")).toHaveLength(50);
    fireEvent.change(screen.getByLabelText("Search models"), { target: { value: "model-9999" } });
    await waitFor(() => expect(screen.getAllByRole("menuitemradio")).toHaveLength(1));
    fireEvent.click(screen.getByRole("menuitemradio", { name: "model-9999" }));
    expect(onModelChange).toHaveBeenCalledWith(models[9999].id);
  });

  it("mounts the model submenu inside Astryx's viewport-capped flyout surface", async () => {
    const many = Array.from({ length: 30 }, (_, index) => ({ id: `p/m${index}`, provider: "p", model: `m${index}`, label: `M${index}` }));
    render(
      <ModelControlMenu
        models={many as typeof model[]}
        selectedModel="p/m0"
        thinking="high"
        thinkingLevels={["high"]}
        onModelChange={vi.fn()}
        onThinkingChange={vi.fn()}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Select model and thinking level and view context" });
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: /Model/ }));
    await waitFor(() => expect(screen.getAllByRole("menu").length).toBeGreaterThan(1));
    const submenu = screen.getAllByRole("menu").at(-1)!;
    const frame = submenu.closest('[data-astryx-submenu-regions="flyout"]');
    expect(frame).not.toBeNull();
    expect(frame?.closest("[popover]")).not.toBeNull();
  });

  it("switches to an in-menu model list on narrow screens", async () => {
    stubNarrowMatchMedia(true);
    render(
      <ModelControlMenu
        models={multiModels as typeof model[]}
        selectedModel="prov1/beta"
        thinking="high"
        thinkingLevels={["high"]}
        onModelChange={vi.fn()}
        onThinkingChange={vi.fn()}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Select model and thinking level and view context" });
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("menuitem", { name: /Model/ }));
    // The narrow menu drills in inside the same popover (a `view` surface, not a second flyout popover).
    const search = await screen.findByLabelText("Search models");
    expect(search).toBeInTheDocument();
    expect(search.closest('[data-astryx-submenu-regions="view"]')).not.toBeNull();
    expect(screen.getAllByRole("menuitemradio")).toHaveLength(3);
    expect(screen.getByRole("menuitem", { name: "Back" })).toBeInTheDocument();
  });

  it("returns to the two rows on narrow screens without closing the menu", async () => {
    stubNarrowMatchMedia(true);
    render(
      <ModelControlMenu
        models={[model]}
        selectedModel={model.id}
        thinking="high"
        thinkingLevels={["high"]}
        onModelChange={vi.fn()}
        onThinkingChange={vi.fn()}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Select model and thinking level and view context" });
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("menuitem", { name: /Model/ }));
    fireEvent.click(await screen.findByRole("menuitem", { name: "Back" }));
    expect(screen.queryByLabelText("Search models")).toBeNull();
    expect(screen.getByRole("menuitem", { name: /Model/ })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: /Effort/ })).toBeInTheDocument();
    expect(screen.getAllByRole("menu")).toHaveLength(1);
  });

  it("selects a model from the narrow list and closes the menu", async () => {
    stubNarrowMatchMedia(true);
    const onModelChange = vi.fn();
    render(
      <ModelControlMenu
        models={multiModels as typeof model[]}
        selectedModel="prov1/beta"
        thinking="high"
        thinkingLevels={["high"]}
        onModelChange={onModelChange}
        onThinkingChange={vi.fn()}
      />,
    );
    const trigger = screen.getByRole("button", { name: "Select model and thinking level and view context" });
    fireEvent.pointerDown(trigger);
    fireEvent.click(trigger);
    fireEvent.click(await screen.findByRole("menuitem", { name: /Model/ }));
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "gamma" }));
    expect(onModelChange).toHaveBeenCalledWith("prov2/gamma");
    await waitFor(() => expect(screen.queryByRole("menu")).toBeNull());
  });
});
