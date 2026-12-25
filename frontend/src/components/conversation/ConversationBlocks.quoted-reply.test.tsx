import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { renderBlocks } from "./ConversationBlocks";
import i18n from "../../i18n";
import type { CodeRunner } from "../markdown-viewer/MarkdownViewer";
import type { AgentMessageBlock, ThreadBlock } from "../../types/thread";
import { composeQuotedPrompt } from "../../lib/conversation/quoted-message";

const codeRunner: CodeRunner = { cwd: "proj", sessionId: "s1" };
const quote = { source: { role: "agent" as const, blockId: "a1" }, kind: "selection" as const, text: "then report." };

const agent = (id: string, turnId: string, text: string): AgentMessageBlock => ({ kind: "agent", id, turnId, parts: [{ id: `${id}-p0`, text }] });
const user = (id: string, turnId: string, text: string): ThreadBlock => ({ kind: "user", id, turnId, text });

beforeAll(async () => { await i18n.changeLanguage("en"); });
afterEach(() => { cleanup(); });

describe("a sent quoted reply", () => {
  it("shows the quoted text and the question, not the machine block", () => {
    render(<div>{renderBlocks([agent("a1", "t1", "Read the log twice, then report."), user("u1", "t1", composeQuotedPrompt(quote, "why twice?"))], codeRunner)}</div>);

    expect(screen.getByText("then report.")).toBeTruthy();
    expect(screen.getByText("why twice?")).toBeTruthy();
    expect(screen.queryByText(/<quoted_message/)).toBeNull();
    expect(screen.getByText("Assistant · Selected text")).toBeTruthy();
  });

  it("anchors both messages so a pending quote can find its source", () => {
    const { container } = render(<div>{renderBlocks([agent("a1", "t1", "Read the log twice, then report."), user("u1", "t1", "why twice?")], codeRunner)}</div>);
    expect(container.querySelector("#agent-msg-a1")).toBeTruthy();
    expect(container.querySelector("#user-msg-u1")).toBeTruthy();
  });

  it("renders a workbench residue quote as a readable summary while keeping the raw payload in the prompt", () => {
    const raw = JSON.stringify({
      workbenchId: "board-9",
      revision: 4,
      panelId: "p1",
      source: { path: "mol/sample.pdb", sha256: "12345678abcdef" },
      referencePosition: 100,
      inputs: [{ panelId: "p1" }],
      residue: { chain: "C", authSeq: 101, insCode: "", residueName: "ASP" },
    }, null, 2);
    const workbenchQuote = { source: { role: "workbench" as const, blockId: "p1" }, kind: "selection" as const, text: raw };
    const prompt = composeQuotedPrompt(workbenchQuote, "why this residue?");
    expect(prompt).toContain(raw);
    render(<div>{renderBlocks([user("u1", "t1", prompt)], codeRunner)}</div>);

    expect(screen.getByText("ASP 101")).toBeTruthy();
    expect(screen.getByText("Chain C")).toBeTruthy();
    expect(screen.getByText("Ref 100")).toBeTruthy();
    expect(screen.getByText("sample.pdb")).toBeTruthy();
    expect(screen.getByText("v4")).toBeTruthy();
    const rawNode = (_: string, node: Element | null) => node?.tagName === "PRE" && node.textContent === raw;
    expect(screen.queryByText(rawNode)).toBeNull();
    expect(screen.getByText("why this residue?")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Show full text" }));
    expect(screen.getByText(rawNode)).toBeTruthy();
  });
});
