import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { MemorySettingsForm } from "./MemorySettingsForm";
import i18n from "../../i18n";

beforeAll(async () => { await i18n.changeLanguage("en"); });
afterEach(cleanup);

it("exposes only the two automatically saved controls", () => {
  const save = vi.fn();
  render(<MemorySettingsForm value={{ enabled: true, proactive: true, revision: 3 }} busy={false} save={save} />);
  expect(screen.getAllByRole("switch")).toHaveLength(2);
  fireEvent.click(screen.getByRole("switch", { name: /Proactive memory/ }));
  expect(save).toHaveBeenLastCalledWith({ proactive: false });
  fireEvent.click(screen.getByRole("switch", { name: /Memory enabled/ }));
  expect(save).toHaveBeenLastCalledWith({ enabled: false });
});

it("explains recall reauthorization while keeping Memory off until explicitly enabled", () => {
  const save = vi.fn();
  render(<MemorySettingsForm value={{ enabled: false, proactive: true, revision: 3, reauthorizationRequired: true }} busy={false} save={save} />);
  expect(screen.getByRole("status")).toHaveTextContent(/paused Memory to respect your previous recall settings/);
  const memory = screen.getByRole("switch", { name: "Memory enabled" });
  expect(memory).not.toBeChecked();
  fireEvent.click(memory);
  expect(save).toHaveBeenCalledWith({ enabled: true });
});
