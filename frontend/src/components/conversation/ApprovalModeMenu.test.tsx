import { beforeEach, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ApprovalModeMenu } from "./ApprovalModeMenu";
import { request } from "../../lib/client/http";
vi.mock("../../lib/client/http", () => ({ request: vi.fn(), responseError: (data: { error?: string }, fallback: string) => data.error ?? fallback }));
vi.mock("react-i18next", () => ({ useTranslation: () => ({ i18n: { language: "zh" } }) }));
const draftStore = vi.hoisted(() => ({ draftApproval: null as unknown, createNewSession: vi.fn(), setState: vi.fn() }));
vi.mock("../../lib/agent-runtime", () => ({ useRuntimeStore: { getState: () => draftStore, setState: draftStore.setState } }));
const mock = vi.mocked(request);
beforeEach(() => {
  mock.mockReset();
  draftStore.draftApproval = null; draftStore.setState.mockClear(); draftStore.createNewSession.mockClear();
  mock.mockImplementation(async (url, options) => new Response(JSON.stringify(url === "/api/settings/approval" ? { defaultMode: "ask" } : options?.method === "PUT"
    ? { mode: JSON.parse(String(options.body)).mode, revision: 1 } : { mode: "ask", revision: 0 }), { status: 200 }));
});
function deferredResponse() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>((done) => { resolve = done; });
  return { promise, resolve };
}

async function open() {
  const trigger = screen.getByRole("button", { name: "审批模式" });
  await waitFor(() => expect(trigger).toBeEnabled());
  fireEvent.pointerDown(trigger); fireEvent.click(trigger);
  return screen.findByRole("menu");
}
it("persists automatic mode for this session", async () => {
  render(<ApprovalModeMenu cwd="/workspace" sessionId="session-a" disabled={false} />);
  await open(); fireEvent.click(screen.getByRole("menuitem", { name: /帮我批准/ }));
  await waitFor(() => expect(screen.getByRole("button", { name: "审批模式" })).toHaveTextContent("帮我批准"));
  expect(mock).toHaveBeenCalledWith(expect.stringContaining("session-a/approval-mode"), expect.objectContaining({ method: "PUT", body: expect.stringContaining('"revision":0') }));
});
it("requires an explicit full-access confirmation and supports cancellation", async () => {
  render(<ApprovalModeMenu cwd="/workspace" sessionId="session-a" disabled={false} />);
  await open(); fireEvent.click(screen.getByRole("menuitem", { name: /完全访问/ }));
  expect(await screen.findByRole("dialog")).toHaveTextContent("用户目录");
  expect(mock.mock.calls.filter(([, options]) => options?.method === "PUT")).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  expect(mock.mock.calls.filter(([, options]) => options?.method === "PUT")).toHaveLength(0);
  await open(); fireEvent.click(screen.getByRole("menuitem", { name: /完全访问/ }));
  fireEvent.click(await screen.findByRole("button", { name: "启用完全访问" }));
  await waitFor(() => expect(mock).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ body: expect.stringContaining('"acknowledgeFullAccess":true') })));
});
it("does not switch while a task is active and resets to the selected session's policy", async () => {
  const view = render(<ApprovalModeMenu cwd="/workspace" sessionId="session-a" disabled />);
  expect(screen.getByRole("button", { name: "审批模式" })).toBeDisabled();
  view.rerender(<ApprovalModeMenu cwd="/workspace" sessionId="session-b" disabled={false} />);
  await open();
  expect(mock).toHaveBeenCalledWith(expect.stringContaining("session-b/approval-mode"));
});
it("shows an unconfirmed status and offers retry when the server rejects a change", async () => {
  render(<ApprovalModeMenu cwd="/workspace" sessionId="session-a" disabled={false} />);
  await open(); mock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "Stop the current task" }), { status: 409 }));
  fireEvent.click(screen.getByRole("menuitem", { name: /帮我批准/ }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Stop the current task");
  const trigger = screen.getByRole("button", { name: "审批模式" });
  expect(trigger).toHaveAccessibleDescription("审批模式未确认 · Stop the current task");
  expect(trigger.querySelector(".lucide-circle-alert")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "重试" })).toBeEnabled();
});

it("uses a busy icon until the saved mode is loaded", async () => {
  render(<ApprovalModeMenu cwd="/workspace" sessionId="session-a" disabled={false} />);
  const trigger = screen.getByRole("button", { name: "审批模式" });
  expect(trigger).toBeDisabled();
  expect(trigger).toHaveAccessibleDescription("加载模式…");
  expect(trigger.querySelector(".lucide-hand")).not.toBeInTheDocument();
  await waitFor(() => expect(trigger).toHaveAccessibleDescription("请求批准"));
  expect(trigger.querySelector(".lucide-hand")).toBeInTheDocument();
});

it("requires a successful explicit reload before writing after the initial read fails", async () => {
  mock.mockResolvedValueOnce(new Response(JSON.stringify({ error: "Read failed" }), { status: 500 }));
  render(<ApprovalModeMenu cwd="/workspace" sessionId="session-a" disabled={false} />);
  const trigger = screen.getByRole("button", { name: "审批模式" });
  await waitFor(() => expect(trigger).toHaveAccessibleDescription("审批模式未确认 · Read failed"));
  expect(trigger.querySelector(".lucide-hand")).not.toBeInTheDocument();

  await open();
  const ask = screen.getByRole("menuitem", { name: /请求批准/ });
  expect(ask).toHaveAttribute("aria-disabled", "true");
  expect(screen.getByRole("menuitem", { name: /完全访问/ })).toHaveAttribute("aria-disabled", "true");
  fireEvent.click(ask);
  expect(mock.mock.calls.filter(([, options]) => options?.method === "PUT")).toHaveLength(0);
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

  mock.mockResolvedValueOnce(new Response(JSON.stringify({ mode: "full", revision: 4 })));
  fireEvent.click(screen.getByRole("button", { name: "重新读取审批模式" }));
  await waitFor(() => expect(trigger).toHaveAccessibleDescription("完全访问"));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  await open();
  expect(screen.getByRole("menuitem", { name: /完全访问/ }).querySelector(".lucide-check")).toBeInTheDocument();
  mock.mockResolvedValueOnce(new Response(JSON.stringify({ mode: "ask", revision: 5 })));
  fireEvent.click(screen.getByRole("menuitem", { name: /请求批准/ }));
  await waitFor(() => expect(trigger).toHaveAccessibleDescription("请求批准"));
  expect(mock).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({
    method: "PUT",
    body: JSON.stringify({ mode: "ask", revision: 4, acknowledgeFullAccess: false }),
  }));
});

it("switches ask → auto → full → ask using the latest persisted revision", async () => {
  let approval = { mode: "ask", revision: 0 };
  mock.mockImplementation(async (_url, options) => {
    if (options?.method === "PUT") {
      const input = JSON.parse(String(options.body));
      if (input.revision !== approval.revision) return new Response(JSON.stringify({ error: "Stale revision" }), { status: 409 });
      approval = { mode: input.mode, revision: approval.revision + 1 };
    }
    return new Response(JSON.stringify(approval), { status: 200 });
  });
  render(<ApprovalModeMenu cwd="/workspace" sessionId="session-a" disabled={false} />);
  await open(); fireEvent.click(screen.getByRole("menuitem", { name: /帮我批准/ }));
  await waitFor(() => expect(screen.getByRole("button", { name: "审批模式" })).toHaveTextContent("帮我批准"));
  await open(); fireEvent.click(screen.getByRole("menuitem", { name: /完全访问/ }));
  fireEvent.click(await screen.findByRole("button", { name: "启用完全访问" }));
  const trigger = screen.getByRole("button", { name: "审批模式" });
  await waitFor(() => expect(trigger).toHaveAccessibleDescription("完全访问"));
  expect(trigger).toHaveClass("text-orange-500");
  expect(trigger.querySelector(".lucide-shield-alert")).toBeInTheDocument();
  await open(); fireEvent.click(screen.getByRole("menuitem", { name: /请求批准/ }));
  await waitFor(() => expect(screen.getByRole("button", { name: "审批模式" })).toHaveTextContent("请求批准"));
  expect(approval).toEqual({ mode: "ask", revision: 3 });
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

it("changes a blank conversation locally without creating a session or Worker", async () => {
  render(<ApprovalModeMenu cwd="/workspace" sessionId={null} disabled={false} />);
  await open(); fireEvent.click(screen.getByRole("menuitem", { name: /帮我批准/ }));
  await waitFor(() => expect(screen.getByRole("button", { name: "审批模式" })).toHaveTextContent("帮我批准"));
  expect(draftStore.setState).toHaveBeenCalledWith({ draftApproval: { cwd: "/workspace", approval: { mode: "auto", acknowledgeFullAccess: false } } });
  expect(mock.mock.calls.filter(([, options]) => options?.method)).toHaveLength(0); expect(draftStore.createNewSession).not.toHaveBeenCalled();
});
it("isolates blank drafts by workspace", async () => {
  draftStore.draftApproval = { cwd: "/workspace", approval: { mode: "full", acknowledgeFullAccess: true } };
  const view = render(<ApprovalModeMenu cwd="/workspace" sessionId={null} disabled={false} />);
  expect(screen.getByRole("button", { name: "审批模式" })).toHaveTextContent("完全访问");
  view.rerender(<ApprovalModeMenu cwd="/other" sessionId={null} disabled={false} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "审批模式" })).toHaveTextContent("请求批准"));
});

it("ignores a pre-write GET and reconciles notifications received while saving", async () => {
  render(<ApprovalModeMenu cwd="/workspace" sessionId="session-a" disabled={false} />);
  await open();

  const stale = deferredResponse();
  const write = deferredResponse();
  const confirmed = deferredResponse();
  mock.mockReturnValueOnce(stale.promise).mockReturnValueOnce(write.promise).mockReturnValueOnce(confirmed.promise);
  fireEvent.focus(window);
  fireEvent.click(screen.getByRole("menuitem", { name: /帮我批准/ }));
  fireEvent.focus(window);
  expect(mock).toHaveBeenCalledTimes(3);

  const trigger = screen.getByRole("button", { name: "审批模式" });
  expect(trigger).toHaveAccessibleDescription("切换中…");
  await act(async () => write.resolve(new Response(JSON.stringify({ mode: "auto", revision: 1 }))));
  expect(mock).toHaveBeenCalledTimes(4);
  await act(async () => stale.resolve(new Response(JSON.stringify({ mode: "ask", revision: 0, transitionPending: true }))));
  expect(trigger).toHaveAccessibleDescription("帮我批准");
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  await act(async () => confirmed.resolve(new Response(JSON.stringify({ mode: "auto", revision: 1 }))));
  expect(trigger).toHaveAccessibleDescription("帮我批准");
});

it("reports a runtime reset when the server retired existing capabilities", async () => {
  render(<ApprovalModeMenu cwd="/workspace" sessionId="session-a" disabled={false} />);
  await open();
  mock.mockResolvedValueOnce(new Response(JSON.stringify({ mode: "auto", revision: 1, runtimeRestarted: true })));
  fireEvent.click(screen.getByRole("menuitem", { name: /帮我批准/ }));
  expect(await screen.findByRole("status")).toHaveTextContent("内核变量已清除");
});

it("offers recovery when the target was saved but the runtime barrier could not be released", async () => {
  render(<ApprovalModeMenu cwd="/workspace" sessionId="session-a" disabled={false} />);
  await open();
  mock.mockResolvedValueOnce(new Response(JSON.stringify({ code: "permission_transition_failed", error: "Transition incomplete", data: { mode: "auto", revision: 1 } }), { status: 503 }));
  fireEvent.click(screen.getByRole("menuitem", { name: /帮我批准/ }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Transition incomplete");
  const trigger = screen.getByRole("button", { name: "审批模式" });
  expect(trigger).toHaveAccessibleDescription("审批模式未确认 · Transition incomplete");
  expect(trigger.querySelector(".lucide-shield-check")).not.toBeInTheDocument();
  mock.mockResolvedValueOnce(new Response(JSON.stringify({ mode: "auto", revision: 1 })));
  fireEvent.click(screen.getByRole("button", { name: "重试" }));
  await waitFor(() => expect(mock).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ body: expect.stringContaining('"revision":1') })));
});

it.each([
  { mode: "full", revision: 1, label: "完全访问", icon: "shield-alert" },
  { mode: "ask", revision: 2, label: "请求批准", icon: "hand" },
])("clears the full-access retry after a confirmed external update to $mode at revision $revision", async ({ mode, revision, label, icon }) => {
  render(<ApprovalModeMenu cwd="/workspace" sessionId="session-a" disabled={false} />);
  await open();
  fireEvent.click(screen.getByRole("menuitem", { name: /完全访问/ }));
  mock.mockResolvedValueOnce(new Response(JSON.stringify({
    code: "permission_transition_failed", error: "Transition incomplete", data: { mode: "full", revision: 1 },
  }), { status: 503 }));
  fireEvent.click(await screen.findByRole("button", { name: "启用完全访问" }));
  expect(await screen.findByRole("button", { name: "重试" })).toBeEnabled();

  mock.mockResolvedValueOnce(new Response(JSON.stringify({ mode: "full", revision: 1, transitionPending: true })));
  fireEvent.focus(window);
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("审批变更尚未完成"));
  expect(screen.getByRole("button", { name: "重试" })).toBeEnabled();

  mock.mockResolvedValueOnce(new Response(JSON.stringify({ mode, revision })));
  fireEvent.focus(window);
  const trigger = screen.getByRole("button", { name: "审批模式" });
  await waitFor(() => expect(trigger).toHaveAccessibleDescription(label));
  expect(trigger.querySelector(`.lucide-${icon}`)).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();
  await open();
  expect(screen.getByRole("menuitem", { name: new RegExp(label) }).querySelector(".lucide-check")).toBeInTheDocument();
  expect(mock.mock.calls.filter(([, options]) => options?.method === "PUT")).toHaveLength(1);
});

it("retries the requested downgrade after a pre-save transition failure and a failed refresh", async () => {
  const full = { mode: "full", revision: 1 };
  mock.mockResolvedValueOnce(Response.json(full));
  render(<ApprovalModeMenu cwd="/workspace" sessionId="session-a" disabled={false} />);
  await open();

  mock.mockResolvedValueOnce(Response.json({
    code: "permission_transition_failed", error: "Revocation failed", data: full,
  }, { status: 503 }));
  fireEvent.click(screen.getByRole("menuitem", { name: /请求批准/ }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Revocation failed");
  expect(screen.getByRole("button", { name: "重试" })).toBeEnabled();

  mock.mockRejectedValueOnce(new Error("Read failed"));
  fireEvent.focus(window);
  await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("Read failed"));
  expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();

  mock.mockResolvedValueOnce(Response.json({ ...full, transitionPending: true }));
  fireEvent.click(screen.getByRole("button", { name: "重新读取审批模式" }));
  const retry = await screen.findByRole("button", { name: "重试" });
  mock.mockResolvedValueOnce(Response.json({ mode: "ask", revision: 2 }));
  fireEvent.click(retry);
  await waitFor(() => expect(screen.getByRole("button", { name: "审批模式" })).toHaveAccessibleDescription("请求批准"));
  const downgrade = { mode: "ask", revision: 1, acknowledgeFullAccess: false };
  const writes = mock.mock.calls.filter(([, options]) => options?.method === "PUT");
  expect(writes.map(([, options]) => JSON.parse(String(options?.body)))).toEqual([downgrade, downgrade]);
});

it("requires an explicit choice when a pending transition has no known target", async () => {
  mock.mockResolvedValueOnce(Response.json({ mode: "full", revision: 3, transitionPending: true }));
  render(<ApprovalModeMenu cwd="/workspace" sessionId="session-a" disabled={false} />);
  expect(await screen.findByRole("alert")).toHaveTextContent("请选择要应用的模式");
  expect(screen.queryByRole("button", { name: "重试" })).not.toBeInTheDocument();

  await open();
  fireEvent.click(screen.getByRole("menuitem", { name: /完全访问/ }));
  expect(await screen.findByRole("dialog")).toBeVisible();
  expect(mock.mock.calls.filter(([, options]) => options?.method === "PUT")).toHaveLength(0);
  fireEvent.click(screen.getByRole("button", { name: "取消" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

  await open();
  mock.mockResolvedValueOnce(Response.json({ mode: "ask", revision: 4 }));
  fireEvent.click(screen.getByRole("menuitem", { name: /请求批准/ }));
  await waitFor(() => expect(screen.getByRole("button", { name: "审批模式" })).toHaveAccessibleDescription("请求批准"));
  expect(mock).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({
    method: "PUT",
    body: JSON.stringify({ mode: "ask", revision: 3, acknowledgeFullAccess: false }),
  }));
});

it("restores confirmed full access after an ordinary failure while letting the user dismiss the retry", async () => {
  const full = { mode: "full", revision: 4 };
  mock.mockResolvedValueOnce(Response.json(full));
  render(<ApprovalModeMenu cwd="/workspace" sessionId="session-a" disabled={false} />);
  await open();
  mock.mockResolvedValueOnce(Response.json({ code: "session_busy", error: "Stop the current task" }, { status: 409 }));
  fireEvent.click(screen.getByRole("menuitem", { name: /请求批准/ }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Stop the current task");

  mock.mockResolvedValueOnce(Response.json(full));
  fireEvent.focus(window);
  const trigger = screen.getByRole("button", { name: "审批模式" });
  await waitFor(() => expect(trigger).toHaveAccessibleDescription("完全访问"));
  expect(trigger).toHaveClass("text-orange-500");
  expect(trigger.querySelector(".lucide-shield-alert")).toBeInTheDocument();
  expect(screen.getByRole("button", { name: "重试" })).toBeEnabled();
  await open();
  expect(screen.getByRole("menuitem", { name: /完全访问/ }).querySelector(".lucide-check")).toBeInTheDocument();
  fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });

  fireEvent.click(screen.getByRole("button", { name: "放弃重试" }));
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(trigger).toHaveAccessibleDescription("完全访问");
  expect(mock.mock.calls.filter(([, options]) => options?.method === "PUT")).toHaveLength(1);
});

it("loads the independent default for a blank draft and permits an explicit ask override", async () => {
  mock.mockResolvedValueOnce(new Response(JSON.stringify({ defaultMode: "auto" })));
  render(<ApprovalModeMenu cwd="/workspace" sessionId={null} disabled={false} />);
  await waitFor(() => expect(screen.getByRole("button", { name: "审批模式" })).toHaveTextContent("帮我批准"));
  await open(); fireEvent.click(screen.getByRole("menuitem", { name: /请求批准/ }));
  await waitFor(() => expect(draftStore.setState).toHaveBeenCalledWith({ draftApproval: { cwd: "/workspace", approval: { mode: "ask", acknowledgeFullAccess: false } } }));
  expect(mock.mock.calls.filter(([, options]) => options?.method)).toHaveLength(0);
});
