import { useRef, useState } from "react";
import { QueryClientProvider } from "@tanstack/react-query";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ComposerEntity } from "../../lib/conversation/composer-document";
import { queryClient } from "../../lib/client/query-client";
import { useRuntimeStore } from "../../lib/agent-runtime";
import { useUiStore } from "../../lib/ui";
import { subagentsDiscoveryQuery } from "../../lib/settings";
import { MentionComposer } from "./MentionComposer";

/** A workspace the completion engine can see, keyed by subdir. */
const WORKSPACE: Record<string, Array<{ path: string; name: string; isDir: boolean; size: number; modified: number }>> = {
  "": [
    { path: "protein.csv", name: "protein.csv", isDir: false, size: 2048, modified: 0 },
    { path: "protein_old.csv", name: "protein_old.csv", isDir: false, size: 1024, modified: 0 },
    { path: "protein_structure", name: "protein_structure", isDir: true, size: 0, modified: 0 },
    { path: "notes.md", name: "notes.md", isDir: false, size: 512, modified: 0 },
    { path: "report.md", name: "report.md", isDir: false, size: 620, modified: 0 },
  ],
  data: [
    { path: "data/protein.csv", name: "protein.csv", isDir: false, size: 4096, modified: 0 },
    { path: "data/dataset.csv", name: "dataset.csv", isDir: false, size: 8192, modified: 0 },
  ],
  results: [
    { path: "results/structures", name: "structures", isDir: true, size: 0, modified: 0 },
    { path: "results/result.csv", name: "result.csv", isDir: false, size: 256, modified: 0 },
  ],
  "results/structures": [
    { path: "results/structures/1abc.pdb", name: "1abc.pdb", isDir: false, size: 512, modified: 0 },
  ],
};

function json(payload: unknown, status = 200): Response {
  return new Response(JSON.stringify(payload), { status, headers: { "Content-Type": "application/json" } });
}

let filesFail = false;
let commandsFail = false;

const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
  const url = String(input);
  if (url.startsWith("/api/settings/subagents/discovery")) {
    return json({ agents: [
      { name: "reviewer", description: "Review work", source: "builtin" },
      { name: "explorer", description: "Gather context", source: "builtin" },
    ] });
  }
  if (url.startsWith("/api/files/breadcrumbs")) {
    const subdir = new URLSearchParams(url.slice(url.indexOf("?"))).get("subdir") ?? "";
    return json(subdir ? subdir.split("/").map((name, index, parts) => ({ name, path: parts.slice(0, index + 1).join("/") })) : []);
  }
  if (url.includes("/commands?")) {
    if (commandsFail) return json({ detail: "no runtime" }, 500);
    return json({ commands: [{ name: "skill:review", description: "Review files", source: "skill" }] });
  }
  if (url.startsWith("/api/files?")) {
    if (filesFail) return json({ detail: "workspace unavailable" }, 500);
    const subdir = new URLSearchParams(url.slice(url.indexOf("?"))).get("subdir") ?? "";
    return json(WORKSPACE[subdir] ?? []);
  }
  return json({}, 404);
});

const onKeyDown = vi.fn();

function Harness({ initialValue = "" }: { initialValue?: string }) {
  const [value, setValue] = useState(initialValue);
  const [entities, setEntities] = useState<ComposerEntity[]>([]);
  const [composing, setComposing] = useState(false);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const composingRef = useRef(false);
  return (
    <MentionComposer
      cwd="project"
      value={value}
      entities={entities}
      onChange={(next, _mentions, nextEntities) => { setValue(next); setEntities(nextEntities); }}
      onKeyDown={onKeyDown}
      onCompositionStart={() => { composingRef.current = true; setComposing(true); }}
      onCompositionEnd={() => { setTimeout(() => { composingRef.current = false; setComposing(false); }, 0); }}
      inputRef={inputRef}
      composing={composing}
      composingRef={composingRef}
      placeholder="Prompt"
    />
  );
}

function input(): HTMLTextAreaElement {
  return screen.getByPlaceholderText("Prompt");
}

function renderComposer(initialValue = "") {
  return render(
    <QueryClientProvider client={queryClient}>
      <Harness initialValue={initialValue} />
    </QueryClientProvider>,
  );
}

/** Let the listing request, react-query's notify, and the caret's animation frame all land. */
async function settle(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function type(value: string, position = value.length): Promise<void> {
  const element = input();
  const previous = element.value;
  let start = 0;
  let oldEnd = previous.length;
  let newEnd = value.length;
  if (value.startsWith(previous)) {
    start = oldEnd = previous.length;
    newEnd = value.length;
  } else if (previous.startsWith(value)) {
    start = 0;
    oldEnd = previous.length;
    newEnd = value.length;
  } else {
    while (start < previous.length && start < value.length && previous[start] === value[start]) start += 1;
    while (oldEnd > start && newEnd > start && previous[oldEnd - 1] === value[newEnd - 1]) {
      oldEnd -= 1;
      newEnd -= 1;
    }
  }
  element.setSelectionRange(start, oldEnd);
  const inputType = value.length < previous.length && newEnd === start ? "deleteContentBackward" : "insertText";
  fireEvent(element, new InputEvent("beforeinput", { inputType, bubbles: true, cancelable: true }));
  fireEvent.change(element, { target: { value } });
  input().setSelectionRange(position, position);
  fireEvent.select(input());
  await settle();
}

async function press(key: string, options: { shiftKey?: boolean } = {}): Promise<void> {
  fireEvent.keyDown(input(), { key, ...options });
  await settle();
}

beforeEach(() => {
  queryClient.clear();
  useRuntimeStore.setState({ cwd: "project", activeSessionId: "s1" });
  filesFail = false;
  commandsFail = false;
  onKeyDown.mockClear();
  useUiStore.setState({ workspaceReferences: [] });
  vi.stubGlobal("fetch", fetchMock);
  fetchMock.mockClear();
});

afterEach(() => {
  cleanup();
  queryClient.clear();
  vi.unstubAllGlobals();
});

describe("composer completion keyboard paths", () => {
  it("TC-01 accepts a slash command with Tab and leaves a trailing space", async () => {
    renderComposer();
    await type("/exp");
    await press("Tab");
    expect(input()).toHaveValue("/export ");
  });

  it("keeps Enter accepting a slash command so it reaches send only on the next press", async () => {
    renderComposer();
    await type("/exp");
    await press("Enter");
    expect(input()).toHaveValue("/export ");
    expect(onKeyDown).not.toHaveBeenCalled();

    await press("Enter");
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    expect(onKeyDown.mock.calls[0][0].key).toBe("Enter");
  });

  it("does not swallow keys pressed outside the composer", async () => {
    renderComposer();
    await type("@rev");
    expect(screen.getByRole("listbox")).toBeInTheDocument();

    const outsideKey = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
    window.dispatchEvent(outsideKey);

    expect(outsideKey.defaultPrevented).toBe(false);
    expect(screen.getByRole("listbox")).toBeInTheDocument();
  });

  it("TC-02 completes a command argument with Tab", async () => {
    renderComposer();
    await type("/export j");
    await press("Tab");
    expect(input()).toHaveValue("/export jsonl");
  });

  it("TC-03 accepts a discovered skill command with Tab", async () => {
    renderComposer();
    await type("/skill:rev");
    await press("Tab");
    expect(input()).toHaveValue("/skill:review");
  });

  it("TC-04 completes a workspace file path with Tab", async () => {
    renderComposer();
    await type("data/pro");
    await press("Tab");
    expect(input()).toHaveValue("data/protein.csv");
    expect(input().selectionStart).toBe("data/protein.csv".length);
  });

  it("TC-05 fills the common prefix with the first Tab and opens the path list", async () => {
    renderComposer();
    await type("pro");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();

    await press("Tab");
    expect(input()).toHaveValue("protein");
    const listbox = screen.getByRole("listbox");
    expect(listbox).toHaveTextContent("Tab to complete");
    const labels = [...listbox.querySelectorAll("[role='option']")].map((option) => option.querySelector("span")?.textContent);
    expect(new Set(labels)).toEqual(new Set(["protein_structure/", "protein.csv", "protein_old.csv"]));

    await press("Tab");
    expect(input()).toHaveValue("protein_structure/");
  });

  it("accepts the highlighted path candidate with Enter instead of sending", async () => {
    renderComposer();
    await type("data/pro");
    expect(screen.getByRole("listbox")).toHaveTextContent("protein.csv");

    await press("Enter");
    expect(input()).toHaveValue("data/protein.csv");
    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it("accepts the highlighted argument candidate with Enter instead of sending", async () => {
    renderComposer();
    await type("/export j");
    expect(screen.getByRole("listbox")).toHaveTextContent("jsonl");

    await press("Enter");
    expect(input()).toHaveValue("/export jsonl");
    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it("shows no menu for an ordinary word that prefixes a root file and still sends on Enter", async () => {
    renderComposer();
    await type("protein");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();

    await press("Enter");
    expect(input()).toHaveValue("protein");
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    expect(onKeyDown.mock.calls[0][0].key).toBe("Enter");
  });

  it("TC-06 leaves Tab to the browser when nothing matches", async () => {
    renderComposer();
    await type("hello");
    await press("Tab");
    expect(input()).toHaveValue("hello");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(onKeyDown.mock.calls[0][0].defaultPrevented).toBe(false);
  });

  it("TC-07 keeps the existing @subagent mention behavior, Tab included", async () => {
    renderComposer();
    await type("@rev");
    await press("Tab");
    await waitFor(() => expect(input()).toHaveValue("@reviewer "));
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it.each([")", "]", "}", ",then"])("preserves %s after an agent mention", async (suffix) => {
    renderComposer();
    await type(`Ask (@rev${suffix} continue`, 9);
    await press("Tab");
    expect(input()).toHaveValue(`Ask (@reviewer ${suffix} continue`);
  });

  it("replaces the rest of an agent name but keeps the following punctuation and space", async () => {
    renderComposer();
    await type("Ask (@reviewer),then continue", 9);
    await press("Tab");
    expect(input()).toHaveValue("Ask (@reviewer ),then continue");

    await type("");
    await type("@reviewer tail", 4);
    await press("Tab");
    expect(input()).toHaveValue("@reviewer tail");
  });

  it("resets the active row when filtering removes the previously selected agent", async () => {
    queryClient.setQueryData(subagentsDiscoveryQuery("project").queryKey, { agents: [
      { name: "reviewer" }, { name: "researcher" }, { name: "explorer" },
    ] });
    renderComposer();
    await type("@");
    await press("ArrowDown");
    await press("ArrowDown");
    expect(screen.getAllByRole("option")[2]).toHaveAttribute("aria-selected", "true");

    await type("@re");
    expect(screen.getAllByRole("option")[0]).toHaveAttribute("aria-selected", "true");
    await press("Tab");
    expect(input()).toHaveValue("@reviewer ");
  });

  it("does not reuse a previous token's row when a new token starts at the same position", async () => {
    renderComposer();
    await type("@");
    await press("ArrowDown");
    await type("");
    await type("@");
    await press("Tab");
    expect(input()).toHaveValue("@reviewer ");
  });

  it("resets navigation when a refreshed candidate list changes order", async () => {
    renderComposer();
    await type("@");
    await press("ArrowDown");
    act(() => {
      queryClient.setQueryData(subagentsDiscoveryQuery("project").queryKey, {
        agents: [{ name: "explorer" }, { name: "reviewer" }],
      });
    });
    await settle();
    expect(screen.getAllByRole("option")[0]).toHaveAttribute("aria-selected", "true");
    await press("Tab");
    expect(input()).toHaveValue("@explorer ");
  });

  it("turns an already-complete @name into a mention even when the text does not change", async () => {
    const { container } = renderComposer("@reviewer text");
    await type("@reviewer text", 9);
    await press("Tab");
    const mirror = container.querySelector("div[aria-hidden='true']");
    await waitFor(() => expect(mirror?.querySelector("span")?.textContent).toBe("@reviewer"));
    expect(input()).toHaveValue("@reviewer text");
  });

  it("replaces the whole token when the caret sits in the middle of it", async () => {
    renderComposer();
    await type("data/proX", 8);
    await press("Tab");
    expect(input()).toHaveValue("data/protein.csv");
  });

  it("leaves Tab alone when the token already names its only candidate", async () => {
    renderComposer();
    await type("report.md");
    await press("Tab");
    expect(input()).toHaveValue("report.md");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(onKeyDown.mock.calls[0][0].defaultPrevented).toBe(false);

    // The fixture really holds that file, so the Tab above was left alone for the exact match
    // instead of for a missing candidate.
    await type("report.m");
    await press("Tab");
    expect(input()).toHaveValue("report.md");
  });

  it("shows no menu and sends when a path token already names its only file", async () => {
    renderComposer();
    await type("data/protein.csv");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();

    await press("Enter");
    expect(input()).toHaveValue("data/protein.csv");
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    expect(onKeyDown.mock.calls[0][0].key).toBe("Enter");
  });

  it("previews both argument values once Tab asks for the list", async () => {
    renderComposer();
    await type("/export ");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();

    await press("Tab");
    const labels = [...screen.getByRole("listbox").querySelectorAll("[role='option']")].map((option) => option.querySelector("span")?.textContent);
    expect(labels).toEqual(["html", "jsonl"]);
    expect(input()).toHaveValue("/export ");

    await press("Tab");
    expect(input()).toHaveValue("/export html");
  });

  it("sends while the argument list is closed and accepts its row once Tab opens it", async () => {
    renderComposer();
    await type("/export ");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();

    await press("Enter");
    expect(input()).toHaveValue("/export ");
    expect(onKeyDown).toHaveBeenCalledTimes(1);

    await press("Tab");
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    await press("Enter");
    expect(input()).toHaveValue("/export html");
    expect(onKeyDown).toHaveBeenCalledTimes(1);
  });

  it("continues a directory completion into the next level", async () => {
    renderComposer();
    await type("results/str");
    await press("Tab");
    expect(input()).toHaveValue("results/structures/");

    await type("results/structures/1abc");
    await press("Tab");
    expect(input()).toHaveValue("results/structures/1abc.pdb");
  });

  it("returns to the workspace root when the root breadcrumb is clicked", async () => {
    renderComposer();
    await type("@data/");
    const labels = () => screen.getAllByRole("option").map((option) => option.querySelector("span")?.textContent);
    await waitFor(() => expect(labels()).toEqual(["dataset.csv", "protein.csv"]));

    fireEvent.click(screen.getByRole("button", { name: "Workspace" }));

    await waitFor(() => expect(labels()).toEqual([
      "protein_structure/", "protein_structure/", "notes.md", "protein_old.csv", "protein.csv", "report.md",
    ]));
    expect(input()).toHaveValue("@data/");
  });

  it("navigates the candidate list with the arrow keys and accepts with Enter", async () => {
    renderComposer();
    await type("@");
    const listbox = screen.getByRole("listbox");
    expect(input().getAttribute("aria-activedescendant")).toBe(`${listbox.id}-option-0`);

    await press("ArrowDown");
    expect(input().getAttribute("aria-activedescendant")).toBe(`${listbox.id}-option-1`);
    await press("ArrowUp");
    expect(input().getAttribute("aria-activedescendant")).toBe(`${listbox.id}-option-0`);

    await press("ArrowDown");
    await press("Enter");
    await waitFor(() => expect(input()).toHaveValue("@explorer "));
    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it("dismisses the candidate list with Escape and keeps the typed text", async () => {
    renderComposer();
    await type("data/pro");
    expect(screen.getByRole("listbox")).toBeInTheDocument();

    await press("Escape");
    expect(input()).toHaveValue("data/pro");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("hides the list while the IME composes, refuses its keys, and shows it again once the IME releases the input", async () => {
    renderComposer();
    await type("data/pro");
    expect(screen.getByRole("listbox")).toBeInTheDocument();

    fireEvent.compositionStart(input());
    await settle();
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();

    fireEvent.keyDown(input(), { key: "Tab" });
    expect(input()).toHaveValue("data/pro");
    expect(onKeyDown).toHaveBeenCalledTimes(1);

    fireEvent.compositionEnd(input());
    // The IME keeps the keys until the tick ends, so the list stays closed with them.
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    fireEvent.keyDown(input(), { key: "Tab" });
    expect(input()).toHaveValue("data/pro");
    expect(onKeyDown).toHaveBeenCalledTimes(2);
    await settle();
    expect(screen.getByRole("listbox")).toBeInTheDocument();
  });

  it("keeps the list open when the textarea is clicked", async () => {
    renderComposer();
    await type("data/pro");
    expect(screen.getByRole("listbox")).toBeInTheDocument();

    fireEvent.pointerDown(input());
    await settle();
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    expect(input()).toHaveValue("data/pro");
  });

  it("accepts the row under the pointer with Tab", async () => {
    renderComposer();
    await type("@");
    const options = screen.getAllByRole("option");
    fireEvent.mouseEnter(options[1]);
    await settle();
    expect(screen.getAllByRole("option")[1]).toHaveAttribute("aria-selected", "true");

    await press("Tab");
    await waitFor(() => expect(input()).toHaveValue("@explorer "));
  });

  it("accepts the row under the pointer with Enter", async () => {
    renderComposer();
    await type("@");
    fireEvent.mouseEnter(screen.getAllByRole("option")[1]);
    await settle();

    await press("Enter");
    await waitFor(() => expect(input()).toHaveValue("@explorer "));
    expect(onKeyDown).not.toHaveBeenCalled();
  });

  it("keeps a dismissed list closed while the same token keeps growing", async () => {
    renderComposer();
    await type("@rev");
    expect(screen.getByRole("listbox")).toBeInTheDocument();

    await press("Escape");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();

    await type("@revi");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(input()).toHaveValue("@revi");
  });

  it("reopens a dismissed list once the token is replaced", async () => {
    renderComposer();
    await type("@rev");
    await press("Escape");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();

    await type("");
    await type("@rev");
    expect(screen.getByRole("listbox")).toBeInTheDocument();
  });

  it("brings a dismissed list back with Tab", async () => {
    renderComposer();
    await type("@rev");
    await press("Escape");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();

    await press("Tab");
    expect(screen.getByRole("listbox")).toBeInTheDocument();
    expect(input()).toHaveValue("@rev");
  });

  it("names a mixed candidate list as completions and an agents-only list as subagents", async () => {
    renderComposer();
    await type("@data/pro");
    expect(screen.getByRole("listbox", { name: "Completions" })).toBeInTheDocument();

    await type("@rev");
    expect(screen.getByRole("listbox", { name: "Subagents" })).toBeInTheDocument();
  });

  it("keeps an @file candidate inline as a structured reference", async () => {
    renderComposer();
    await type("@data/pro");
    await press("Tab");
    await waitFor(() => expect(input()).toHaveValue("@data/protein.csv "));
    expect(useUiStore.getState().workspaceReferences).toEqual([]);
    expect(input().parentElement?.querySelector("[aria-hidden='true']")?.textContent).toContain("@data/protein.csv");
  });

  it("keeps a bound file through an IME edit that arrives without an input transaction", async () => {
    renderComposer();
    await type("@data/pro");
    await press("Tab");
    await waitFor(() => expect(input()).toHaveValue("@data/protein.csv "));

    // A composition edit that reaches the composer with no beforeinput in front of it.
    const element = input();
    fireEvent.compositionStart(element);
    element.setSelectionRange(0, 0);
    fireEvent.change(element, { target: { value: "pin @data/protein.csv " } });
    fireEvent.compositionEnd(element, { data: "pin " });
    await settle();

    expect(input()).toHaveValue("pin @data/protein.csv ");
    expect(input().parentElement?.querySelector("div[aria-hidden='true'] span")?.textContent).toBe("@data/protein.csv");
  });

  it("removes an inline file and its highlighted binding with Backspace", async () => {
    const { container } = renderComposer();
    await type("@data/pro");
    await press("Tab");
    const token = "@data/protein.csv";
    expect(input()).toHaveValue(token + " ");
    expect(container.querySelector("div[aria-hidden='true'] span")?.textContent).toBe(token);
    input().setSelectionRange(token.length, token.length);
    fireEvent.select(input());
    await press("Backspace");
    expect(input()).toHaveValue(" ");
    expect(container.querySelector("div[aria-hidden='true'] span")).toBeNull();
  });

  it("keeps two independent occurrences of the same file in the text", async () => {
    const { container } = renderComposer();
    await type("@data/pro");
    await press("Tab");
    await type("@data/protein.csv and @data/pro");
    await press("Tab");
    expect(input()).toHaveValue("@data/protein.csv and @data/protein.csv ");
    expect([...container.querySelectorAll("div[aria-hidden='true'] span")].map((node) => node.textContent)).toEqual([
      "@data/protein.csv", "@data/protein.csv",
    ]);
  });

  it("lets Enter send when the list is closed", async () => {
    renderComposer();
    await type("hello");
    await press("Enter");
    expect(onKeyDown).toHaveBeenCalledTimes(1);
    expect(onKeyDown.mock.calls[0][0].key).toBe("Enter");
  });

  it("leaves every key to the IME while it composes", async () => {
    renderComposer();
    await type("/exp");
    fireEvent.compositionStart(input());
    await press("Tab");
    expect(input()).toHaveValue("/exp");
    expect(onKeyDown).toHaveBeenCalledTimes(1);

    await press("Enter");
    expect(input()).toHaveValue("/exp");
    expect(onKeyDown).toHaveBeenCalledTimes(2);
    expect(onKeyDown.mock.calls[1][0].defaultPrevented).toBe(false);
  });

  it("keeps typing when the file API fails", async () => {
    filesFail = true;
    renderComposer();
    await type("data/pro");
    expect(input()).toHaveValue("data/pro");
    await press("Tab");
    expect(input()).toHaveValue("data/pro");
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    expect(onKeyDown).toHaveBeenCalledTimes(1);
  });

  it("keeps the built-in commands when the command API fails", async () => {
    commandsFail = true;
    renderComposer();
    await type("/skill:rev");
    expect(input()).toHaveValue("/skill:rev");
    await screen.findByRole("alert");
    const failedMenu = await screen.findByRole("listbox", { name: "Completions" });
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(failedMenu.querySelector("[role='option']")).toBeNull();
    await press("Tab");
    expect(input()).toHaveValue("/skill:rev");
    expect(onKeyDown).toHaveBeenCalledTimes(1);

    await type("/exp");
    const builtins = screen.getByRole("listbox", { name: "Completions" });
    expect(builtins).toBeInTheDocument();
    expect(screen.getByText("/export")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toBeInTheDocument();
    await press("Tab");
    expect(input()).toHaveValue("/export ");
  });
});

