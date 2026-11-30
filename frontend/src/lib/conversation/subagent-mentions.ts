export interface SubagentMention {
  id: string;
  name: string;
  start: number;
  end: number;
}

const SUBAGENT_BLOCK = /<subagent_mentions>[\s\S]*?<\/subagent_mentions>\s*/g;
export const VALID_SUBAGENT = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}(?:\/[A-Za-z0-9][A-Za-z0-9_.-]{0,127})?$/;

export function injectSubagentMentions(message: string, mentions: SubagentMention[]): string {
  const names = [...new Set(mentions.map((mention) => mention.name).filter((name) => VALID_SUBAGENT.test(name)))];
  if (names.length === 0) return message;
  const list = names.map((name) => `- ${JSON.stringify(name)}`).join("\n");
  return `${message}\n\n<subagent_mentions>\nThe user explicitly selected the subagents below for delegation. Use the subagent tool with these exact role names. Give each selected role a bounded part of the request or an independent perspective when the request calls for one. Follow dependencies between tasks and tell the user if a selected role is unavailable. The parent coordinates the work and synthesizes the results.\n${list}\n</subagent_mentions>`.trim();
}

export function stripSubagentMentionBlock(message: string): string {
  return message.replace(SUBAGENT_BLOCK, "").trim();
}
