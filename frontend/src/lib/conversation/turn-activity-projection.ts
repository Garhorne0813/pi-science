import type { AgentMessageBlock, ThinkingBlock, ToolCallBlock } from "../../types/thread";
import { activityPolicy } from "./activity-policy";
import { groupActivityBlocks } from "./activity-groups";
import { parseSuggestions } from "./suggestions";

export type ActivityBlock = AgentMessageBlock | ThinkingBlock | ToolCallBlock;

export function projectTurnActivity(blocks: ActivityBlock[]) {
  const tools: ToolCallBlock[] = [];
  const activities: ActivityBlock[] = [];
  const traceBlocks: ActivityBlock[] = [];
  const visibleToolIds = new Set<string>();
  let failureCount = 0;
  for (const block of blocks) {
    if (block.kind === "tool") {
      tools.push(block);
      if (!activityPolicy(block).visibleInExecutionTrace) continue;
      visibleToolIds.add(block.id);
      if (block.status === "error" || block.statusHistory?.includes("error")) failureCount++;
    } else if (block.kind === "agent") {
      if (!parseSuggestions(block.parts.map((part) => part.text).join("")).clean.trim()) continue;
    } else if (!block.parts.some((part) => part.text.trim())) continue;
    activities.push(block);
    if (block.kind !== "agent" || block.presentationRole !== "final") traceBlocks.push(block);
  }
  return {
    tools,
    activities,
    traceBlocks,
    groups: groupActivityBlocks(blocks, visibleToolIds),
    traceGroups: groupActivityBlocks(traceBlocks, visibleToolIds),
    failureCount,
  };
}
