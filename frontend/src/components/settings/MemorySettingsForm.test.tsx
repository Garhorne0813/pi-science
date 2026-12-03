import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { settingsSchema } from "@pi-science/contracts";
import { MemorySettingsForm } from "./MemorySettingsForm";
import i18n from "../../i18n";

const menuRenders = vi.hoisted(() => [] as Array<{ ariaLabel: string; options: unknown }>);
vi.mock("./SettingsSelectMenu", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./SettingsSelectMenu")>();
  return { ...actual, SettingsSelectMenu: (props: React.ComponentProps<typeof actual.SettingsSelectMenu>) => {
    menuRenders.push({ ariaLabel: props.ariaLabel, options: props.options });
    return <actual.SettingsSelectMenu {...props} />;
  } };
});

beforeAll(async () => {
  await i18n.changeLanguage("en");
});
afterEach(() => { cleanup(); sessionStorage.clear(); });
function mount(enabled = true) {
  const save = vi.fn(async () => true);
  render(
    <MemorySettingsForm
      value={{ ...settingsSchema.parse({ enabled }), revision: 1 }}
      busy={false}
      save={save}
      models={[{ value: "configured/model", label: "Configured model" }]}
    />,
  );
  return save;
}
const toggle = (name: string) =>
  fireEvent.click(screen.getByRole("switch", { name }));
async function mode(name: string) {
  const button = screen.getByRole("button", { name: /^Trigger mode:/ });
  fireEvent.pointerDown(button);
  fireEvent.click(button);
  fireEvent.click(await screen.findByRole("menuitemradio", { name }));
}
it("collapses Memory and extraction options without losing edited values on save", async () => {
  const save = mount(false);
  expect(
    screen.queryByRole("switch", {
      name: "Check increments after completed turns",
    }),
  ).not.toBeInTheDocument();
  toggle("Enable Memory");
  expect(
    screen.queryByRole("button", { name: /^Extraction model:/ }),
  ).not.toBeInTheDocument();
  toggle("Check increments after completed turns");
  const model = screen.getByRole("button", {
    name: "Extraction model: Use default model",
  });
  fireEvent.pointerDown(model);
  fireEvent.click(model);
  fireEvent.click(
    await screen.findByRole("menuitemradio", { name: "Configured model" }),
  );
  fireEvent.change(
    screen.getByRole("spinbutton", { name: "Minimum new messages" }),
    { target: { value: "8" } },
  );
  toggle("Check increments after completed turns");
  expect(
    screen.queryByRole("button", { name: /^Extraction model:/ }),
  ).not.toBeInTheDocument();
  toggle("Check increments after completed turns");
  expect(
    screen.getByRole("button", { name: "Extraction model: Configured model" }),
  ).toBeInTheDocument();
  toggle("Enable Memory");
  await waitFor(() => expect(save).toHaveBeenCalledWith(
    expect.objectContaining({
      enabled: false,
      extraction: expect.objectContaining({
        enabled: true,
        model: "configured/model",
        minMessages: 8,
      }),
    }),
  ));
});
it("shows Dream scheduling controls according to trigger mode and idle requirement", async () => {
  mount();
  expect(
    screen.queryByRole("button", { name: /^Trigger mode:/ }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("spinbutton", { name: "Maximum runtime (minutes)" }),
  ).not.toBeInTheDocument();
  toggle("Automatically organize memories");
  if (screen.queryByText("Advanced: consolidation conditions")) fireEvent.click(screen.getByText("Advanced: consolidation conditions"));
  expect(
    screen.getByRole("spinbutton", { name: "Cooldown (hours)" }),
  ).toBeInTheDocument();
  expect(
    screen.queryByRole("spinbutton", { name: "Trigger interval (hours)" }),
  ).not.toBeInTheDocument();
  expect(
    screen.queryByRole("switch", {
      name: "At most one automatic run per window",
    }),
  ).not.toBeInTheDocument();
  toggle("Require idle");
  expect(
    screen.queryByRole("spinbutton", { name: "Idle minutes" }),
  ).not.toBeInTheDocument();
  await mode("Interval");
  fireEvent.change(
    screen.getByRole("spinbutton", { name: "Trigger interval (hours)" }),
    { target: { value: "48" } },
  );
  expect(
    screen.getByRole("switch", {
      name: "At most one automatic run per window",
    }),
  ).toBeInTheDocument();
  await mode("Idle");
  expect(
    screen.queryByRole("spinbutton", { name: "Trigger interval (hours)" }),
  ).not.toBeInTheDocument();
  toggle("Require idle");
  expect(
    screen.getByRole("spinbutton", { name: "Idle minutes" }),
  ).toBeInTheDocument();
  await mode("Time window");
  expect(screen.getByLabelText("Start")).toBeInTheDocument();
  await mode("Interval");
  expect(
    screen.getByRole("spinbutton", { name: "Trigger interval (hours)" }),
  ).toHaveValue(48);
  toggle("Automatically organize memories");
  if (screen.queryByText("Advanced: consolidation conditions")) fireEvent.click(screen.getByText("Advanced: consolidation conditions"));
  expect(screen.queryByLabelText("Start")).not.toBeInTheDocument();
  toggle("Automatically organize memories");
  if (screen.queryByText("Advanced: consolidation conditions")) fireEvent.click(screen.getByText("Advanced: consolidation conditions"));
  expect(
    screen.getByRole("spinbutton", { name: "Trigger interval (hours)" }),
  ).toHaveValue(48);
});
it("preserves time-window values while its restriction is collapsed", async () => {
  const save = mount();
  toggle("Automatically organize memories");
  if (screen.queryByText("Advanced: consolidation conditions")) fireEvent.click(screen.getByText("Advanced: consolidation conditions"));
  fireEvent.change(screen.getByLabelText("Start"), {
    target: { value: "02:30" },
  });
  toggle("Restrict allowed execution window");
  expect(screen.queryByLabelText("Start")).not.toBeInTheDocument();
  expect(screen.queryByLabelText("IANA time zone")).not.toBeInTheDocument();
  toggle("Restrict allowed execution window");
  expect(screen.getByLabelText("Start")).toHaveValue("02:30");
  toggle("Restrict allowed execution window");
  await waitFor(() => expect(save).toHaveBeenCalledWith(
    expect.objectContaining({
      dream: expect.objectContaining({
        allowedWindow: expect.objectContaining({
          enabled: false,
          start: "02:30",
        }),
      }),
    }),
  ));
});

it("flushes a valid draft when closed and retains it until the server confirms", () => {
  const value = { ...settingsSchema.parse({ enabled: true }), revision: 1 };
  const save = vi.fn(async () => true);
  const first = render(<MemorySettingsForm value={value} busy={false} save={save} />);
  expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
  fireEvent.change(screen.getByRole("spinbutton", { name: "Daily token limit" }), { target: { value: "12345" } });
  first.unmount();
  expect(save).toHaveBeenCalledWith(expect.objectContaining({ budget: expect.objectContaining({ dailyTokens: 12345 }) }));
  render(<MemorySettingsForm value={value} busy={false} save={save} />);
  expect(screen.getByRole("spinbutton", { name: "Daily token limit" })).toHaveValue(12345);
  fireEvent.click(screen.getByRole("button", { name: "Discard changes" }));
  expect(screen.getByRole("spinbutton", { name: "Daily token limit" })).toHaveValue(value.budget.dailyTokens);
  expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
});

it("limits model results while keeping an unavailable selection searchable", async () => {
  const value = settingsSchema.parse({ enabled: true });
  render(<MemorySettingsForm
    value={{ ...value, extraction: { ...value.extraction, enabled: true, model: "missing/model" }, revision: 1 }}
    busy={false}
    save={vi.fn(async () => true)}
    models={Array.from({ length: 55 }, (_, i) => ({ value: `model-${i}`, label: `Model ${i}` }))}
  />);
  const trigger = screen.getByRole("button", { name: "Extraction model: missing/model · Unavailable" });
  fireEvent.pointerDown(trigger);
  fireEvent.click(trigger);
  expect(await screen.findAllByRole("menuitemradio")).toHaveLength(50);
  expect(screen.getByText(/refine.*search/i)).toBeInTheDocument();
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "missing/model" } });
  expect(await screen.findByRole("menuitemradio", { name: "missing/model · Unavailable" })).toHaveAttribute("aria-checked", "true");
});

it("keeps model option references stable when an unrelated field changes", () => {
  menuRenders.length = 0;
  const value = settingsSchema.parse({ enabled: true });
  render(<MemorySettingsForm
    value={{ ...value, extraction: { ...value.extraction, enabled: true }, dream: { ...value.dream, enabled: true }, revision: 1 }}
    busy={false}
    save={vi.fn(async () => true)}
    models={[{ value: "configured/model", label: "Configured model" }]}
  />);
  const optionsFor = (label: string) => menuRenders.filter((render) => render.ariaLabel === label).at(-1)?.options;
  const extraction = optionsFor("Extraction model");
  const dream = optionsFor("Dream model");
  expect(extraction).toBeDefined();
  expect(dream).toBeDefined();
  fireEvent.change(screen.getByRole("spinbutton", { name: "Daily token limit" }), { target: { value: "12345" } });
  expect(optionsFor("Extraction model")).toBe(extraction);
  expect(optionsFor("Dream model")).toBe(dream);
});
