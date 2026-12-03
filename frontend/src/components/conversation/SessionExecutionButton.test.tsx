import { QueryClientProvider } from "@tanstack/react-query";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeAll, expect, it, vi } from "vitest";
import i18n from "../../i18n";
import { queryClient } from "../../lib/client/query-client";
import { SessionExecutionButton } from "./SessionExecutionButton";
import { runsKey } from "../../lib/runs";

beforeAll(() => i18n.changeLanguage("en"));
afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});

function reply(total: number, status_counts: Record<string, number>) {
  return new Response(JSON.stringify({ total, status_counts, executions: [] }), {
    headers: { "Content-Type": "application/json" },
  });
}

it("uses a one-record request and summarizes the whole session across invalidations", async () => {
  const onOpen = vi.fn();
  const fetch = vi.fn()
    .mockImplementationOnce(() => reply(152, { pending: 1, running: 2, succeeded: 143, failed: 1, timed_out: 1, interrupted: 1, lost: 1, cancelled: 2 }))
    .mockImplementationOnce(() => reply(153, { succeeded: 151, cancelled: 2 }));
  vi.stubGlobal("fetch", fetch);

  render(<QueryClientProvider client={queryClient}>
    <SessionExecutionButton cwd="/workspace" sessionId="session-1" onOpen={onOpen} />
  </QueryClientProvider>);

  const button = await screen.findByRole("button", { name: "3 running, 4 failed in this session" });
  expect(button).toHaveTextContent("3");
  fireEvent.click(button);
  expect(onOpen).toHaveBeenCalledOnce();
  expect(fetch).toHaveBeenCalledWith(expect.stringContaining("session_id=session-1&limit=1"), expect.anything());

  await queryClient.invalidateQueries({ queryKey: runsKey("/workspace") });
  expect(await screen.findByRole("button", { name: "153 executions in this session" })).toHaveTextContent("153");
});
