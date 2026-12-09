import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router-dom";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import { queryClient } from "../../lib/client/query-client";
import { apiRequest } from "../../lib/client/api";
import i18n from "../../i18n";
import { AstryxTestWrapper } from "../../test-utils/AstryxTestWrapper";
import { WorkspaceProjectSwitcher } from "./WorkspaceProjectSwitcher";

vi.mock("../../lib/client/api", () => ({ apiRequest: vi.fn() }));

function LocationProbe() {
  const location = useLocation();
  return <output data-testid="project-location">{location.pathname}</output>;
}

beforeAll(async () => {
  await i18n.changeLanguage("en");
  vi.mocked(apiRequest).mockResolvedValue([
    { name: "Current", path: "/current", last_modified: "2026-01-01T00:00:00Z" },
    { name: "Other", path: "/other", last_modified: "2026-01-02T00:00:00Z" },
  ]);
});
afterEach(() => { cleanup(); queryClient.clear(); });

it("offers all executions as a discoverable workspace entry", async () => {
  render(
    <QueryClientProvider client={queryClient}>
      <AstryxTestWrapper>
        <MemoryRouter initialEntries={["/workspace/%2Fcurrent/session/s1"]}>
          <WorkspaceProjectSwitcher cwd="/current" />
          <LocationProbe />
        </MemoryRouter>
      </AstryxTestWrapper>
    </QueryClientProvider>,
  );

  fireEvent.click(screen.getByRole("button", { name: "Switch project" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "All executions" }));
  await waitFor(() => expect(screen.getByTestId("project-location")).toHaveTextContent("/workspace/%2Fcurrent/runs"));
});
