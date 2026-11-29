import { describe, expect, it } from "vitest";
import { visibleUserMessage } from "../files/file-references";
import { injectSubagentMentions, stripSubagentMentionBlock, type SubagentMention } from "./subagent-mentions";

const mention = (name: string, start = 0): SubagentMention => ({ id: name, name, start, end: start + name.length + 1 });

describe("subagent mentions", () => {
  it("leaves role names in plain text alone when no recipient was selected", () => {
    const message = "What does @reviewer do?";
    expect(injectSubagentMentions(message, [])).toBe(message);
  });

  it("adds a deduplicated delegation block and keeps it out of the visible message", () => {
    const message = injectSubagentMentions("@reviewer @reviewer inspect this", [mention("reviewer"), mention("reviewer", 10)]);
    expect(message.match(/- "reviewer"/g)).toHaveLength(1);
    expect(message).toContain("Use the subagent tool with these exact role names");
    expect(visibleUserMessage(message)).toBe("@reviewer @reviewer inspect this");
  });

  it("supports runtime-qualified names and ignores unsafe names", () => {
    const message = injectSubagentMentions("hello", [mention("Science.Auditor"), mention("auto-research/reviewer"), mention("bad name"), mention("../reviewer")]);
    expect(message).toContain('- "Science.Auditor"');
    expect(message).toContain('- "auto-research/reviewer"');
    expect(message).not.toContain("bad name");
    expect(message).not.toContain("../reviewer");
    expect(stripSubagentMentionBlock("hello")).toBe("hello");
  });
});
