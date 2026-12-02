import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { workspaceFile } from "../storage/persistence.js";

export function sessionFixturePath(cwd: string, id: string) {
  return workspaceFile(
    cwd,
    join(
      "agent-sessions",
      `--${cwd.replace(/^[/\\]/, "").replace(/[/\\:]/g, "-")}--`,
      `2026-07-23_${id}.jsonl`,
    ),
  );
}

export async function writeSessionFixture(
  cwd: string,
  id: string,
  messages: Array<{
    id: string;
    message: Record<string, unknown>;
  }>,
) {
  const path = sessionFixturePath(cwd, id);
  await mkdir(dirname(path), { recursive: true });
  const createdAt = Date.parse("2026-07-23T00:00:00.000Z");
  let seq = 0;
  const writes: Array<Record<string, unknown>> = [];
  messages.forEach((item, index) => {
    const timestamp = createdAt + (index + 1) * 1000;
    writes.push({
      kind: "entry",
      type: "message",
      id: item.id,
      parentId: messages[index - 1]?.id ?? null,
      timestamp,
      seq: ++seq,
      message: { timestamp, ...item.message },
    });
    if (item.message.usage)
      writes.push({
        kind: "usage",
        id: `usage-${item.id}`,
        entryId: item.id,
        adjustment: false,
        seq: ++seq,
        usage: item.message.usage,
      });
  });
  writes.push({
    kind: "value",
    op: "set",
    namespace: "pi.branch.tip",
    key: "main",
    seq: ++seq,
    value: messages.at(-1)?.id ?? null,
  });
  await writeFile(
    path,
    JSON.stringify({ v: 4, kind: "header", id, storageVersion: 1, createdAt, cwd }) +
      "\n" +
      JSON.stringify(writes) +
      "\n",
  );
}
