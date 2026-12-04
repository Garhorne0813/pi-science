import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { AgentSessionRegistry } from "../agent/agent-session-registry.js";
import { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { PromptRequestRepository } from "./prompt-request-repository.js";
import { SteerRequestLedger } from "./steer-request-ledger.js";

it("keeps session ownership and fences unconfirmed deliveries after SIGKILL", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pi-delivery-crash-")));
  const workspace = join(root, "workspace");
  const alias = join(root, "alias");
  const databasePath = join(root, "state.sqlite");
  const session = "session";
  const promptId = "prompt-id";
  const steerId = "steer-id";
  const repository = new SqliteStateStore({ path: databasePath, separateReader: true });
  let child: ReturnType<typeof spawn> | undefined;
  try {
    await mkdir(workspace);
    await symlink(workspace, alias, "junction");
    child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        "--input-type=module",
        "-e",
        `
          import { AgentSessionRegistry } from ${JSON.stringify(new URL("../agent/agent-session-registry.ts", import.meta.url).href)};
          import { SqliteStateStore } from ${JSON.stringify(new URL("../../storage/sqlite/state-store.ts", import.meta.url).href)};
          import { PromptRequestRepository } from ${JSON.stringify(new URL("./prompt-request-repository.ts", import.meta.url).href)};
          import { SteerRequestLedger } from ${JSON.stringify(new URL("./steer-request-ledger.ts", import.meta.url).href)};
          const [path, cwd, session, promptId, steerId] = process.argv.slice(1);
          const store = new SqliteStateStore({ path });
          await store.start();
          const registry = new AgentSessionRegistry(store);
          await registry.register(cwd, session, "transcript", { purpose: "review", parentSessionId: "parent" });
          await registry.markDeleted(cwd, session, "transcript");
          const prompts = new PromptRequestRepository({ deliveryEvidence: async () => new Map() }, "before", store);
          const steers = new SteerRequestLedger(store);
          const prompt = await prompts.prepare(cwd, session, promptId, "request");
          const steer = await steers.claim(cwd, session, steerId, "request");
          if (!prompt.dispatch || !steer.dispatch || !(await steers.begin(cwd, session, steerId, steer.attemptId))) {
            throw new Error("Could not prepare test deliveries");
          }
          process.stdout.write("committed");
        `,
        databasePath,
        alias,
        session,
        promptId,
        steerId,
      ],
      { stdio: ["ignore", "pipe", "inherit"] },
    );
    const exit = once(child, "exit");
    const committed = once(child.stdout!, "data").then(([chunk]) => String(chunk));
    expect(await Promise.race([committed, exit])).toBe("committed");
    child.kill("SIGKILL");
    expect(await exit).toEqual([null, "SIGKILL"]);

    await repository.start();
    const registry = new AgentSessionRegistry(repository);
    expect(await registry.get(workspace, session)).toEqual({
      backend: "agent-core",
      state: "deleted",
      target: "transcript",
      purpose: "review",
      parentSessionId: "parent",
    });
    await expect(registry.register(workspace, session, "different")).rejects.toThrow("deleted");
    expect(await registry.get(root, session)).toBeUndefined();
    const prompts = new PromptRequestRepository(
      { deliveryEvidence: async () => new Map() },
      "after",
      repository,
    );
    expect(await prompts.prepare(workspace, session, promptId, "request")).toMatchObject({
      dispatch: false,
      status: { status: "indeterminate" },
    });
    const steers = new SteerRequestLedger(repository);
    expect(await steers.claim(workspace, session, steerId, "request", true)).toMatchObject({
      dispatch: false,
      status: "indeterminate",
    });
    const receipt = (await steers.status(workspace, session, steerId))!;
    expect(
      await steers.reconcile(workspace, session, steerId, receipt, async () => ({
        success: true,
        data: { accepted: true },
      })),
    ).toMatchObject({ status: "accepted" });
    expect(await repository.get("PRAGMA integrity_check")).toEqual({ integrity_check: "ok" });
  } finally {
    if (child && child.exitCode === null && child.signalCode === null) {
      const exit = once(child, "exit");
      child.kill("SIGKILL");
      await exit.catch(() => undefined);
    }
    await repository.close();
    await rm(root, { recursive: true, force: true });
  }
}, 15_000);
