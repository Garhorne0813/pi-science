import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { afterEach, expect, it } from "vitest";
import { AgentSessionRegistry } from "../agent/agent-session-registry.js";
import { AgentSessionRepository } from "../agent/agent-session-repository.js";
import { workspaceIdentity } from "../../support/workspace-identity.js";
import { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { PromptRequestRepository } from "./prompt-request-repository.js";

const roots: string[] = [];
const stores: SqliteStateStore[] = [];

afterEach(async () => {
  await Promise.allSettled(stores.splice(0).map((store) => store.close()));
  await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("reconciles a prompt whose Worker committed before the Server was SIGKILLed", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-science-prompt-crash-")));
  roots.push(root);
  const cwd = join(root, "workspace");
  const databasePath = join(root, "state.sqlite");
  await mkdir(join(cwd, ".pi-science"), { recursive: true });
  const sessionId = "delivery-session";
  const clientMessageId = "delivery-id";
  const text = "The committed prompt must not be dispatched twice.";

  const childScript = `
    import { createHash } from "node:crypto";
    import { writeSync } from "node:fs";
    import { SqliteStateStore } from ${JSON.stringify(new URL("../../storage/sqlite/state-store.ts", import.meta.url).href)};
    import { SqliteCoreSessionRepo } from ${JSON.stringify(new URL("../agent/sqlite-core-session-repo.ts", import.meta.url).href)};
    import { PromptRequestRepository } from ${JSON.stringify(new URL("./prompt-request-repository.ts", import.meta.url).href)};
    import { workspaceIdentity } from ${JSON.stringify(new URL("../../support/workspace-identity.ts", import.meta.url).href)};
    import { BACKGROUND_CONTEXT } from "@earendil-works/pi-agent-core/node";
    const [path, cwd, sessionId, clientMessageId, text] = process.argv.slice(1);
    const store = new SqliteStateStore({ path });
    await store.start();
    const workspace = workspaceIdentity(cwd);
    const repo = new SqliteCoreSessionRepo(workspace, (command) => store.core(workspace, command));
    const session = await repo.create({ cwd, id: sessionId });
    const contact = BACKGROUND_CONTEXT;
    const branch = await session.createBranch("main", null, contact);
    const hash = createHash("sha256").update(text).digest("hex");
    const prompts = new PromptRequestRepository(
      { deliveryEvidence: async () => new Map() },
      "server-before-kill",
      store,
    );
    const prepared = await prompts.prepare(cwd, sessionId, clientMessageId, text);
    if (!prepared.dispatch) throw new Error("prompt was not dispatched");
    const messageId = await branch.appendMessage({
      role: "user",
      content: text,
      timestamp: Date.now(),
      client_message_id: clientMessageId,
      prompt_content_sha256: hash,
    }, contact);
    writeSync(1, "delivered:" + messageId + "\\n");
    await new Promise(() => {});
  `;
  const child = spawn(
    process.execPath,
    [
      "--import",
      "tsx",
      "--input-type=module",
      "-e",
      childScript,
      databasePath,
      cwd,
      sessionId,
      clientMessageId,
      text,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  let stdout = "";
  let stderr = "";
  child.stdout!.on("data", (chunk) => (stdout += String(chunk)));
  child.stderr!.on("data", (chunk) => (stderr += String(chunk)));
  const exit = once(child, "exit");
  try {
    const deadline = Date.now() + 30_000;
    let delivered: string | undefined;
    while (Date.now() < deadline) {
      delivered = stdout.split("\n").find((line) => line.startsWith("delivered:"));
      if (delivered) break;
      if (child.exitCode !== null || child.signalCode !== null) break;
      await delay(10);
    }
    expect(
      delivered,
      `child failed to deliver\nstdout:\n${stdout}\nstderr:\n${stderr}`,
    ).toBeDefined();
    child.kill("SIGKILL");
    expect(await exit).toEqual([null, "SIGKILL"]);
    const durableMessageId = delivered!.slice("delivered:".length);
    expect(durableMessageId).not.toBe("");

    const store = new SqliteStateStore({ path: databasePath, separateReader: true });
    stores.push(store);
    await store.start();
    const history = new AgentSessionRepository(new AgentSessionRegistry(store), store);
    const prompts = new PromptRequestRepository(history, "server-after-kill", store);
    await expect(prompts.prepare(cwd, sessionId, clientMessageId, text)).resolves.toMatchObject({
      dispatch: false,
      status: {
        status: "persisted",
        client_message_id: clientMessageId,
        durable_message_id: durableMessageId,
      },
    });
    const workspace = workspaceIdentity(cwd);
    expect(
      await store.get(
        `SELECT status, durable_message_id FROM prompt_delivery_receipts
          WHERE workspace_path = ? AND session_id = ? AND client_message_id = ?`,
        [workspace, sessionId, clientMessageId],
      ),
    ).toEqual({ status: "persisted", durable_message_id: durableMessageId });
    expect(
      await store.get(
        `SELECT count(*) AS count FROM core_entries
          WHERE workspace_path = ? AND session_id = ? AND entry_type = 'message'
            AND json_extract(payload_json, '$.message.client_message_id') = ?`,
        [workspace, sessionId, clientMessageId],
      ),
    ).toEqual({ count: 1 });
    expect(await store.all("PRAGMA integrity_check")).toEqual([{ integrity_check: "ok" }]);
    expect(await store.all("PRAGMA foreign_key_check")).toEqual([]);
  } finally {
    if (child.exitCode === null && child.signalCode === null) {
      const done = once(child, "exit");
      child.kill("SIGKILL");
      await done.catch(() => undefined);
    }
  }
}, 60_000);
