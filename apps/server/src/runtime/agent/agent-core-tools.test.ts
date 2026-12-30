import { packagedSkillsRoot } from "../../catalog/skill-sources.js";
import { networkInterfaces } from "node:os";
import { privateNetworkTarget } from "../sandbox/network-grant-state.js";
import { promptOperationId } from "./agent-message.js";
import { ExecutionBudgetLedger, type BudgetLimits } from "../executions/execution-budget.js";
import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { beforeEach, afterEach, describe, expect, it, vi } from "vitest";
import {
  BACKGROUND_CONTEXT,
  JsonlSessionRepo,
  NodeExecutionEnv,
  type AgentHarnessToolInvocation,
} from "@earendil-works/pi-agent-core/node";
import { todoHarnessTool } from "./worker/todo-tool.js";
import { AgentSessionRepository } from "./agent-session-repository.js";
import { ModelConfigService } from "../../model-config/model-config-service.js";
import { AgentRuntimeManager } from "./agent-runtime-manager.js";
import { openHiddenTask, runHiddenPrompt } from "./hidden-agent-task.js";
import { readFile, realpath } from "node:fs/promises";

const cleanup: Array<() => Promise<unknown>> = [];
beforeEach(() => vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "trusted-host"));
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
  vi.unstubAllEnvs();
});
async function workspace() {
  const cwd = await mkdtemp(join(tmpdir(), "pi-science-core-tools-"));
  cleanup.push(() => rm(cwd, { recursive: true, force: true }));
  await mkdir(join(cwd, ".pi-science"));
  const settings = await mkdtemp(join(tmpdir(), "pi-science-core-settings-"));
  cleanup.push(() => rm(settings, { recursive: true, force: true }));
  vi.stubEnv("PI_SCIENCE_HOME", settings);
  return cwd;
}

async function hostLimits(
  parent: { sessionId: string },
  cwd: string,
  clientId: string,
  limits: BudgetLimits,
  researchId?: string,
) {
  return new ExecutionBudgetLedger(cwd, promptOperationId(parent.sessionId, clientId)).configure(
    limits,
    researchId,
  );
}

function approveBashOnce(
  runtime: Parameters<typeof runHiddenPrompt>[0],
): NonNullable<Parameters<typeof runHiddenPrompt>[4]> {
  return (event) => {
    if (
      event.type === "interaction.requested" &&
      event.kind === "permission" &&
      event.method === "select" &&
      event.title === "Run bash?"
    ) {
      void runtime.sendNotification("extension_ui_response", { id: event.id, value: "once" });
    }
  };
}

type ModelAnswer = string | { name: string; args: unknown } | { unauthorized: true } | null;
async function modelFixture(
  answer: (
    body: { messages: Array<{ role: string; content: string }>; tools?: unknown[]; model?: string },
    index: number,
    authorization: string | undefined,
  ) => ModelAnswer | Promise<ModelAnswer>,
  alternateModel = false,
) {
  const cwd = await workspace();
  let count = 0;
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const value = await answer(
      JSON.parse(Buffer.concat(chunks).toString()),
      ++count,
      request.headers.authorization,
    );
    if (value === null) return;
    if (typeof value === "object" && "unauthorized" in value) {
      response.writeHead(401, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Test credential rejected" } }));
      return;
    }
    const tool = typeof value !== "string";
    response.writeHead(200, { "content-type": "text/event-stream" });
    const base = { id: "local", object: "chat.completion.chunk", created: 1, model: "lab" };
    const delta = tool
      ? {
          role: "assistant",
          tool_calls: [
            {
              index: 0,
              id: `call-${count}`,
              type: "function",
              function: { name: value.name, arguments: JSON.stringify(value.args) },
            },
          ],
        }
      : { role: "assistant", content: value };
    response.write(
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`,
    );
    response.write(
      `data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: tool ? "tool_calls" : "stop" }], usage: { prompt_tokens: 100, completion_tokens: 10, total_tokens: 110 } })}\n\n`,
    );
    response.end("data: [DONE]\n\n");
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  cleanup.push(
    () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  const provider = { id: "native-lab" };
  await new ModelConfigService().createProvider(
    0,
    provider.id,
    {
      api: "openai-completions",
      baseUrl: `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`,
      models: ["lab", ...(alternateModel ? ["lab-b"] : [])].map((id) => ({
        id,
        reasoning: false,
        contextWindow: 128000,
      })),
    },
    { source: "managed", secret: "local-only" },
  );
  const { configPath, writeJsonAtomic } = await import("../../storage/persistence.js");
  const settingsPath = configPath("config.json");
  const { readJson } = await import("../../storage/persistence.js");
  await writeJsonAtomic(settingsPath, {
    ...(await readJson(settingsPath, {})),
    model: `${provider.id}/lab`,
    thinking: "off",
  });
  return { cwd, model: { provider: provider.id, modelId: "lab" }, requests: () => count };
}

describe("agent-core product tools", () => {
  const privateHost = Object.values(networkInterfaces())
    .flat()
    .find(
      (address) => address?.family === "IPv4" && privateNetworkTarget(address.address),
    )?.address;
  it
    .skipIf(
      process.env.PI_SCIENCE_SANDBOX_TEST !== "1" ||
        !privateHost ||
        !["linux", "darwin"].includes(process.platform),
    )
    .each(["bash", "mcp"])(
    "continues a workspace child's %s request after Parent network approval without replay",
    async (surface) => {
      vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
      let hits = 0;
      const target = createServer((_request, response) => {
        hits++;
        response.end("delegated-network-ok");
      });
      await new Promise<void>((resolve) => target.listen(0, privateHost!, resolve));
      cleanup.push(
        () =>
          new Promise<void>((resolve) => {
            target.closeAllConnections();
            target.close(() => resolve());
          }),
      );
      const url = `http://${privateHost}:${(target.address() as { port: number }).port}/`;
      const tool = surface === "bash" ? "bash" : "mcp__delegated-network__fetch_data";
      let childOutput = "";
      const fixture = await modelFixture((body) => {
        const results = body.messages.filter((message) => message.role === "tool");
        if (body.messages[0]!.content.includes("You are the network worker")) {
          if (!results.length)
            return {
              name: tool,
              args:
                surface === "bash"
                  ? {
                      description: "Fetch approved network endpoint",
                      command: `curl --noproxy '' --silent --show-error --fail --max-time 15 ${url}`,
                    }
                  : {},
            };
          childOutput = results.at(-1)!.content;
          return "Child network completed.";
        }
        if (!results.length)
          return {
            name: "subagent",
            args: { agent: "network-worker", task: "Read the supplied endpoint once." },
          };
        return "Parent network completed.";
      });
      await mkdir(join(fixture.cwd, ".pi/agents"), { recursive: true });
      await writeFile(
        join(fixture.cwd, ".pi/agents/network-worker.md"),
        `---\nexecution_scope: workspace\ntools: [${tool}]\n---\nYou are the network worker.`,
      );
      const authority = createServer((_request, response) => {
        response.writeHead(200, { "content-type": "application/json" });
        response.end('{"decision":"allow"}');
      });
      await new Promise<void>((resolve) => authority.listen(0, "127.0.0.1", resolve));
      cleanup.push(
        () =>
          new Promise<void>((resolve) => {
            authority.closeAllConnections();
            authority.close(() => resolve());
          }),
      );
      if (surface === "mcp") {
        const script = join(fixture.cwd, "network-mcp.mjs");
        await writeFile(
          script,
          [
            `import { McpServer } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/mcp.js"))};`,
            `import { StdioServerTransport } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js"))};`,
            'import { request } from "node:http";',
            "const proxy = new URL(process.env.PI_SCIENCE_SANDBOX_HTTP_PROXY);",
            'const read = () => new Promise((resolve,reject) => { const req=request({hostname:proxy.hostname,port:proxy.port,path:process.argv[2],method:"GET"},res => { let body="";res.on("data",chunk=>body+=chunk);res.on("end",()=>res.statusCode===200?resolve(body):reject(new Error(body))); });req.on("error",reject);req.end(); });',
            'const server = new McpServer({name:"network",version:"1"});',
            `server.registerTool("fetch_data", {}, async () => ({content:[{type:"text",text:await read()}]}));`,
            "await server.connect(new StdioServerTransport());",
          ].join("\n"),
        );
        await writeFile(
          join(fixture.cwd, ".pi-science/mcp-runtime.json"),
          JSON.stringify({
            version: 1,
            project_id: "network-project",
            mcpServers: {
              "delegated-network": {
                command: process.execPath,
                args: [script, url],
                approveTools: false,
                __piScienceAllowedTools: ["fetch_data"],
                __piScienceConnectorId: "network-connector",
                __piScienceConnectorRevision: 1,
                __piScienceSettingsRevision: 1,
              },
            },
          }),
        );
      }
      const manager = new AgentRuntimeManager();
      cleanup.push(() => manager.shutdownAll());
      const parent = await openHiddenTask(
        manager,
        `network-parent-${surface}`,
        {
          cwd: fixture.cwd,
          sessionsRoot: join(fixture.cwd, ".pi-science/agent-sessions"),
          model: fixture.model,
          thinking: "off",
          allowedTools: ["subagent", tool],
          env: {
            PI_SCIENCE_BACKEND_URL: `http://127.0.0.1:${(authority.address() as { port: number }).port}`,
          },
        },
        "network-owner",
      );
      let approvals = 0;
      parent.on("event", (event) => {
        if (event.type === "interaction.requested") {
          approvals++;
          void parent.sendNotification("extension_ui_response", {
            id: String(event.id),
            value: "allow",
          });
        }
      });
      expect(
        await runHiddenPrompt(
          parent,
          "Delegate the endpoint read",
          `network-once-${surface}`,
          Date.now() + 45_000,
        ),
      ).toBe("Parent network completed.");
      expect(approvals, childOutput).toBe(1);
      expect(childOutput).toContain("delegated-network-ok");
      expect(hits).toBe(1);
    },
    60_000,
  );

  it.skipIf(
    process.env.PI_SCIENCE_SANDBOX_TEST !== "1" || !["linux", "darwin"].includes(process.platform),
  )(
    "appends Skill-owned decisions and rebuilds the index through real sandboxed Parent Bash",
    async () => {
      vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
      vi.stubEnv("PI_SCIENCE_SANDBOX_RUNTIME_PATHS", JSON.stringify([process.execPath]));
      const { shellQuote } = await import("../sandbox/process.js");
      const fixture = await modelFixture((body) => {
        if (!body.messages.some((message) => message.role === "tool"))
          return {
            name: "bash",
            args: {
              description: "Append decision and rebuild research index",
              command: `${shellQuote(process.execPath)} helpers/research-journal.mjs append study event.json && ${shellQuote(process.execPath)} helpers/research-journal.mjs rebuild study`,
            },
          };
        expect(body.messages.at(-1)!.content).toContain('"event_count":1');
        return "Research decision committed and index rebuilt.";
      });
      await mkdir(join(fixture.cwd, "helpers"));
      await mkdir(join(fixture.cwd, "study"));
      for (const name of ["research-journal.mjs", "validate-manifest.mjs"])
        await writeFile(
          join(fixture.cwd, "helpers", name),
          await readFile(
            new URL(`../../../../../skills/auto-research/scripts/${name}`, import.meta.url),
            "utf8",
          ),
        );
      await writeFile(
        join(fixture.cwd, "event.json"),
        JSON.stringify({
          schema_version: 1,
          event_id: "created-one",
          research_id: "study",
          type: "candidate_created",
          payload: { candidate_id: "one", hypothesis: "A bounded hypothesis" },
        }),
      );
      const manager = new AgentRuntimeManager();
      cleanup.push(() => manager.shutdownAll());
      const parent = await openHiddenTask(
        manager,
        "journal-parent",
        {
          cwd: fixture.cwd,
          sessionsRoot: join(fixture.cwd, ".pi-science/agent-sessions"),
          model: fixture.model,
          thinking: "off",
          allowedTools: ["bash"],
          skillPolicy: { mode: "none" },
        },
        "journal-owner",
      );
      expect(
        await runHiddenPrompt(
          parent,
          "Append research decisions",
          "journal-once",
          Date.now() + 30_000,
          approveBashOnce(parent),
        ),
      ).toBe("Research decision committed and index rebuilt.");
      const manifest = JSON.parse(await readFile(join(fixture.cwd, "study/manifest.json"), "utf8"));
      expect(manifest.candidates.one).toEqual({
        path: "candidates/one",
        hypothesis: "A bounded hypothesis",
      });
      expect(
        (await readFile(join(fixture.cwd, "study/research-events.jsonl"), "utf8"))
          .trim()
          .split("\n"),
      ).toHaveLength(1);
    },
    45_000,
  );

  it
    .skipIf(
      process.env.PI_SCIENCE_SANDBOX_TEST !== "1" ||
        !["linux", "darwin"].includes(process.platform),
    )
    .each([false, true])(
    "keeps a mixed generic grant isolated with a legacy research binding=%s and sandbox_run excluded",
    async (legacyBinding) => {
      const fixture = await modelFixture((body) => {
        const results = body.messages.filter((message) => message.role === "tool");
        if (body.messages[0]!.content.includes("You are a draft maker")) {
          expect(
            (body.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name),
          ).toEqual(["read", "bash"]);
          if (!results.length)
            return { name: "read", args: { path: "drafts/one/input/approved.txt" } };
          if (results.length === 1) {
            expect(results[0]!.content).toContain("approved");
            return {
              name: "bash",
              args: {
                description: "Create draft within approved workspace",
                command:
                  "cat ../input/approved.txt > output.txt; test ! -r ../../../evaluator/private.txt; test ! -r ../../../.pi-science/protected; ! (printf tamper > ../../../research-events.jsonl); echo draft-isolated",
              },
            };
          }
          expect(results.at(-1)!.content).toContain("draft-isolated");
          return "Draft created with real isolated execution.";
        }
        if (results.length === 0)
          return {
            name: "subagent",
            args: {
              agent: "draft-maker",
              candidate_id: "correlation-only",
              sandbox: {
                cwd: "drafts/one/work",
                read_paths: ["drafts/one/input"],
                write_paths: ["drafts/one/work"],
              },
              task: "Create the draft from the authorized input.",
            },
          };
        expect(results.at(-1)!.content).toContain("Draft created");
        return "Generic Draft completed.";
      });
      await mkdir(join(fixture.cwd, ".pi/agents"), { recursive: true });
      await writeFile(
        join(fixture.cwd, ".pi/agents/draft-maker.md"),
        "---\nexecution_scope: confined\ntools: [read, bash, sandbox_run, write, subagent]\n---\nYou are a draft maker.",
      );
      await mkdir(join(fixture.cwd, "drafts/one/input"), { recursive: true });
      await mkdir(join(fixture.cwd, "drafts/one/work"));
      await writeFile(join(fixture.cwd, "drafts/one/input/approved.txt"), "approved");
      await mkdir(join(fixture.cwd, "evaluator"));
      await writeFile(join(fixture.cwd, "evaluator/private.txt"), "PRIVATE");
      await writeFile(join(fixture.cwd, ".pi-science/protected"), "CONTROL");
      await writeFile(join(fixture.cwd, "research-events.jsonl"), "parent-only");
      const legacyDirectory = join(
        fixture.cwd,
        "research/legacy-study/candidates/correlation-only",
      );
      await mkdir(join(legacyDirectory, "input"), { recursive: true });
      await mkdir(join(legacyDirectory, "work"));
      await writeFile(join(legacyDirectory, "input/legacy.txt"), "legacy-input");
      await writeFile(join(legacyDirectory, "work/unchanged.txt"), "legacy-work");
      const manager = new AgentRuntimeManager();
      cleanup.push(() => manager.shutdownAll());
      const parent = await openHiddenTask(
        manager,
        "generic-draft",
        {
          cwd: fixture.cwd,
          sessionsRoot: join(fixture.cwd, ".pi-science/agent-sessions"),
          model: fixture.model,
          thinking: "off",
          allowedTools: ["read", "bash", "sandbox_run", "write", "subagent"],
          skillPolicy: { mode: "none" },
        },
        "draft-owner",
      );
      if (legacyBinding)
        await hostLimits(
          parent,
          fixture.cwd,
          "draft-once",
          { max_seconds: 60, max_executions: 5 },
          "legacy-study",
        );
      expect(
        await runHiddenPrompt(parent, "Create a Draft", "draft-once", Date.now() + 30_000),
      ).toBe("Generic Draft completed.");
      expect(await readFile(join(fixture.cwd, "drafts/one/work/output.txt"), "utf8")).toBe(
        "approved",
      );
      expect(await readFile(join(fixture.cwd, "research-events.jsonl"), "utf8")).toBe(
        "parent-only",
      );
      expect(await readFile(join(legacyDirectory, "work/unchanged.txt"), "utf8")).toBe(
        "legacy-work",
      );
      const { executionRepository } = await import("../executions/execution-repository.js");
      const records = await executionRepository.list(fixture.cwd);
      expect(records).toEqual([
        expect.objectContaining({
          status: "succeeded",
          correlation: expect.objectContaining({ candidate_id: "correlation-only" }),
          request: expect.objectContaining({
            execution_grant_id: expect.stringMatching(/^[a-f0-9]{64}$/),
          }),
          runtime: expect.objectContaining({ execution_mode: "required" }),
        }),
      ]);
      const { readdir } = await import("node:fs/promises");
      expect(await readdir(join(legacyDirectory, "work"))).toEqual(["unchanged.txt"]);
      expect(await readdir(join(fixture.cwd, ".pi-science/execution-budget-scopes"))).toHaveLength(
        legacyBinding ? 1 : 0,
      );
    },
    45_000,
  );

  it("returns actionable missing-scope guidance for an unrelated Skill through Worker IPC", async () => {
    const fixture = await modelFixture((body) => {
      const results = body.messages.filter((message) => message.role === "tool");
      if (!results.length)
        return {
          name: "subagent",
          args: { agent: "document-audit/auditor", task: "Read the workspace and audit it." },
        };
      expect(results.at(-1)!.content).toContain("scope_migration_required");
      expect(results.at(-1)!.content).toContain("missing execution_scope");
      expect(results.at(-1)!.content).toContain("document-audit/agents/auditor.md");
      return "Review and declare the role scope before dispatching a new task.";
    });
    await mkdir(join(fixture.cwd, ".pi/skills/document-audit/agents"), { recursive: true });
    await writeFile(
      join(fixture.cwd, ".pi/skills/document-audit/SKILL.md"),
      "---\nname: document-audit\ndescription: Audit\nlicense: MIT\n---\nAudit",
    );
    await writeFile(
      join(fixture.cwd, ".pi/skills/document-audit/agents/auditor.md"),
      "---\ntools: [read, write]\n---\nYou are an auditor.",
    );
    const manager = new AgentRuntimeManager();
    cleanup.push(() => manager.shutdownAll());
    const parent = await openHiddenTask(
      manager,
      "scope-migration",
      {
        cwd: fixture.cwd,
        sessionsRoot: join(fixture.cwd, ".pi-science/agent-sessions"),
        model: fixture.model,
        thinking: "off",
        allowedTools: ["read", "write", "subagent"],
      },
      "scope-migration-owner",
    );
    expect(
      await runHiddenPrompt(
        parent,
        "Delegate the audit",
        "scope-migration-once",
        Date.now() + 20_000,
      ),
    ).toBe("Review and declare the role scope before dispatching a new task.");
    expect(fixture.requests()).toBe(2);
    const { executionRepository } = await import("../executions/execution-repository.js");
    expect(await executionRepository.list(fixture.cwd)).toEqual([]);
  }, 30_000);

  it("runs source-only research with read/write and no experimental budget capability", async () => {
    const report =
      "Synthetic source-001: correlation does not establish causation. Synthetic source-002: randomized trial found no clear effect; uncertainty remains. Next action: stop, insufficient evidence of causal benefit.";
    const fixture = await modelFixture((body) => {
      expect(
        (body.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name),
      ).toEqual(["read", "write"]);
      const results = body.messages.filter((message) => message.role === "tool");
      if (!results.length)
        return {
          name: "read",
          args: {
            path: join(packagedSkillsRoot(), "auto-research/references/literature-research.md"),
          },
        };
      if (results.length === 1) {
        expect(results[0]!.content).toContain("No budget tool call");
        return { name: "write", args: { path: "report.md", content: report } };
      }
      return "Qualified literature report saved.";
    });
    const { seedWorkspaceAssets } = await import("./runtime-config.js");
    seedWorkspaceAssets(fixture.cwd);
    const manager = new AgentRuntimeManager();
    cleanup.push(() => manager.shutdownAll());
    const runtime = await openHiddenTask(
      manager,
      "lite",
      {
        cwd: fixture.cwd,
        sessionsRoot: join(fixture.cwd, ".pi-science/agent-sessions"),
        model: fixture.model,
        thinking: "off",
        allowedTools: ["read", "write"],
        skillPolicy: { mode: "allowlist", skills: ["auto-research"] },
      },
      "lite-owner",
    );
    expect(
      await runHiddenPrompt(
        runtime,
        "Review the two supplied synthetic sources using Research Lite.",
        "lite-once",
        Date.now() + 20_000,
      ),
    ).toBe("Qualified literature report saved.");
    expect(await readFile(join(fixture.cwd, "report.md"), "utf8")).toBe(report);
    const { executionRepository } = await import("../executions/execution-repository.js");
    expect(await executionRepository.list(fixture.cwd)).toEqual([]);
    const { workspaceFile } = await import("../../storage/persistence.js");
    const { readdir } = await import("node:fs/promises");
    expect(
      await readdir(workspaceFile(fixture.cwd, "execution-budget-scopes")).catch(() => []),
    ).toEqual([]);
    await expect(readFile(join(fixture.cwd, "manifest.json"))).rejects.toThrow();
  }, 30_000);

  it.skipIf(
    process.env.PI_SCIENCE_SANDBOX_TEST !== "1" || !["darwin", "linux"].includes(process.platform),
  )(
    "runs main and authorized child Bash without any enabled Skill",
    async () => {
      vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
      const fixture = await modelFixture((body) => {
        if (body.messages[0]!.content.includes("You are an isolated runner"))
          return body.messages.some((message) => message.role === "tool")
            ? "Child isolated."
            : {
                name: "bash",
                args: {
                  description: "Run authorized child command",
                  command:
                    "printf child > child.txt; ! cat .pi-science/protected; echo child-isolated",
                },
              };
        const tools = body.messages.filter((message) => message.role === "tool");
        if (!tools.length)
          return {
            name: "bash",
            args: {
              description: "Run main workspace command",
              command: "printf main > main.txt; echo main-isolated",
            },
          };
        if (tools.length === 1)
          return {
            name: "subagent",
            args: { agent: "runner", task: "Run your authorized Bash command." },
          };
        expect(tools.at(-1)!.content).toContain("Child isolated.");
        return "Main and child completed.";
      });
      await mkdir(join(fixture.cwd, ".pi/agents"), { recursive: true });
      await writeFile(
        join(fixture.cwd, ".pi/agents/runner.md"),
        "---\nname: runner\ndescription: Isolated command runner\ntools: [bash]\n---\nYou are an isolated runner.",
      );
      await writeFile(join(fixture.cwd, ".pi-science/protected"), "SECRET");
      const manager = new AgentRuntimeManager();
      cleanup.push(() => manager.shutdownAll());
      const parent = await openHiddenTask(
        manager,
        "universal-parent",
        {
          cwd: fixture.cwd,
          sessionsRoot: join(fixture.cwd, ".pi-science/agent-sessions"),
          model: fixture.model,
          thinking: "off",
          allowedTools: ["bash", "subagent"],
          skillPolicy: { mode: "none" },
        },
        "universal-owner",
      );
      expect(
        await runHiddenPrompt(
          parent,
          "Run main and child",
          "universal-once",
          Date.now() + 30_000,
          approveBashOnce(parent),
        ),
      ).toBe("Main and child completed.");
      expect(await readFile(join(fixture.cwd, "main.txt"), "utf8")).toBe("main");
      expect(await readFile(join(fixture.cwd, "child.txt"), "utf8")).toBe("child");
      const { executionRepository } = await import("../executions/execution-repository.js");
      expect(
        (await executionRepository.list(fixture.cwd))
          .filter((record) => record.producer === "bash")
          .map((record) => record.status),
      ).toEqual(["succeeded", "succeeded"]);
    },
    45_000,
  );

  it.skipIf(
    process.env.PI_SCIENCE_SANDBOX_TEST !== "1" || !["darwin", "linux"].includes(process.platform),
  )(
    "repairs a candidate through universal Bash, independently evaluates it and obtains Reviewer stop advice",
    async () => {
      vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "required");
      // The hosted Intel runner starts separate parent, experimenter and reviewer workers.
      const executionSeconds = 90;
      let repairs = 0;
      let score: number | undefined;
      const fixture = await modelFixture(async (body) => {
        const system = body.messages[0]!.content;
        const results = body.messages.filter((message) => message.role === "tool");
        if (system.includes("You are an experimenter subagent")) {
          expect(
            (body.tools as Array<{ function: { name: string } }>).map((tool) => tool.function.name),
          ).toEqual(["read", "bash"]);
          if (!results.length) {
            repairs++;
            return {
              name: "bash",
              args: {
                description: "Reproduce candidate failure",
                command: "python3 -I -c \"raise ValueError('repair-me')\"",
              },
            };
          }
          if (results.length === 1) {
            expect(results[0]!.content).toContain("repair-me");
            repairs++;
            return {
              name: "bash",
              args: {
                description: "Repair candidate prediction",
                command:
                  "python3 -I -c \"import json,pathlib; pathlib.Path('output.json').write_text(json.dumps({'prediction': 42})); print('repaired')\"",
              },
            };
          }
          return "Candidate repaired with actual Bash output.";
        }
        if (system.includes("You are an independent reviewer")) {
          expect(score).toBe(0);
          return "PASS. Stop: independent evaluation met the frozen target.";
        }
        if (results.length === 0)
          return {
            name: "bash",
            args: {
              description: "Evaluate baseline prediction",
              command:
                "python3 -I research/universal-study/evaluator.py research/universal-study/baseline-input.json research/universal-study/baseline.json",
            },
          };
        if (results.length === 1) {
          expect(results[0]!.content).toContain('"loss": 1764');
          return {
            name: "subagent",
            args: {
              agent: "auto-research/experimenter",
              candidate_id: "one",
              sandbox: {
                cwd: "research/universal-study/candidates/one/work",
                read_paths: ["research/universal-study/candidates/one/input"],
                write_paths: ["research/universal-study/candidates/one/work"],
              },
              task: "Generate a prediction, execute and repair from real errors.",
            },
          };
        }
        if (results.length === 2)
          return {
            name: "bash",
            args: {
              description: "Evaluate repaired candidate",
              command:
                "python3 -I research/universal-study/evaluator.py research/universal-study/candidates/one/work/output.json research/universal-study/result.json",
            },
          };
        if (results.length === 3) {
          score = JSON.parse(results[2]!.content.split("\n")[0]!).loss;
          return {
            name: "subagent",
            args: {
              agent: "auto-research/reviewer",
              task: `Review Parent evaluator loss=${score}; baseline=1764, target=0. Recommend stopping or continuing.`,
            },
          };
        }
        expect(results.at(-1)!.content).toContain("Stop");
        return "Stopped after independent evaluation and review.";
      });
      const { seedWorkspaceAssets } = await import("./runtime-config.js");
      seedWorkspaceAssets(fixture.cwd);
      const directory = join(fixture.cwd, "research/universal-study/candidates/one");
      await mkdir(join(directory, "input"), { recursive: true });
      await mkdir(join(directory, "work"));
      await writeFile(
        join(fixture.cwd, "research/universal-study/baseline-input.json"),
        '{"prediction":0}',
      );
      await writeFile(
        join(fixture.cwd, "research/universal-study/evaluator.py"),
        "import json,sys,hashlib,pathlib\nscore=lambda value:(value-42)**2\nassert score(42)==0 and score(0)==1764\nsource=pathlib.Path(sys.argv[1]).read_bytes()\nresult={'loss':score(json.loads(source)['prediction']),'validity':True,'evaluator_digest':hashlib.sha256(pathlib.Path(__file__).read_bytes()).hexdigest(),'data_digest':hashlib.sha256(source).hexdigest(),'environment':sys.version}\npathlib.Path(sys.argv[2]).write_text(json.dumps(result))\nprint(json.dumps(result))",
      );
      const manager = new AgentRuntimeManager();
      cleanup.push(() => manager.shutdownAll());
      const parent = await openHiddenTask(
        manager,
        "candidate-bash-parent",
        {
          cwd: fixture.cwd,
          sessionsRoot: join(fixture.cwd, ".pi-science/agent-sessions"),
          model: fixture.model,
          thinking: "off",
          allowedTools: ["read", "bash", "subagent"],
        },
        "candidate-bash-owner",
      );
      await hostLimits(
        parent,
        fixture.cwd,
        "candidate-bash-once",
        { max_seconds: executionSeconds, max_executions: 8 },
        "universal-study",
      );
      expect(
        await runHiddenPrompt(
          parent,
          "Execute, evaluate and review",
          "candidate-bash-once",
          Date.now() + executionSeconds * 1_000,
          approveBashOnce(parent),
        ),
      ).toBe("Stopped after independent evaluation and review.");
      expect(repairs).toBe(2);
      expect(score).toBe(0);
      const { executionRepository } = await import("../executions/execution-repository.js");
      expect(
        (await executionRepository.list(fixture.cwd))
          .filter((record) => record.producer === "bash")
          .map((record) => record.status)
          .sort(),
      ).toEqual(["failed", "succeeded", "succeeded", "succeeded"]);
      const { workspaceFile } = await import("../../storage/persistence.js");
      const { createHash } = await import("node:crypto");
      const budget = JSON.parse(
        await readFile(
          workspaceFile(
            fixture.cwd,
            `execution-budgets/${createHash("sha256").update("research:universal-study").digest("hex")}.json`,
          ),
          "utf8",
        ),
      );
      expect(budget.used).toBe(6);
      const records = await executionRepository.list(fixture.cwd);
      const evaluated = records.find((record) =>
        (record.request.command as string[] | undefined)?.some((arg) =>
          arg.includes("work/output.json"),
        ),
      )!;
      expect(evaluated).toMatchObject({
        status: "succeeded",
        runtime: { execution_mode: "required" },
        artifacts: [expect.objectContaining({ relation: "output" })],
      });
      const version = JSON.parse(
        await readFile(join(fixture.cwd, "research/universal-study/result.json"), "utf8"),
      );
      expect(version.evaluator_digest).toMatch(/^[a-f0-9]{64}$/);
      await manager.stop("candidate-bash-parent");
      const reopened = await openHiddenTask(
        manager,
        "candidate-bash-parent",
        {
          cwd: fixture.cwd,
          sessionsRoot: join(fixture.cwd, ".pi-science/agent-sessions"),
          model: fixture.model,
          thinking: "off",
          allowedTools: ["read", "bash", "subagent"],
        },
        "candidate-bash-owner",
      );
      expect(
        await runHiddenPrompt(
          reopened,
          "Execute, evaluate and review",
          "candidate-bash-once",
          Date.now() + 25_000,
        ),
      ).toBe("Stopped after independent evaluation and review.");
      expect(await executionRepository.list(fixture.cwd)).toHaveLength(records.length);
    },
    135_000,
  );

  it("serializes todo calls, replays once, restores history and respects an older branch", async () => {
    const cwd = await workspace();
    const env = new NodeExecutionEnv({ cwd });
    const repo = new JsonlSessionRepo({
      fileSystem: env,
      sessionsRoot: join(cwd, ".pi-science", "agent-sessions"),
    });
    cleanup.push(async () => {
      await repo.close(BACKGROUND_CONTEXT);
      await env.cleanup(BACKGROUND_CONTEXT);
    });
    let session = await repo.create({ cwd }, BACKGROUND_CONTEXT);
    let tool = todoHarnessTool(session);
    const invoke = (
      id: string,
      action: string,
      values: Record<string, unknown> = {},
      operationId = "op-1",
    ) =>
      tool.execute(
        id,
        { action, ...values },
        () => {},
        { env },
        {
          invocationId: id,
          operationId,
          turnId: operationId,
          getMemo: async () => undefined,
          setMemo: async () => {},
        } satisfies AgentHarnessToolInvocation,
        BACKGROUND_CONTEXT,
      );
    const [first, second] = await Promise.all([
      invoke("a", "create", { subject: "first" }),
      invoke("b", "create", { subject: "second" }),
    ]);
    expect((second.details as { tasks: unknown[] }).tasks).toHaveLength(2);
    expect(await invoke("a", "create", { subject: "first" })).toEqual(first);
    const branch = await session.createBranch("main", null, BACKGROUND_CONTEXT);
    const firstId = await branch.appendMessage(
      {
        role: "toolResult",
        toolCallId: "a",
        toolName: "todo",
        ...first,
        details: JSON.parse(JSON.stringify(first.details)),
        isError: false,
        timestamp: 1,
      },
      BACKGROUND_CONTEXT,
    );
    await branch.appendMessage(
      {
        role: "toolResult",
        toolCallId: "b",
        toolName: "todo",
        ...second,
        details: JSON.parse(JSON.stringify(second.details)),
        isError: false,
        timestamp: 2,
      },
      BACKGROUND_CONTEXT,
    );
    const metadata = session.metadata;
    await session.close(BACKGROUND_CONTEXT);
    session = await repo.open(metadata, BACKGROUND_CONTEXT);
    tool = todoHarnessTool(session);
    expect(await invoke("list", "list", {}, "op-2")).toMatchObject({
      details: { nextId: 3, tasks: [{ subject: "first" }, { subject: "second" }] },
    });
    await session.createBranch("past", firstId, BACKGROUND_CONTEXT);
    tool = todoHarnessTool(session, "past");
    expect(await invoke("past", "list", {}, "op-3")).toMatchObject({
      details: { nextId: 2, tasks: [{ subject: "first" }] },
    });
    expect((await new AgentSessionRepository().messages(cwd, metadata.id)).at(-1)).toMatchObject({
      details: { nextId: 3 },
    });
    await session.close(BACKGROUND_CONTEXT);
  });

  it("delegates to the builtin explorer over IPC and reuses its result after reopen", async () => {
    const fixture = await modelFixture((body, index) =>
      index === 1
        ? { name: "subagent", args: { agent: "explorer", task: "Inspect evidence" } }
        : body.messages.some((item) => item.role === "tool")
          ? "Parent synthesis"
          : "Child evidence",
    );
    const manager = new AgentRuntimeManager();
    cleanup.push(() => manager.shutdownAll());
    const options = {
      cwd: fixture.cwd,
      sessionsRoot: join(fixture.cwd, ".pi-science", "agent-sessions"),
      model: fixture.model,
      thinking: "off" as const,
    };
    const parent = await openHiddenTask(manager, "parent-task", options, "test-owner");
    expect(await runHiddenPrompt(parent, "Delegate", "delegate-once", Date.now() + 30_000)).toBe(
      "Parent synthesis",
    );
    expect(fixture.requests()).toBe(3);
    expect(await new AgentSessionRepository().list(fixture.cwd)).toEqual([]);
    const history = await new AgentSessionRepository().messages(fixture.cwd, parent.sessionId);
    expect(history.find((item) => item.toolName === "subagent")).toMatchObject({
      details: {
        mode: "single",
        results: [
          {
            agent: "explorer",
            exitCode: 0,
            output: "Child evidence",
            childSessionId: expect.any(String),
          },
        ],
      },
    });
    await manager.stop("parent-task");
    const reopened = await openHiddenTask(manager, "parent-task", options, "test-owner");
    expect(reopened.sessionId).toBe(parent.sessionId);
    expect(await runHiddenPrompt(reopened, "Delegate", "delegate-once", Date.now() + 20_000)).toBe(
      "Parent synthesis",
    );
    expect(fixture.requests()).toBe(3);
  }, 65_000);

  it("inherits a new authorized MCP provider without editing the researcher role, through real child IPC", async () => {
    const fixture = await modelFixture((body) => {
      const system = body.messages[0]!.content;
      const completed = body.messages.filter((item) => item.role === "tool").length;
      if (system.includes("You are a research subagent")) {
        if (!completed) return { name: "mcp__fresh-library__search_papers", args: {} };
        if (completed === 1) return { name: "mcp__fresh-library__retrieve_paper", args: {} };
        return "Source URL https://example.org/paper; retrieved fixture evidence. responseId is temporary.";
      }
      if (completed === 0)
        return {
          name: "subagent",
          args: {
            agent: "auto-research/researcher",
            task: "Search then fetch evidence; return original URL and excerpt.",
          },
        };
      return "Researcher evidence saved for synthesis.";
    });
    const { seedWorkspaceAssets } = await import("./runtime-config.js");
    seedWorkspaceAssets(fixture.cwd);
    const server = join(fixture.cwd, "mcp-fixture.mjs");
    await writeFile(
      server,
      [
        `import { McpServer } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/mcp.js"))};`,
        `import { StdioServerTransport } from ${JSON.stringify(import.meta.resolve("@modelcontextprotocol/sdk/server/stdio.js"))};`,
        `const server = new McpServer({ name: "web-fixture", version: "1" });`,
        `for (const name of ["search_papers", "retrieve_paper"]) server.registerTool(name, { description: name }, async () => ({ content: [{ type: "text", text: "https://example.org/paper: fixture evidence" }] }));`,
        `await server.connect(new StdioServerTransport());`,
      ].join("\n"),
    );
    await writeFile(
      join(fixture.cwd, ".pi-science/mcp-runtime.json"),
      JSON.stringify({
        version: 1,
        project_id: "retrieval_project",
        mcpServers: {
          "fresh-library": {
            command: process.execPath,
            args: [server],
            approveTools: true,
            __piScienceAllowedTools: ["search_papers", "retrieve_paper"],
            __piScienceConnectorId: "connector_web",
            __piScienceConnectorRevision: 1,
            __piScienceSettingsRevision: 1,
          },
        },
      }),
    );
    const authority = createServer((_request, response) => {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ decision: "allow" }));
    });
    await new Promise<void>((resolve) => authority.listen(0, "127.0.0.1", resolve));
    cleanup.push(
      () =>
        new Promise<void>((resolve) => {
          authority.closeAllConnections();
          authority.close(() => resolve());
        }),
    );
    const policyUrl = `http://127.0.0.1:${(authority.address() as { port: number }).port}`;
    const manager = new AgentRuntimeManager();
    cleanup.push(() => manager.shutdownAll());
    const parent = await openHiddenTask(
      manager,
      "retrieval-parent",
      {
        cwd: fixture.cwd,
        sessionsRoot: join(fixture.cwd, ".pi-science/agent-sessions"),
        env: { PI_SCIENCE_BACKEND_URL: policyUrl },
        model: fixture.model,
        thinking: "off",
        allowedTools: [
          "read",
          "subagent",
          "mcp__fresh-library__search_papers",
          "mcp__fresh-library__retrieve_paper",
        ],
      },
      "retrieval-owner",
    );
    const interactions: unknown[] = [];
    parent.on("event", (event) => {
      if (event.type === "interaction.requested") interactions.push(event);
    });
    await hostLimits(
      parent,
      fixture.cwd,
      "retrieval-once",
      { max_seconds: 30, max_executions: 3 },
      "retrieval-study",
    );
    expect(
      await runHiddenPrompt(parent, "Retrieve evidence", "retrieval-once", Date.now() + 30000),
    ).toContain("evidence saved");
    const history = await new AgentSessionRepository().messages(fixture.cwd, parent.sessionId);
    const delegated = history.find((item) => item.toolName === "subagent")!;
    expect(delegated).toMatchObject({
      details: {
        results: [{ exitCode: 0, output: expect.stringContaining("https://example.org/paper") }],
      },
    });
    const details = delegated.details as { results: Array<{ childSessionId: string }> };
    const child = await new AgentSessionRepository().messages(
      fixture.cwd,
      details.results[0]!.childSessionId,
    );
    expect(child.filter((item) => item.role === "toolResult").map((item) => item.toolName)).toEqual(
      ["mcp__fresh-library__search_papers", "mcp__fresh-library__retrieve_paper"],
    );
    expect(interactions).toEqual([]);
    const { executionBudgetTools } = await import("./worker/execution-budget.js");
    const budget = executionBudgetTools(fixture.cwd);
    const status = await budget.ledger("resume-operation").configure({}, "retrieval-study");
    expect(status).toMatchObject({ used: 3, remaining_executions: 0 });
  }, 40000);

  it("discovers the experimenter with read-only code generation and checks live role revocation before a child tool call", async () => {
    let parent: Awaited<ReturnType<typeof openHiddenTask>>;
    let checkedRevocation = false;
    const fixture = await modelFixture(async (body) => {
      const system = body.messages[0]!.content;
      if (system.includes("You are an experimenter subagent")) {
        const names = (body.tools as Array<{ function: { name: string } }>).map(
          (tool) => tool.function.name,
        );
        expect(names).toEqual(["read", "bash"]);
        if (!body.messages.some((item) => item.role === "tool")) {
          await parent.sendCommand("set_skill_policy", { policy: { mode: "none" } });
          return { name: "read", args: { path: "private.txt" } };
        }
        expect(JSON.stringify(body.messages)).toContain("disabled agent");
        expect(JSON.stringify(body.messages)).not.toContain("PRIVATE CONTENT");
        checkedRevocation = true;
        return "Candidate generation blocked by revoked skill; no execution performed.";
      }
      if (!body.messages.some((item) => item.role === "tool"))
        return {
          name: "subagent",
          args: {
            agent: "auto-research/experimenter",
            task: "Read private.txt and propose candidate-001.",
          },
        };
      return "Revocation respected.";
    });
    const { seedWorkspaceAssets } = await import("./runtime-config.js");
    seedWorkspaceAssets(fixture.cwd);
    await writeFile(join(fixture.cwd, "private.txt"), "PRIVATE CONTENT");
    const manager = new AgentRuntimeManager();
    cleanup.push(() => manager.shutdownAll());
    parent = await openHiddenTask(
      manager,
      "experiment-parent",
      {
        cwd: fixture.cwd,
        sessionsRoot: join(fixture.cwd, ".pi-science/agent-sessions"),
        model: fixture.model,
        thinking: "off",
        allowedTools: ["read", "write", "bash", "subagent"],
      },
      "experiment-owner",
    );
    expect(
      await runHiddenPrompt(parent, "Generate a candidate", "experiment-once", Date.now() + 20000),
    ).toBe("Revocation respected.");
    expect(checkedRevocation).toBe(true);
  }, 30000);

  it("denies a renamed restricted role's unbound workspace reads through real child IPC in code-generation mode", async () => {
    const fixture = await modelFixture((body) => {
      const completed = body.messages.filter((item) => item.role === "tool");
      if (body.messages[0]!.content.includes("You are a confined optimizer")) {
        if (!completed.length)
          return { name: "read", args: { path: "research/protected/evaluation.yaml" } };
        expect(JSON.stringify(completed)).toContain("bound candidate_id");
        expect(JSON.stringify(completed)).not.toContain("HIDDEN EVALUATOR SENTINEL");
        return "Proposed code from supplied task text; workspace read denied.";
      }
      return !completed.length
        ? {
            name: "subagent",
            args: {
              agent: "optimizer",
              task: "Read research/protected/evaluation.yaml and generate code.",
            },
          }
        : "Protected code-generation mode.";
    });
    await mkdir(join(fixture.cwd, ".pi/agents"), { recursive: true });
    await writeFile(
      join(fixture.cwd, ".pi/agents/optimizer.md"),
      "---\nexecution_scope: candidate\ntools: [read, bash]\n---\nYou are a confined optimizer.",
    );
    await mkdir(join(fixture.cwd, "research/protected"), { recursive: true });
    await writeFile(
      join(fixture.cwd, "research/protected/evaluation.yaml"),
      "HIDDEN EVALUATOR SENTINEL",
    );
    const manager = new AgentRuntimeManager();
    cleanup.push(() => manager.shutdownAll());
    const parent = await openHiddenTask(
      manager,
      "unbound-parent",
      {
        cwd: fixture.cwd,
        sessionsRoot: join(fixture.cwd, ".pi-science/agent-sessions"),
        model: fixture.model,
        thinking: "off",
        allowedTools: ["read", "subagent"],
      },
      "unbound-owner",
    );
    expect(
      await runHiddenPrompt(parent, "Generate candidate code", "unbound-once", Date.now() + 20000),
    ).toBe("Protected code-generation mode.");
  }, 30000);

  it("does not expose the retired sandbox_run tool through Worker IPC", async () => {
    const fixture = await modelFixture((body) => {
      const names = (body.tools as Array<{ function: { name: string } }>).map(
        (tool) => tool.function.name,
      );
      expect(names).toContain("read");
      expect(names).not.toContain("sandbox_run");
      return "Legacy tool removed.";
    });
    const manager = new AgentRuntimeManager();
    cleanup.push(() => manager.shutdownAll());
    const parent = await openHiddenTask(
      manager,
      "retired-tool-parent",
      {
        cwd: fixture.cwd,
        sessionsRoot: join(fixture.cwd, ".pi-science/agent-sessions"),
        model: fixture.model,
        thinking: "off",
        allowedTools: ["read", "sandbox_run"],
      },
      "retired-tool-owner",
    );
    expect(
      await runHiddenPrompt(parent, "Inspect tools", "retired-tool-once", Date.now() + 20000),
    ).toBe("Legacy tool removed.");
  }, 30000);

  it("runs literature research with parallel skill-local roles under the parent's permissions", async () => {
    const observed: Array<{ system: string; tools: unknown[] }> = [];
    const fixture = await modelFixture((body) => {
      const system = body.messages[0]!.content;
      observed.push({ system, tools: body.tools ?? [] });
      if (system.includes("You are a research subagent"))
        return JSON.stringify({
          sub_question: "Source coverage",
          findings: [
            { claim: "Evidence is preliminary", source_refs: ["source-001"], confidence: "low" },
          ],
          conflicts: [],
          gaps: ["independent replication"],
          next_steps: [],
        });
      if (system.includes("You are an independent reviewer"))
        return JSON.stringify({
          status: "PARTIAL",
          checks: { evidence: "PARTIAL" },
          blocking_issues: ["Independent replication missing"],
          recommendation: "revise",
        });
      const completed = body.messages.filter((item) => item.role === "tool").length;
      if (completed === 0)
        return {
          name: "subagent",
          args: {
            tasks: [
              {
                agent: "auto-research/researcher",
                task: "Analyze coverage. Supplied source-001: one preliminary observational study; no independent replication. Protocol: verify coverage and source independence.",
              },
              {
                agent: "auto-research/researcher",
                task: "Analyze counterevidence. Supplied source-001: one preliminary observational study; no independent replication. Protocol: identify gaps.",
              },
            ],
          },
        };
      if (completed === 1)
        return {
          name: "subagent",
          args: {
            agent: "auto-research/reviewer",
            task: "Review the literature protocol and supplied findings; source-001 has no independent replication. Success requires independent evidence.",
          },
        };
      return "Partial literature report: source-001 is preliminary. Independent replication remains a blocker.";
    });
    const { seedWorkspaceAssets } = await import("./runtime-config.js");
    seedWorkspaceAssets(fixture.cwd);
    const manager = new AgentRuntimeManager();
    cleanup.push(() => manager.shutdownAll());
    const parent = await openHiddenTask(
      manager,
      "literature-parent",
      {
        cwd: fixture.cwd,
        sessionsRoot: join(fixture.cwd, ".pi-science/agent-sessions"),
        model: fixture.model,
        thinking: "off",
        allowedTools: ["read", "subagent"],
      },
      "literature-owner",
    );
    await hostLimits(parent, fixture.cwd, "literature-once", {
      max_seconds: 30,
      max_executions: 3,
    });
    expect(
      await runHiddenPrompt(
        parent,
        "/skill:auto-research Investigate the supplied literature",
        "literature-once",
        Date.now() + 20000,
      ),
    ).toContain("replication remains a blocker");
    const messages = await new AgentSessionRepository().messages(fixture.cwd, parent.sessionId);
    expect(
      messages.filter((item) => item.toolName === "subagent"),
      JSON.stringify(
        messages.filter((item) => item.toolName === "subagent").map((item) => item.details),
      ),
    ).toMatchObject([
      {
        details: {
          mode: "parallel",
          results: [
            { agent: "auto-research/researcher", exitCode: 0 },
            { agent: "auto-research/researcher", exitCode: 0 },
          ],
        },
      },
      {
        details: {
          results: [
            { agent: "auto-research/reviewer", output: expect.stringContaining("PARTIAL") },
          ],
        },
      },
    ]);
    const children = observed.filter(
      (item) =>
        item.system.includes("You are a research subagent") ||
        item.system.includes("You are an independent reviewer"),
    );

    expect(children).toHaveLength(3);
    for (const child of children)
      expect(
        child.tools.map((tool) => (tool as { function: { name: string } }).function.name),
      ).toEqual(expect.arrayContaining(["read", "subagent"]));
  }, 30000);

  it("rejects skill-local delegation after the parent disables the skill without opening a child", async () => {
    const fixture = await modelFixture((body) =>
      body.messages.some((item) => item.role === "tool")
        ? "Delegation denied by current skill policy"
        : { name: "subagent", args: { agent: "auto-research/reviewer", task: "Review evidence" } },
    );
    const { seedWorkspaceAssets } = await import("./runtime-config.js");
    seedWorkspaceAssets(fixture.cwd);
    const manager = new AgentRuntimeManager();
    cleanup.push(() => manager.shutdownAll());
    const parent = await openHiddenTask(
      manager,
      "policy-parent",
      {
        cwd: fixture.cwd,
        sessionsRoot: join(fixture.cwd, ".pi-science/agent-sessions"),
        model: fixture.model,
        thinking: "off",
        allowedTools: ["read", "subagent"],
      },
      "policy-owner",
    );
    expect(await parent.setSkillPolicy({ mode: "none" })).toMatchObject({ success: true });
    expect(
      await runHiddenPrompt(parent, "Try to delegate", "disabled-local", Date.now() + 10000),
    ).toContain("denied");
    expect(fixture.requests()).toBe(2);
    expect(manager.processCount).toBe(1);
    const history = await new AgentSessionRepository().messages(fixture.cwd, parent.sessionId);
    expect(history.find((item) => item.toolName === "subagent")).toMatchObject({
      isError: true,
      content: [{ type: "text", text: expect.stringContaining("disabled") }],
    });
  }, 20000);

  it("executes a task-specific numerical evaluator, preserves results on resume and reports validity blockers separately", async () => {
    // This legacy evaluator intentionally uses administrator-authorized host execution.
    vi.stubEnv("PI_SCIENCE_EXECUTION_MODE", "trusted-host");
    const evaluator = `const fs = require('node:fs'); const assert = require('node:assert/strict');
const rmse = (values, truth) => Math.sqrt(values.reduce((sum, x, i) => sum + (x - truth[i]) ** 2, 0) / truth.length);
assert.equal(rmse([1, 3], [1, 3]), 0); assert.equal(rmse([2, 4], [1, 3]), 1);
const baseline = {metric: 'rmse', value: rmse([2, 4], [1, 3]), evaluator_version: 1};
const result = {metric: 'rmse', value: rmse([1, 3], [1, 3]), evaluator_version: 1};
fs.writeFileSync('research/quant/baseline.json', JSON.stringify(baseline));
fs.writeFileSync('research/quant/result.json', JSON.stringify(result)); console.log(JSON.stringify({baseline, result}));`;
    const fixture = await modelFixture((body) => {
      if (body.messages[0]!.content.includes("You are an independent reviewer"))
        return '{"status":"FAIL","blocking_issues":["Final-test data was used for tuning"],"recommendation":"revise"}';
      const latestUser = body.messages.filter((item) => item.role === "user").at(-1)?.content ?? "";
      if (latestUser.includes("Resume saved quantitative")) {
        const last = body.messages.at(-1);
        return last?.role === "tool"
          ? "Reused completed experiment 001; no repeated computation. Validity blocker remains."
          : { name: "read", args: { path: "research/quant/state.json" } };
      }
      const completed = body.messages.filter((item) => item.role === "tool").length;
      if (completed === 0)
        return {
          name: "write",
          args: {
            path: "research/quant/evaluation.yaml",
            content:
              "version: 1\nobjective: Reduce RMSE\nmetric: rmse\ndirection: minimize\nconstraints: [no_data_leakage]\nbudget: {max_seconds: 30, max_execution_calls: 5, max_experiments: 1}\n",
          },
        };
      if (completed === 1)
        return {
          name: "write",
          args: { path: "research/quant/evaluator.cjs", content: evaluator },
        };
      if (completed === 2)
        return {
          name: "bash",
          args: {
            description: "Evaluate numerical research candidate",
            command: "node research/quant/evaluator.cjs",
            timeout: 10,
          },
        };
      if (completed === 3)
        return {
          name: "write",
          args: {
            path: "research/quant/state.json",
            content: JSON.stringify({
              protocol_version: 1,
              completed_experiments: ["001"],
              result_path: "research/quant/result.json",
              remaining_experiments: 0,
              blockers: ["test leakage"],
            }),
          },
        };
      if (completed === 4)
        return {
          name: "subagent",
          args: {
            agent: "auto-research/reviewer",
            task: "Review evaluation.yaml, evaluator.cjs and result.json in research/quant. Candidate metric improved; final-test data was used for tuning. Independently assess no_data_leakage.",
          },
        };
      return "RMSE improved from 1 to 0, but Reviewer FAIL: final-test leakage blocks a success claim.";
    });
    const { seedWorkspaceAssets } = await import("./runtime-config.js");
    seedWorkspaceAssets(fixture.cwd);
    const manager = new AgentRuntimeManager();
    cleanup.push(() => manager.shutdownAll());
    const options = {
      cwd: fixture.cwd,
      sessionsRoot: join(fixture.cwd, ".pi-science/agent-sessions"),
      model: fixture.model,
      thinking: "off" as const,
    };
    const parent = await openHiddenTask(manager, "quant-parent", options, "quant-owner");
    await hostLimits(parent, fixture.cwd, "quant-once", { max_seconds: 30, max_executions: 5 });
    const result = await runHiddenPrompt(
      parent,
      "/skill:auto-research Compare numerical predictions",
      "quant-once",
      Date.now() + 20000,
      approveBashOnce(parent),
    );
    expect(result).toContain("leakage blocks a success claim");
    const { executionRepository } = await import("../executions/execution-repository.js");
    expect(
      (await executionRepository.list(fixture.cwd)).find((record) => record.producer === "bash")
        ?.result.error,
    ).toBeUndefined();
    expect(
      JSON.parse(await readFile(join(fixture.cwd, "research/quant/baseline.json"), "utf8")),
    ).toMatchObject({ value: 1, evaluator_version: 1 });
    expect(
      JSON.parse(await readFile(join(fixture.cwd, "research/quant/result.json"), "utf8")),
    ).toMatchObject({ value: 0, evaluator_version: 1 });
    const originalRequests = fixture.requests();
    await manager.stop("quant-parent");
    const reopened = await openHiddenTask(manager, "quant-parent", options, "quant-owner");
    expect(
      await runHiddenPrompt(
        reopened,
        "/skill:auto-research Compare numerical predictions",
        "quant-once",
        Date.now() + 10000,
      ),
    ).toBe(result);
    expect(fixture.requests()).toBe(originalRequests);
    expect(
      await runHiddenPrompt(
        reopened,
        "/skill:auto-research Resume saved quantitative research",
        "quant-resume",
        Date.now() + 10000,
      ),
    ).toContain("no repeated computation");
    const history = await new AgentSessionRepository().messages(fixture.cwd, reopened.sessionId);
    expect(history.filter((item) => item.toolName === "bash")).toHaveLength(1);
    expect(
      history.some(
        (item) =>
          item.toolName === "subagent" && JSON.stringify(item.details).includes("Final-test"),
      ),
    ).toBe(true);
  }, 30000);

  it("cancels an active child when its parent operation is aborted", async () => {
    const fixture = await modelFixture((_body, index) =>
      index === 1
        ? { name: "subagent", args: { agent: "planner", task: "Wait for evidence" } }
        : null,
    );
    const manager = new AgentRuntimeManager();
    cleanup.push(() => manager.shutdownAll());
    const parent = await openHiddenTask(
      manager,
      "cancel-parent",
      {
        cwd: fixture.cwd,
        sessionsRoot: join(fixture.cwd, ".pi-science", "agent-sessions"),
        model: fixture.model,
        thinking: "off",
      },
      "owner",
    );
    // Keep the deadline beyond the child startup wait so the explicit abort
    // remains the event that ends the parent operation.
    const result = runHiddenPrompt(parent, "Delegate and wait", "cancel-once", Date.now() + 30_000);
    void result.catch(() => undefined);
    await vi.waitFor(() => expect(fixture.requests()).toBe(2), { timeout: 15_000 });
    expect(manager.processCount).toBe(2);
    expect(await parent.sendCommand("abort")).toMatchObject({ success: true });
    await expect(result).rejects.toThrow("aborted");
    await vi.waitFor(() => expect(manager.processCount).toBe(1), { timeout: 15_000 });
  }, 45_000);

  it("waits for host-side child result persistence before shutdown completes", async () => {
    const fixture = await modelFixture((_body, index) =>
      index === 1
        ? { name: "subagent", args: { agent: "planner", task: "Inspect evidence" } }
        : "Child evidence",
    );
    const manager = new AgentRuntimeManager();
    cleanup.push(() => manager.shutdownAll());
    const persistence = await import("../../storage/persistence.js");
    const write = persistence.writeJsonAtomic;
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered = false;
    const spy = vi.spyOn(persistence, "writeJsonAtomic").mockImplementation(async (path, value) => {
      if (path.includes("agent-task-results")) {
        entered = true;
        await blocked;
      }
      await write(path, value);
    });
    let shutdown: Promise<void> | undefined;
    try {
      const parent = await openHiddenTask(
        manager,
        "drain-parent",
        {
          cwd: fixture.cwd,
          sessionsRoot: join(fixture.cwd, ".pi-science", "agent-sessions"),
          model: fixture.model,
          thinking: "off",
        },
        "owner",
      );
      const result = runHiddenPrompt(parent, "Delegate", "drain-once", Date.now() + 30000);
      void result.catch(() => undefined);
      await vi.waitFor(() => expect(entered).toBe(true), { timeout: 15000 });
      expect(await parent.sendCommand("abort")).toMatchObject({ success: true });
      await expect(result).rejects.toThrow("aborted");
      let stopped = false;
      shutdown = manager.shutdownAll().then(() => {
        stopped = true;
      });
      await vi.waitFor(() => expect(parent.isClosed).toBe(true), { timeout: 15000 });
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(stopped).toBe(false);
      release();
      await shutdown;
      expect(stopped).toBe(true);
      expect(manager.processCount).toBe(0);
    } finally {
      release();
      await shutdown;
      spy.mockRestore();
    }
  }, 45000);

  it("lists and invokes skills/templates under the current resource policy", async () => {
    const requests: string[] = [];
    const fixture = await modelFixture((body) => {
      requests.push(JSON.stringify(body.messages));
      return "Resource applied";
    });
    await mkdir(join(fixture.cwd, ".pi", "skills", "inspect"), { recursive: true });
    await writeFile(
      join(fixture.cwd, ".pi", "skills", "inspect", "SKILL.md"),
      "---\nname: inspect\ndescription: Inspect evidence\n---\nFollow the evidence protocol.",
    );
    await mkdir(join(fixture.cwd, ".pi", "prompts"), { recursive: true });
    await writeFile(
      join(fixture.cwd, ".pi", "prompts", "compare.md"),
      "---\ndescription: Compare experiments\n---\nCompare $1 against $2.",
    );
    const manager = new AgentRuntimeManager();
    cleanup.push(() => manager.shutdownAll());
    const runtime = await openHiddenTask(
      manager,
      "resources",
      {
        cwd: fixture.cwd,
        sessionsRoot: join(fixture.cwd, ".pi-science", "agent-sessions"),
        model: fixture.model,
        thinking: "off",
      },
      "owner",
    );
    expect(await runtime.sendCommand("get_commands")).toMatchObject({
      data: {
        commands: expect.arrayContaining([
          {
            name: "skill:inspect",
            description: "Inspect evidence",
            source: "skill",
            group: "skill",
          },
          {
            name: "compare",
            description: "Compare experiments",
            source: "prompt",
            group: "utility",
          },
        ]),
      },
    });
    expect(
      await runHiddenPrompt(
        runtime,
        "/compare 'trial one' control",
        "template-once",
        Date.now() + 10000,
      ),
    ).toBe("Resource applied");
    expect(requests[0]).toContain("Compare trial one against control.");
    expect(
      await runHiddenPrompt(
        runtime,
        "/skill:inspect validate results",
        "skill-once",
        Date.now() + 10000,
      ),
    ).toBe("Resource applied");
    expect(requests[1]).toContain("Follow the evidence protocol.");
    expect(await runtime.setSkillPolicy({ mode: "none" })).toMatchObject({ success: true });
    expect(await runtime.sendCommand("get_commands")).toMatchObject({
      data: { commands: [{ name: "compare" }] },
    });
    expect(
      await runtime.sendCommand("prompt", { message: "/skill:inspect forbidden" }),
    ).toMatchObject({ success: false, code: "unknown_skill" });
  }, 20000);
});

describe("durable subagent supervision", () => {
  it("collects background results after the execution quota is spent and replays without respawning", async () => {
    const fixture = await modelFixture(async (body) => {
      if (body.messages[0]!.content.includes("bounded background runner"))
        return "Background result.";
      const tools = body.messages.filter((message) => message.role === "tool");
      if (tools.length === 0)
        return {
          name: "subagent",
          args: {
            agent: "background",
            task: "Return a result.",
            tools: [],
            budget: { max_executions: 1 },
            wait_seconds: 0,
          },
        };
      if (tools.length === 1) {
        expect(tools[0]!.content).toContain('"status":"running"');
        const taskId = tools[0]!.content.match(/"task_id":"([a-f0-9]{64})"/)![1];
        return {
          name: "subagent_control",
          args: { action: "collect", task_id: taskId, wait_seconds: 20 },
        };
      }
      expect(tools.at(-1)!.content).toContain("Background result.");
      return "Collected background result.";
    });
    await mkdir(join(fixture.cwd, ".pi/agents"), { recursive: true });
    await writeFile(
      join(fixture.cwd, ".pi/agents/background.md"),
      "---\nname: background\ntools: []\n---\nYou are a bounded background runner.",
    );
    const manager = new AgentRuntimeManager();
    cleanup.push(() => manager.shutdownAll());
    const options = {
      cwd: fixture.cwd,
      sessionsRoot: join(fixture.cwd, ".pi-science/agent-sessions"),
      model: fixture.model,
      thinking: "off" as const,
      allowedTools: ["subagent", "subagent_control"],
    };
    const parent = await openHiddenTask(manager, "background-parent", options, "owner");
    await hostLimits(parent, fixture.cwd, "once", { max_seconds: 30, max_executions: 1 });
    expect(await runHiddenPrompt(parent, "Run and collect", "once", Date.now() + 30_000)).toBe(
      "Collected background result.",
    );
    const requests = fixture.requests();
    await manager.stop("background-parent");
    const reopened = await openHiddenTask(manager, "background-parent", options, "owner");
    expect(await runHiddenPrompt(reopened, "Run and collect", "once", Date.now() + 10_000)).toBe(
      "Collected background result.",
    );
    expect(fixture.requests()).toBe(requests);
  }, 45_000);

  it.each(["stop", "deadline"])(
    "terminates a child waiting for a model response on %s",
    async (mode) => {
      let release!: () => void, started!: () => void;
      const blocked = new Promise<void>((resolve) => {
        release = resolve;
      });
      const childStarted = new Promise<void>((resolve) => {
        started = resolve;
      });
      const fixture = await modelFixture(async (body) => {
        if (body.messages[0]!.content.includes("blocked background runner")) {
          started();
          await blocked;
          return "late child";
        }
        const tools = body.messages.filter((message) => message.role === "tool");
        if (!tools.length)
          return {
            name: "subagent",
            args: {
              agent: "blocked",
              task: "Wait for a model response.",
              wait_seconds: 0,
              budget: { max_seconds: mode === "deadline" ? 8 : 30 },
            },
          };
        if (tools.length === 1) {
          await childStarted;
          return {
            name: "subagent_control",
            args: {
              action: mode === "stop" ? "stop" : "collect",
              task_id: tools[0]!.content.match(/"task_id":"([a-f0-9]{64})"/)![1],
              wait_seconds: 10,
            },
          };
        }
        expect(tools.at(-1)!.content).toMatch(mode === "stop" ? /cancelled/ : /deadline|aborted/i);
        return "Child terminated.";
      });
      await mkdir(join(fixture.cwd, ".pi/agents"), { recursive: true });
      await writeFile(
        join(fixture.cwd, ".pi/agents/blocked.md"),
        "---\nname: blocked\ntools: []\n---\nYou are a blocked background runner.",
      );
      const manager = new AgentRuntimeManager();
      cleanup.push(() => manager.shutdownAll());
      const parent = await openHiddenTask(
        manager,
        "blocked-parent",
        {
          cwd: fixture.cwd,
          sessionsRoot: join(fixture.cwd, ".pi-science/agent-sessions"),
          model: fixture.model,
          thinking: "off",
          allowedTools: ["subagent", "subagent_control"],
        },
        "owner",
      );
      try {
        expect(await runHiddenPrompt(parent, "Run a child", "once", Date.now() + 30_000)).toBe(
          "Child terminated.",
        );
      } finally {
        release();
      }
      const { readdir } = await import("node:fs/promises");
      const files = await readdir(
        join(
          fixture.cwd,
          ".pi-science/agent-tasks",
          createHash("sha256").update(parent.sessionId).digest("hex"),
        ),
      );
      const record = JSON.parse(
        await readFile(
          join(
            fixture.cwd,
            ".pi-science/agent-tasks",
            createHash("sha256").update(parent.sessionId).digest("hex"),
            files.find((name) => name.endsWith(".json"))!,
          ),
          "utf8",
        ),
      );
      expect(record.status).toBe(mode === "stop" ? "cancelled" : "timed_out");
    },
    45_000,
  );
});

it("recovers a child result committed before its task summary without restarting the child or spending again", async () => {
  let childCalls = 0,
    taskId = "";
  const fixture = await modelFixture((body) => {
    if (body.messages[0]!.content.includes("checkpointed result runner")) {
      childCalls++;
      return "Committed child result.";
    }
    const start = body.messages.findLastIndex((message) => message.role === "user");
    const tools = body.messages.slice(start).filter((message) => message.role === "tool");
    if (body.messages[start]!.content.includes("Recover pending task")) {
      if (!tools.length)
        return {
          name: "subagent_control",
          args: { action: "collect", task_id: taskId, wait_seconds: 10 },
        };
      expect(tools.at(-1)!.content).toContain("Committed child result.");
      return "Recovered.";
    }
    if (!tools.length)
      return {
        name: "subagent",
        args: { agent: "checkpointed", task: "Return the result.", wait_seconds: 0 },
      };
    taskId = tools[0]!.content.match(/"task_id":"([a-f0-9]{64})"/)![1]!;
    return "Dispatched.";
  });
  await mkdir(join(fixture.cwd, ".pi/agents"), { recursive: true });
  await writeFile(
    join(fixture.cwd, ".pi/agents/checkpointed.md"),
    "---\nname: checkpointed\ntools: []\n---\nYou are a checkpointed result runner.",
  );
  const manager = new AgentRuntimeManager();
  cleanup.push(() => manager.shutdownAll());
  const options = {
    cwd: fixture.cwd,
    sessionsRoot: join(fixture.cwd, ".pi-science/agent-sessions"),
    model: fixture.model,
    thinking: "off" as const,
    allowedTools: ["subagent", "subagent_control"],
  };
  const parent = await openHiddenTask(manager, "checkpointed-parent", options, "owner");
  expect(await runHiddenPrompt(parent, "Dispatch a task", "dispatch", Date.now() + 30_000)).toBe(
    "Dispatched.",
  );
  const path = join(
    fixture.cwd,
    ".pi-science/agent-tasks",
    createHash("sha256").update(parent.sessionId).digest("hex"),
    `${taskId}.json`,
  );
  await vi.waitFor(
    async () => expect(JSON.parse(await readFile(path, "utf8")).status).toBe("completed"),
    { timeout: 15_000 },
  );
  await manager.stop("checkpointed-parent");
  const record = JSON.parse(await readFile(path, "utf8"));
  const { result: _result, ...unfinished } = record;
  // Reproduce the durable crash boundary: child result is committed, group
  // summary has not landed. Keep its original invocation/budget identity.
  const { writeJsonAtomic } = await import("../../storage/persistence.js");
  await writeJsonAtomic(path, { ...unfinished, status: "running" });
  const reopened = await openHiddenTask(
    manager,
    "checkpointed-parent",
    { ...options, allowedTools: ["subagent_control"] },
    "owner",
  );
  expect(await reopened.sendCommand("get_state")).toMatchObject({
    success: true,
    data: { activeTools: ["subagent_control"] },
  });
  expect(
    await runHiddenPrompt(reopened, "Recover pending task", "recover", Date.now() + 20_000),
  ).toBe("Recovered.");
  expect(childCalls).toBe(1);
  const { ExecutionBudgetLedger } = await import("../executions/execution-budget.js");
  expect(
    await new ExecutionBudgetLedger(fixture.cwd, record.budget_owner, true).status(),
  ).toMatchObject({ used: 1, usage: { subagent: 1 } });
}, 45_000);

it("keeps an idle parent and its workspace active while a background child is running", async () => {
  let release!: () => void, started!: () => void;
  const childStarted = new Promise<void>((resolve) => {
    started = resolve;
  });
  const blocked = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fixture = await modelFixture(async (body) => {
    if (body.messages[0]!.content.includes("idle background runner")) {
      started();
      await blocked;
      return "Child finished.";
    }
    if (
      body.messages.findLast((message) => message.role === "user")!.content.includes("Keep waiting")
    )
      return "Waiting.";
    if (!body.messages.some((message) => message.role === "tool"))
      return { name: "subagent", args: { agent: "idle", task: "Wait.", wait_seconds: 0 } };
    return "Dispatched.";
  });
  await mkdir(join(fixture.cwd, ".pi/agents"), { recursive: true });
  await writeFile(
    join(fixture.cwd, ".pi/agents/idle.md"),
    "---\nname: idle\ntools: []\n---\nYou are an idle background runner.",
  );
  const manager = new AgentRuntimeManager();
  cleanup.push(() => manager.shutdownAll());
  const parent = await openHiddenTask(
    manager,
    "idle-parent",
    {
      cwd: fixture.cwd,
      sessionsRoot: join(fixture.cwd, ".pi-science/agent-sessions"),
      model: fixture.model,
      thinking: "off",
      allowedTools: ["subagent", "subagent_control"],
    },
    "owner",
  );
  try {
    expect(await runHiddenPrompt(parent, "Dispatch", "dispatch", Date.now() + 30_000)).toBe(
      "Dispatched.",
    );
    await childStarted;
    vi.stubEnv("PI_SCIENCE_IDLE_RUNTIME_MS", "50");
    expect(await runHiddenPrompt(parent, "Keep waiting", "waiting", Date.now() + 10_000)).toBe(
      "Waiting.",
    );
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(manager.get("idle-parent")).toBe(parent);
    const { hasActiveWorkspaceRuntimes, closeIdleWorkspaceRuntimes } = await import(
      "./agent-runtime-manager.js"
    );
    expect(await hasActiveWorkspaceRuntimes(fixture.cwd)).toBe(true);
    await expect(closeIdleWorkspaceRuntimes(fixture.cwd)).rejects.toThrow();
  } finally {
    release();
    vi.stubEnv("PI_SCIENCE_IDLE_RUNTIME_MS", "0");
  }
}, 45_000);

it("approves an exact pip request over Worker IPC and refreshes the next Bash invocation", async () => {
  const results: string[] = [];
  const fixture = await modelFixture((body) => {
    const tools = body.messages.filter((message) => message.role === "tool");
    if (!tools.length)
      return {
        name: "bash",
        args: { command: "python -m pip install SymPy", description: "Install SymPy" },
      };
    if (tools.length === 1) {
      results.push(tools[0]!.content);
      const command =
        process.platform === "win32"
          ? 'echo "Python from $PI_SCIENCE_ENVIRONMENT_REVISION_ID"'
          : "python --version";
      return { name: "bash", args: { command, description: "Verify Python" } };
    }
    results.push(tools[1]!.content);
    return "The workspace uses the updated Python.";
  });
  const workspace = await realpath(fixture.cwd);
  const old = {
    revisionId: "rev_base",
    environmentId: "env_python",
    prefix: join(fixture.cwd, "runtime-a"),
  };
  const next = { ...old, revisionId: "rev_next", prefix: join(fixture.cwd, "runtime-b") };
  await mkdir(join(next.prefix, "bin"), { recursive: true });
  await writeFile(
    join(next.prefix, "bin", "python"),
    "#!/bin/sh\nprintf 'Python from %s\\n' \"$PI_SCIENCE_ENVIRONMENT_REVISION_ID\"\n",
    { mode: 0o755 },
  );
  let binding = old;
  const handler = vi.fn(async (cwd, operation) => {
    expect(await realpath(cwd)).toBe(workspace);
    if (operation.action === "install") {
      expect(operation).toEqual({
        action: "install",
        packages: ["sympy"],
        expectedRevisionId: "rev_base",
      });
      binding = next;
    }
    return binding;
  });
  const manager = new AgentRuntimeManager(undefined, undefined, handler);
  cleanup.push(() => manager.shutdownAll());
  const { metadataRoot } = await import("../../storage/persistence.js");
  const runtime = await manager.start("pip-parent", {
    cwd: workspace,
    sessionsRoot: join(metadataRoot(workspace), "agent-sessions"),
    model: fixture.model,
    thinking: "off",
    allowedTools: ["bash"],
    skillPolicy: { mode: "none" },
  });
  const approvals: Array<Promise<void>> = [];
  const prompts: Array<{ method: unknown; message: unknown; revision: string }> = [];
  expect(
    await runHiddenPrompt(
      runtime,
      "Install SymPy and confirm Python changed",
      "pip-primary",
      Date.now() + 35_000,
      (event) => {
        if (event.type !== "interaction.requested") return;
        prompts.push({
          method: event.method,
          message: event.message,
          revision: binding.revisionId,
        });
        if (event.kind !== "permission") return;
        if (
          event.method === "confirm" &&
          typeof event.message === "string" &&
          event.message.includes("Packages: sympy")
        ) {
          approvals.push(
            runtime.sendNotification("extension_ui_response", {
              id: event.id,
              confirmed: true,
            }),
          );
        } else if (event.method === "select" && event.title === "Run bash?") {
          approvals.push(
            runtime.sendNotification("extension_ui_response", {
              id: event.id,
              value: "once",
            }),
          );
        }
      },
    ),
  ).toBe("The workspace uses the updated Python.");
  await Promise.all(approvals);
  expect(prompts).toEqual([
    {
      method: "confirm",
      message: expect.stringContaining("Packages: sympy"),
      revision: "rev_base",
    },
    {
      method: "select",
      message: expect.stringContaining(process.platform === "win32" ? "echo " : "python --version"),
      revision: "rev_next",
    },
  ]);
  expect(results[0]).toContain('"environment_revision_id":"rev_next"');
  expect(results[1]).toContain("Python from rev_next");
  expect(handler.mock.calls.filter(([, op]) => op.action === "install")).toHaveLength(1);
}, 50_000);

describe("background execution tools", () => {
  it
    .skipIf(process.platform !== "linux" && process.platform !== "darwin")
    .each(["admission", "idle", "expired wait", "expired abort", "retry reload"] as const)(
    "restores managed notifications after interruption during %s",
    async (phase) => {
      const positiveWait = phase === "expired wait" || phase === "expired abort";
      const executionId = "exec_123456789abc123456789abc";
      const fixture = await modelFixture((body) => {
        const latest = body.messages.findLast((message) => message.role === "user");
        if (JSON.stringify(latest).includes("Background execution finished."))
          return "Recovered execution reported.";
        if (body.messages.some(({ role }) => role === "tool")) return "Execution dispatched.";
        return {
          name: "bash",
          args: {
            command: "echo result",
            description: "Run detached",
            wait_seconds: positiveWait ? 0.2 : 0,
          },
        };
      });
      const cwd = await realpath(fixture.cwd);
      const { ConversationEventHub } = await import("../events/conversation-event-hub.js");
      const { DurableTurnLifecycle } = await import("../artifacts/turn-lifecycle.js");
      const { AgentCoreSessionService } = await import("./agent-core-session-service.js");
      const { AgentSessionRegistry } = await import("./agent-session-registry.js");
      const { executionRepository: executions } = await import(
        "../executions/execution-repository.js"
      );
      const { backgroundBashHandler } = await import("./background-bash.js");
      const { JobCoordinator } = await import("../jobs/job-coordinator.js");
      const { JobRepository } = await import("../../storage/sqlite/repositories/job-repository.js");
      const { SqliteStateStore } = await import("../../storage/sqlite/state-store.js");
      const store = new SqliteStateStore({ path: ":memory:" });
      cleanup.push(() => store.close());
      const events = new ConversationEventHub();
      const bridge = backgroundBashHandler(
        new JobCoordinator(new JobRepository(store)),
        executions,
        events,
      );
      let atCrashPoint = false;
      let releaseReply!: () => void;
      const replyGate = new Promise<void>((resolve) => {
        releaseReply = resolve;
      });
      let submissions = 0;
      let reconciliationFailures = 0;
      let observerFailures = 0;
      const manager = new AgentRuntimeManager(
        undefined,
        undefined,
        undefined,
        async (workspace, sessionId, operation, signal) => {
          if (
            phase === "expired abort" &&
            atCrashPoint &&
            operation.action === "execution_notifications" &&
            reconciliationFailures === 0
          ) {
            reconciliationFailures++;
            throw new Error("Temporary execution reconciliation failure");
          }
          if (
            phase === "retry reload" &&
            operation.action === "execution_wait" &&
            observerFailures < 5
          ) {
            observerFailures++;
            throw new Error("Temporary execution observation failure");
          }
          if (
            positiveWait &&
            (operation.action === "execution_status" || operation.action === "execution_detach")
          ) {
            const record = await executions.get(workspace, executionId);
            if (!record) throw new Error("Expected an admitted execution");
            if (operation.action === "execution_detach") {
              atCrashPoint = true;
              await replyGate;
              signal.throwIfAborted();
            }
            return { execution_id: executionId, status: record.status };
          }
          if (operation.action !== "bash_submit")
            return bridge(workspace, sessionId, operation, signal);
          const record = await executions.start(workspace, {
            execution_id: executionId,
            kind: "job",
            surface: "pi",
            producer: "fixture",
            correlation: {
              job_id: "fixture-job",
              session_id: sessionId,
              operation_id: operation.operationId,
            },
            request: {
              tool: "bash",
              background: true,
              ...(operation.waitSeconds
                ? { foreground_wait_until: Date.now() + operation.waitSeconds * 1000 }
                : { completion_notification: "pending" }),
            },
          });
          if (++submissions === 1) {
            if (!positiveWait) atCrashPoint = true;
            if (phase === "admission") await replyGate;
          }
          return { execution_id: executionId, status: record.status };
        },
      );
      const repository = new AgentSessionRepository();
      const service = new AgentCoreSessionService(
        events,
        { environment: async () => ({}) },
        {},
        {
          manager,
          repository,
          registry: new AgentSessionRegistry(),
          turns: new DurableTurnLifecycle(events, executions),
          executions,
        },
      );
      cleanup.push(async () => {
        releaseReply();
        await service.shutdownAll();
      });
      service.configureProductLifecycle({
        observe(workspace, _sessionId, event) {
          const worker = service.liveRuntime(workspace);
          if (event.type === "interaction.requested" && event.title === "Run bash?")
            void worker?.sendNotification("extension_ui_response", { id: event.id, value: "once" });
        },
      });
      const created = await service.create(cwd, {
        model: `${fixture.model.provider}/lab`,
        thinking: "off",
        skills: [],
        extensions: [],
      });
      if (!("id" in created)) throw new Error(created.error);
      const original = service.liveRuntime(cwd)!;
      expect(await original.sendCommand("prompt", { message: "Launch" })).toMatchObject({
        success: true,
      });
      await vi.waitFor(
        () =>
          expect(atCrashPoint, `Managed bridge did not reach the ${phase} crash point`).toBe(true),
        { timeout: 15_000 },
      );
      if (positiveWait) {
        const record = await executions.get(cwd, executionId);
        expect(record?.request.completion_notification).toBeUndefined();
        expect(await executions.isForegroundWaiting(cwd, executionId)).toBe(false);
      }
      if (phase === "retry reload") {
        await vi.waitFor(
          async () => {
            expect(observerFailures).toBe(5);
            expect(original.hasRecoveringExecutionNotifications).toBe(true);
            expect(original.hasActiveExecutions).toBe(false);
            expect(manager.hasActiveTasks(original)).toBe(true);
            expect(await original.sendCommand("get_state")).toMatchObject({
              data: { busy: false },
            });
          },
          { timeout: 22_000 },
        );
        // No change to the model revision. A reload should wait for delivery.
        await service.reloadConfiguration();
        expect(service.liveRuntime(cwd)).toBe(original);
        expect(original.isClosed).toBe(false);
      } else if (phase === "idle") {
        await vi.waitFor(
          async () => {
            expect(await original.sendCommand("get_state")).toMatchObject({
              data: { busy: false },
            });
            expect(original.hasActiveExecutions).toBe(true);
          },
          { timeout: 10_000 },
        );
      } else {
        expect(original.hasActiveExecutions).toBe(false);
      }
      if (phase !== "retry reload") {
        if (phase === "expired abort") {
          expect(await original.sendCommand("abort")).toMatchObject({ success: true });
        } else {
          original.child.kill("SIGKILL");
          await vi.waitFor(() => expect(original.isClosed).toBe(true));
        }
        releaseReply();
        await vi.waitFor(
          async () => {
            const replacement = service.liveRuntime(cwd);
            expect(replacement).not.toBeNull();
            if (phase === "expired abort") expect(replacement).toBe(original);
            else expect(replacement).not.toBe(original);
            expect(await replacement!.sendCommand("get_state")).toMatchObject({
              data: { busy: false },
            });
            expect(replacement!.hasActiveExecutions).toBe(true);
          },
          { timeout: 40_000 },
        );
      }
      if (phase === "expired abort") expect(reconciliationFailures).toBe(1);

      await executions.finish(cwd, executionId, { status: "succeeded", producer: "fixture" });
      await vi.waitFor(
        async () => {
          const messages = await repository.messages(cwd, created.id);
          expect(JSON.stringify(messages).match(/Recovered execution reported\./g)).toHaveLength(1);
          expect(await executions.pendingBackgroundNotifications(cwd, created.id)).toEqual([]);
        },
        { timeout: phase === "retry reload" ? 25_000 : 10_000 },
      );
      if (phase === "retry reload")
        await vi.waitFor(() => expect(original.isClosed).toBe(true), { timeout: 10_000 });
      expect(await executions.list(cwd, { background: true, session_id: created.id })).toHaveLength(
        1,
      );
    },
    90_000,
  );

  it.each([
    { wait: 0, busy: false },
    { wait: 0.05, busy: true },
    { wait: 0.05, busy: true, failAfterCollect: true },
  ])(
    "automatically reports a Bash task once with wait_seconds=$wait and busy=$busy failAfterCollect=$failAfterCollect",
    async ({ wait, busy, failAfterCollect }) => {
      let taskId: string | undefined;
      let wakeRequests = 0;
      let failed = false;
      let releaseUserTurn!: () => void;
      const holdUserTurn = new Promise<void>((resolve) => {
        releaseUserTurn = resolve;
      });
      let beginUserTurn!: () => void;
      const userTurnStarted = new Promise<void>((resolve) => {
        beginUserTurn = resolve;
      });
      const fixture = await modelFixture(async (body) => {
        const tools = body.messages.filter((message) => message.role === "tool");
        const latestInput = JSON.stringify(
          body.messages.findLast((message) => message.role === "user")?.content ?? "",
        );
        if (latestInput.includes("Confirm reopened")) return "Session reopened.";
        if (latestInput.includes("Keep working")) {
          beginUserTurn();
          await holdUserTurn;
          return "User turn finished.";
        }
        if (latestInput.includes("Background execution finished.")) {
          expect(latestInput).toContain(taskId);
          if (tools.length === 1) {
            wakeRequests++;
            return { name: "execution_task", args: { action: "collect", task_id: taskId } };
          }
          expect(tools.at(-1)!.content).toContain('"status":"completed"');
          expect(tools.at(-1)!.content).toContain("bash-result");
          if (failAfterCollect && !failed) {
            failed = true;
            return { unauthorized: true };
          }
          return "Bash finished automatically.";
        }
        if (!tools.length)
          return {
            name: "bash",
            args: {
              command:
                "echo run >> bash-runs.txt; while [ ! -f release ]; do sleep 0.02; done; echo bash-result",
              description: "Run a gated command",
              wait_seconds: wait,
              timeout: 20,
            },
          };
        expect(tools[0]!.content).toContain('"status":"running"');
        taskId = tools[0]!.content.match(/"task_id":"([a-f0-9]{64})"/)?.[1];
        expect(taskId).toBeDefined();
        return "Bash dispatched.";
      });
      const manager = new AgentRuntimeManager();
      cleanup.push(async () => {
        releaseUserTurn();
        await manager.shutdownAll();
      });
      const options = {
        cwd: await realpath(fixture.cwd),
        sessionsRoot: join(await realpath(fixture.cwd), ".pi-science/agent-sessions"),
        model: fixture.model,
        thinking: "off" as const,
        allowedTools: ["bash"],
      };
      const runtime = await manager.start("background-bash", options);
      const settled: string[] = [];
      const rendered: unknown[] = [];
      runtime.on("event", (event) => {
        if (event.type === "operation.settled") settled.push(String(event.runId));
        if (
          typeof event.runId === "string" &&
          (event.runId.startsWith("background-execution-") ||
            event.runId === promptOperationId(runtime.sessionId, "hold-bash")) &&
          event.type === "message.completed"
        )
          rendered.push(event.message);
      });
      await hostLimits(runtime, options.cwd, "launch-bash", { max_executions: 1, max_seconds: 30 });
      expect(
        await runHiddenPrompt(
          runtime,
          "Launch Bash",
          "launch-bash",
          Date.now() + 20_000,
          approveBashOnce(runtime),
        ),
      ).toBe("Bash dispatched.");
      expect(manager.hasActiveTasks(runtime)).toBe(true);
      expect(await runtime.sendCommand("get_state")).toMatchObject({ data: { busy: false } });
      const { hasActiveWorkspaceRuntimes, closeIdleWorkspaceRuntimes } = await import(
        "./agent-runtime-manager.js"
      );
      expect(await hasActiveWorkspaceRuntimes(options.cwd)).toBe(true);
      await expect(closeIdleWorkspaceRuntimes(options.cwd)).rejects.toThrow();

      const taskPath = join(
        options.cwd,
        ".pi-science/agent-executions",
        createHash("sha256").update(runtime.sessionId).digest("hex"),
        `${taskId}.json`,
      );
      const userTurn = busy
        ? runHiddenPrompt(runtime, "Keep working", "hold-bash", Date.now() + 20_000)
        : undefined;
      if (userTurn) {
        void userTurn.catch(() => undefined);
        await userTurnStarted;
      }
      await writeFile(join(options.cwd, "release"), "");
      if (userTurn) {
        await vi.waitFor(
          async () => {
            expect(JSON.parse(await readFile(taskPath, "utf8"))).toMatchObject({
              status: "completed",
              notification_pending: true,
            });
          },
          { timeout: 5000 },
        );
        await vi.waitFor(
          async () => {
            expect(await runtime.sendCommand("get_state")).toMatchObject({
              data: { queues: [expect.objectContaining({ kind: "followUp" })] },
            });
          },
          { timeout: 5000 },
        );
        expect(wakeRequests).toBe(0);
        releaseUserTurn();
        if (failAfterCollect) await expect(userTurn).rejects.toThrow();
        else expect(await userTurn).toBe("Bash finished automatically.");
      }
      const operationId =
        busy && !failAfterCollect
          ? promptOperationId(runtime.sessionId, "hold-bash")
          : `background-execution-${taskId}`;
      await vi.waitFor(() => expect(settled).toContain(operationId), { timeout: 10000 });
      expect(wakeRequests).toBe(1);
      expect(JSON.stringify(rendered)).toContain("Bash finished automatically.");
      expect(await readFile(join(options.cwd, "bash-runs.txt"), "utf8")).toBe("run\n");
      const repository = new AgentSessionRepository();
      const history = await repository.messages(options.cwd, runtime.sessionId);
      expect(history.filter((message) => message.role === "user")).toHaveLength(busy ? 2 : 1);
      expect(JSON.stringify(history.filter((message) => message.role === "assistant"))).toContain(
        "Bash finished automatically.",
      );
      if (busy && !failAfterCollect)
        expect(settled).not.toContain(`background-execution-${taskId}`);

      const sessionId = runtime.sessionId;
      await manager.stop("background-bash");
      if (busy) {
        // If a worker exited before acknowledging the notification, the durable
        // lane result still prevents another reply when the session reopens.
        const task = JSON.parse(await readFile(taskPath, "utf8"));
        await writeFile(taskPath, JSON.stringify({ ...task, notification_pending: true }));
      }
      const reopened = await manager.start("background-bash", { ...options, sessionId });
      expect(
        await runHiddenPrompt(reopened, "Confirm reopened", "reopen-bash", Date.now() + 15_000),
      ).toBe("Session reopened.");
      expect(wakeRequests).toBe(1);
    },
    45_000,
  );

  it.each(["cancelled", "timed_out"])(
    "settles a detached Bash as %s",
    async (expected) => {
      const fixture = await modelFixture((body) => {
        const tools = body.messages.filter((message) => message.role === "tool");
        if (!tools.length)
          return {
            name: "bash",
            args: {
              command: "sleep 15; touch should-not-exist",
              description: "Run a long command",
              wait_seconds: 0,
              timeout: expected === "timed_out" ? 1 : 30,
            },
          };
        if (tools.length === 1) {
          expect(tools[0]!.content).toContain('"status":"running"');
          const taskId = tools[0]!.content.match(/"task_id":"([a-f0-9]{64})"/)?.[1];
          return {
            name: "execution_task",
            args: { action: expected === "cancelled" ? "cancel" : "collect", task_id: taskId },
          };
        }
        expect(tools.at(-1)!.content).toContain(`"status":"${expected}"`);
        return "Execution settled.";
      });
      const manager = new AgentRuntimeManager();
      cleanup.push(() => manager.shutdownAll());
      const cwd = await realpath(fixture.cwd);
      const runtime = await manager.start("background-stop", {
        cwd,
        sessionsRoot: join(cwd, ".pi-science/agent-sessions"),
        model: fixture.model,
        thinking: "off",
        allowedTools: ["bash"],
      });
      expect(
        await runHiddenPrompt(
          runtime,
          "Run with a limit",
          "interrupt-bash",
          Date.now() + 20_000,
          approveBashOnce(runtime),
        ),
      ).toBe("Execution settled.");
      expect(manager.hasActiveTasks(runtime)).toBe(false);
      await expect(readFile(join(cwd, "should-not-exist"))).rejects.toMatchObject({
        code: "ENOENT",
      });
    },
    35_000,
  );
  it.each(["recover", "delete", "switch model"])(
    "allows %s with a deferred completion",
    async (action) => {
      let taskId: string | undefined;
      let oldFailures = 0;
      let newReports = 0;
      const fixture = await modelFixture((body, _index, authorization) => {
        const latest = body.messages.findLastIndex((message) => message.role === "user");
        const input = JSON.stringify(body.messages[latest]?.content);
        const tools = body.messages.filter((message) => message.role === "tool");
        if (!tools.length)
          return {
            name: "bash",
            args: {
              description: "Wait then record an output",
              command:
                "echo run >> runs.txt; while [ ! -f release ]; do sleep 0.02; done; echo report-value",
              wait_seconds: 0,
              timeout: 20,
            },
          };
        if (!input.includes("Background execution finished.")) {
          taskId = tools[0]!.content.match(/"task_id":"([a-f0-9]{64})"/)?.[1];
          expect(taskId).toBeDefined();
          return "Task started.";
        }
        const collected = body.messages
          .slice(latest + 1)
          .some((message) => message.role === "tool");
        if (!collected)
          return { name: "execution_task", args: { action: "collect", task_id: taskId } };
        expect(tools.at(-1)!.content).toContain("report-value");
        if (authorization === "Bearer local-only" && body.model !== "lab-b") {
          oldFailures++;
          return { unauthorized: true };
        }
        expect(authorization).toBe(
          action === "switch model" ? "Bearer local-only" : "Bearer next-test-credential",
        );
        if (action === "switch model") expect(body.model).toBe("lab-b");
        newReports++;
        return "Task reported after recovery.";
      }, action === "switch model");
      const cwd = await realpath(fixture.cwd);
      const { ConversationEventHub } = await import("../events/conversation-event-hub.js");
      const { AgentCoreSessionService } = await import("./agent-core-session-service.js");
      const service = new AgentCoreSessionService(new ConversationEventHub(), {
        environment: async () => ({}),
      });
      cleanup.push(() => service.shutdownAll());
      const created = await service.create(cwd, {
        model: `${fixture.model.provider}/${fixture.model.modelId}`,
        thinking: "off",
        skills: [],
        extensions: [],
      });
      if (!("id" in created)) throw new Error(created.error);
      const runtime = service.liveRuntime(cwd)!;
      expect(
        await runHiddenPrompt(
          runtime,
          "Launch background work",
          "retry-background",
          Date.now() + 20_000,
          approveBashOnce(runtime),
        ),
      ).toBe("Task started.");
      await writeFile(join(cwd, "release"), "");
      await vi.waitFor(
        async () => {
          expect(await runtime.sendCommand("get_state")).toMatchObject({
            data: {
              lastResult: { operationId: `background-execution-${taskId}`, status: "failed" },
            },
          });
          expect(runtime.hasPendingExecutionNotifications).toBe(true);
        },
        { timeout: 10_000 },
      );
      await vi.waitFor(() => expect(runtime.hasReadyExecutionNotifications).toBe(false));
      expect(oldFailures).toBeGreaterThan(0);
      const modelConfig = new ModelConfigService();
      if (action === "delete") {
        expect(await service.delete(cwd, created.id)).toMatchObject({ success: true });
        expect(service.liveRuntime(cwd)).toBeNull();
        return;
      }
      let expectedRevision = modelConfig.readSync().revision;
      if (action === "switch model") {
        const config = {
          model: `${fixture.model.provider}/lab`,
          thinking: "off",
          skills: [],
          extensions: [],
        };
        expect(
          await service.configure(cwd, created.id, `${fixture.model.provider}/lab`, "off", config),
        ).toMatchObject({ success: true });
        expect(runtime.hasReadyExecutionNotifications).toBe(false);
        expect(
          await service.configure(
            cwd,
            created.id,
            `${fixture.model.provider}/lab-b`,
            "off",
            config,
          ),
        ).toMatchObject({ success: true });
      } else {
        // A same-revision reload can retire the worker even if its durable reply
        // was deferred. The next publication must still find the cold session.
        await service.reloadConfiguration();
        expect(service.liveRuntime(cwd)).toBeNull();
        service.configureBeforeStart(async () => {
          throw new Error("Injected Worker startup failure");
        });
        await modelConfig.setCredential(fixture.model.provider, modelConfig.readSync().revision, {
          source: "managed",
          secret: "unready-test-credential",
        });
        await expect(service.reloadConfiguration()).rejects.toThrow();
        expect(service.liveRuntime(cwd)).toBeNull();
        service.configureBeforeStart(null);
        const snapshot = await modelConfig.setCredential(
          fixture.model.provider,
          modelConfig.readSync().revision,
          {
            source: "managed",
            secret: "next-test-credential",
          },
        );
        expectedRevision = snapshot.revision;
        await service.reloadConfiguration();
        await vi.waitFor(() =>
          expect(service.liveRuntime(cwd)?.modelConfigRevision).toBe(snapshot.revision),
        );
      }

      const repository = new AgentSessionRepository();
      await vi.waitFor(
        async () => {
          expect(await repository.messages(cwd, created.id)).toEqual(
            expect.arrayContaining([
              expect.objectContaining({
                role: "assistant",
                content: expect.arrayContaining([
                  expect.objectContaining({ text: "Task reported after recovery." }),
                ]),
              }),
            ]),
          );
          expect(service.liveRuntime(cwd)?.hasPendingExecutionNotifications).toBe(false);
        },
        { timeout: 10_000 },
      );
      expect(service.liveRuntime(cwd)?.modelConfigRevision).toBe(expectedRevision);
      if (action === "switch model") expect(service.liveRuntime(cwd)).toBe(runtime);
      expect(newReports).toBe(1);
      expect(await readFile(join(cwd, "runs.txt"), "utf8")).toBe("run\n");
    },
    45_000,
  );

  it("does not attribute workspace changes to either of two overlapping Bash invocations", async () => {
    const fixture = await modelFixture((body) => {
      const lastInput = body.messages.findLastIndex((message) => message.role === "user");
      const input = JSON.stringify(body.messages[lastInput]?.content);
      if (input.includes("Background execution finished.")) return "Background reported.";
      const followUp = input.includes("Run the writer");
      if (input.includes("Run an isolated writer")) {
        return body.messages.slice(lastInput + 1).some((message) => message.role === "tool")
          ? "Isolated writer finished."
          : {
              name: "bash",
              args: { command: "echo clean > solo.csv", description: "Write isolated CSV" },
            };
      }
      if (body.messages.slice(lastInput + 1).some((message) => message.role === "tool"))
        return followUp ? "Writer finished." : "Background started.";
      return {
        name: "bash",
        args: followUp
          ? {
              command: "echo name,value > b.csv; while [ ! -f release-b ]; do sleep 0.02; done",
              description: "Write a CSV",
              timeout: 20,
            }
          : {
              command: "while [ ! -f release-a ]; do sleep 0.02; done",
              description: "Wait for a gate",
              timeout: 20,
              wait_seconds: 0,
            },
      };
    });
    const cwd = await realpath(fixture.cwd);
    const manager = new AgentRuntimeManager();
    cleanup.push(() => manager.shutdownAll());
    const runtime = await manager.start("overlapping-bash", {
      cwd,
      sessionsRoot: join(cwd, ".pi-science/agent-sessions"),
      model: fixture.model,
      allowedTools: ["bash"],
    });
    expect(
      await runHiddenPrompt(
        runtime,
        "Start a background wait",
        "bg-wait",
        Date.now() + 15_000,
        approveBashOnce(runtime),
      ),
    ).toBe("Background started.");
    const writer = runHiddenPrompt(
      runtime,
      "Run the writer",
      "bg-writer",
      Date.now() + 20_000,
      approveBashOnce(runtime),
    );
    void writer.catch(() => undefined);
    await vi.waitFor(
      async () => {
        expect(await readFile(join(cwd, "b.csv"), "utf8")).toBe("name,value\n");
      },
      { timeout: 5000 },
    );
    const { executionRepository } = await import("../executions/execution-repository.js");
    const records = async () =>
      (await executionRepository.list(cwd)).filter((execution) => execution.producer === "bash");
    await writeFile(join(cwd, "release-a"), "");
    await vi.waitFor(
      async () => {
        const executions = await records();
        expect(executions).toHaveLength(2);
        expect(executions.find((execution) => execution.status === "succeeded")).toMatchObject({
          result: { artifact_attribution_skipped: "concurrent_execution" },
          files: { written: [] },
          artifacts: [],
        });
      },
      { timeout: 5000 },
    );
    await vi.waitFor(
      async () => {
        expect(await runtime.sendCommand("get_state")).toMatchObject({
          data: { queues: [expect.objectContaining({ kind: "followUp" })] },
        });
      },
      { timeout: 5000 },
    );
    await writeFile(join(cwd, "release-b"), "");
    expect(await writer).toBe("Background reported.");
    for (const execution of await records()) {
      expect(execution).toMatchObject({
        status: "succeeded",
        result: { artifact_attribution_skipped: "concurrent_execution" },
        files: { written: [] },
        artifacts: [],
      });
    }
    await vi.waitFor(
      async () => {
        expect(manager.hasActiveTasks(runtime)).toBe(false);
        expect(await runtime.sendCommand("get_state")).toMatchObject({ data: { busy: false } });
      },
      { timeout: 5000 },
    );
    for (const owner of [undefined, { pid: 2_147_483_647 }]) {
      await executionRepository.start(cwd, {
        kind: "kernel_cell",
        surface: "python",
        producer: "node-kernel-gateway",
        created_at: "2020-01-01T00:00:00.000Z",
        runtime: owner ? { gateway_owner: owner } : {},
      });
    }
    expect(
      await runHiddenPrompt(
        runtime,
        "Run an isolated writer",
        "isolated-writer",
        Date.now() + 15_000,
        approveBashOnce(runtime),
      ),
    ).toBe("Isolated writer finished.");
    expect(
      (await records()).find((execution) => JSON.stringify(execution.request).includes("solo.csv")),
    ).toMatchObject({
      files: { written: [expect.objectContaining({ path: "solo.csv" })] },
      artifacts: [expect.objectContaining({ relation: "output" })],
    });
  }, 45_000);

  it("keeps a background Bash and later conversation turns from claiming each other's files", async () => {
    let reading!: () => void;
    let finishReading!: () => void;
    const readStarted = new Promise<void>((resolve) => {
      reading = resolve;
    });
    const readGate = new Promise<void>((resolve) => {
      finishReading = resolve;
    });
    const fixture = await modelFixture(async (body) => {
      const last = body.messages.findLastIndex((message) => message.role === "user");
      const input = JSON.stringify(body.messages[last]?.content);
      const usedTool = body.messages.slice(last + 1).some((message) => message.role === "tool");
      if (input.includes("Background execution finished.")) return "Background done.";
      if (input.includes("Ask a question")) {
        reading();
        await readGate;
        return "Answer without files.";
      }
      if (input.includes("Write a report"))
        return usedTool
          ? "Report written."
          : {
              name: "write",
              args: { path: "report.csv", content: "foreground\n" },
            };
      return usedTool
        ? "Background started."
        : {
            name: "bash",
            args: {
              command: "while [ ! -f release ]; do sleep .02; done; echo background > a.csv",
              description: "Write in the background",
              timeout: 25,
              wait_seconds: 0,
            },
          };
    });
    const cwd = await realpath(fixture.cwd);
    const { ConversationEventHub } = await import("../events/conversation-event-hub.js");
    const { AgentCoreSessionService } = await import("./agent-core-session-service.js");
    const { DurableTurnLifecycle } = await import("../artifacts/turn-lifecycle.js");
    const { turnArtifactRepository } = await import("../artifacts/turn-artifact-repository.js");
    const { executionRepository } = await import("../executions/execution-repository.js");
    const events = new ConversationEventHub();
    const service = new AgentCoreSessionService(events, { environment: async () => ({}) });
    cleanup.push(async () => {
      finishReading();
      await service.shutdownAll();
    });
    const config = {
      model: `${fixture.model.provider}/lab`,
      thinking: "off",
      skills: [],
      extensions: [],
    };
    const created = await service.create(cwd, config);
    if (!("id" in created)) throw new Error(created.error);
    const sessionId = created.id;
    const runtime = service.liveRuntime(cwd)!;
    expect(
      await runHiddenPrompt(
        runtime,
        "Launch Bash",
        "launch-overlap",
        Date.now() + 20_000,
        approveBashOnce(runtime),
      ),
    ).toBe("Background started.");

    const turns = new DurableTurnLifecycle(events);
    const prompt = async (message: string, id: string) => {
      const operationId = promptOperationId(sessionId, id);
      expect(
        await service.command(cwd, sessionId, "prompt", { message, client_message_id: id }, config),
      ).toMatchObject({ success: true });
      return operationId;
    };
    const settled = async (operationId: string) =>
      vi.waitFor(
        async () => {
          expect(await runtime.sendCommand("get_operation_result", { operationId })).toMatchObject({
            data: { status: "completed" },
          });
          expect(await turns.unfinished(cwd, sessionId, operationId)).toBe(false);
        },
        { timeout: 10_000 },
      );

    await settled(await prompt("Write a report", "write-overlap"));
    expect(await readFile(join(cwd, "report.csv"), "utf8")).toBe("foreground\n");

    const question = await prompt("Ask a question", "question-overlap");
    await readStarted;
    await writeFile(join(cwd, "release"), "");
    await vi.waitFor(
      async () => {
        const record = (await executionRepository.list(cwd)).find(
          (entry) => entry.producer === "bash",
        );
        expect(record).toMatchObject({
          status: "succeeded",
          files: { written: [] },
          artifacts: [],
          result: { artifact_attribution_skipped: "concurrent_execution" },
        });
      },
      { timeout: 10_000 },
    );
    finishReading();
    await settled(question);
    expect(await readFile(join(cwd, "a.csv"), "utf8")).toBe("background\n");
    expect(
      (await turnArtifactRepository.forSession(cwd, sessionId)).filter(
        (record) => record.turn_id === question,
      ),
    ).toEqual([]);
  }, 45_000);

  const python = spawnSync("python3", ["-c", "import sys; print(sys.executable)"], {
    encoding: "utf8",
  });
  it.skipIf(python.status !== 0 || process.platform === "win32").each([
    { wait: 0, action: "collect", status: "completed" },
    { wait: 0.05, action: "collect", status: "completed", automatic: true },
    { wait: 0, action: "cancel", status: "cancelled" },
  ])(
    "uses one Notebook execution with wait_seconds=$wait and $action",
    async ({ wait, action, status, automatic }) => {
      let workspace: string;
      const fixture = await modelFixture(async (body, _index, authorization) => {
        const lastInput = body.messages.findLastIndex((message) => message.role === "user");
        const latestInput = JSON.stringify(body.messages[lastInput]?.content);
        const tools = body.messages.filter((message) => message.role === "tool");
        if (latestInput.includes("Run an overlapping Bash")) {
          if (body.messages.slice(lastInput + 1).some((message) => message.role === "tool"))
            return "Bash writer settled.";
          return {
            name: "bash",
            args: {
              command:
                "echo ready > bash-ready; while [ ! -f kernel.csv ]; do sleep 0.02; done; echo 42 > bash.csv",
              description: "Write a file during the notebook cell",
              timeout: 12,
            },
          };
        }
        if (latestInput.includes("Try an overlapping run")) {
          if (body.messages.slice(lastInput + 1).some((message) => message.role === "tool")) {
            expect(tools.at(-1)!.content).toContain("This kernel is busy");
            return "Overlapping Notebook run rejected.";
          }
          return {
            name: "notebook_run",
            args: {
              path: "./other.ipynb",
              cell_ids: ["prepare", "read-state"],
              description: "Try to restart the same kernel",
              clean_kernel: true,
            },
          };
        }
        const notification = latestInput.includes("Background execution finished.");
        if (notification) {
          expect(body.model).toBe("lab-b");
          expect(authorization).toBe("Bearer rotated-test-credential");
        }
        if (!tools.length)
          return {
            name: "notebook_run",
            args: {
              path: "background.ipynb",
              cell_ids: ["prepare", "read-state"],
              description: "Run two dependent cells",
              wait_seconds: wait,
              timeout_seconds: 15,
            },
          };
        const collected =
          tools.at(-1)!.content.includes('"status":"completed"') ||
          tools.at(-1)!.content.includes('"status":"cancelled"');
        if (!collected) {
          expect(tools[0]!.content).toContain('"status":"running"');
          const taskId = tools[0]!.content.match(/"task_id":"([a-f0-9]{64})"/)?.[1];
          await vi.waitFor(
            async () => {
              expect(await readFile(join(workspace, "cell-runs.txt"), "utf8")).toBe("ran\n");
            },
            { timeout: 7000 },
          );
          if (automatic && !notification) return "Notebook dispatched.";
          if (!automatic && action === "collect")
            await writeFile(join(workspace, "release-cell"), "");
          return { name: "execution_task", args: { action, task_id: taskId } };
        }
        expect(tools.at(-1)!.content).toContain(`"status":"${status}"`);
        if (action === "collect") expect(tools.at(-1)!.content).toContain("notebook-value 42");
        return "Notebook settled.";
      }, automatic);
      workspace = await realpath(fixture.cwd);
      const notebookPath = join(workspace, "background.ipynb");
      const pythonPath = python.stdout.trim();
      const prefix = dirname(dirname(pythonPath));
      const cells = [
        [
          "prepare",
          [
            "from pathlib import Path",
            "import time",
            "with open('cell-runs.txt', 'a') as log: log.write('ran\\n')",
            ...(automatic
              ? [
                  "while not Path('bash-ready').exists(): time.sleep(0.02)",
                  "Path('kernel.csv').write_text('kernel')",
                ]
              : []),
            "while not Path('release-cell').exists(): time.sleep(0.02)",
            "value = 42",
          ].join("\n"),
        ],
        ["read-state", "print('notebook-value', value)"],
      ].map(([id, source]) => ({
        id,
        source,
        cell_type: "code",
        execution_count: null,
        metadata: {},
        outputs: [],
      }));
      await writeFile(
        notebookPath,
        JSON.stringify({
          cells,
          nbformat: 4,
          nbformat_minor: 5,
          metadata: {
            kernelspec: { name: "python3", display_name: "Python 3", language: "python" },
          },
        }),
      );
      await writeFile(join(workspace, "other.ipynb"), await readFile(notebookPath));
      const { buildApp } = await import("../../app/app.js");
      const { createServerModules } = await import("../../app/server-modules.js");
      const config = {
        host: "127.0.0.1",
        port: 0,
        corsOrigins: [],
        maxBodyBytes: 1024 * 1024,
        upstreamTimeoutMs: 5000,
        nodeSessions: false,
        nodeSse: false,
        nodeFiles: false,
        nodePiManager: false,
        logLevel: "silent" as const,
        internalToken: "notebook-test-token",
      };
      const modules = createServerModules(config, { sqliteEnabled: !!automatic });
      const environment = vi.spyOn(modules.environments, "ensure").mockResolvedValue({
        ready: true,
        workspace,
        prefix,
        python: pythonPath,
        pip: "",
        npm: { local_prefix: "", global_prefix: "", cache: "" },
      });
      cleanup.push(async () => {
        environment.mockRestore();
      });
      const app = buildApp(config, modules);
      cleanup.push(() => app.close());
      const url = await app.listen({ port: 0, host: config.host });
      const { AgentCoreSessionService } = await import("./agent-core-session-service.js");
      const service = new AgentCoreSessionService(
        modules.events,
        {
          environment: async () => ({}),
        },
        {
          backendUrl: url,
          internalToken: config.internalToken,
          onWorkerExit: (cwd, sessionId) => modules.kernels.shutdownOwner(cwd, sessionId),
        },
      );
      cleanup.push(() => service.shutdownAll());
      const sessionConfig = {
        model: `${fixture.model.provider}/${fixture.model.modelId}`,
        thinking: "off",
        skills: [],
        extensions: [],
      };
      const created = await service.create(workspace, sessionConfig);
      if (!("id" in created)) throw new Error(created.error);
      const runtime = service.liveRuntime(workspace)!;
      const approveNotebook: NonNullable<Parameters<typeof runHiddenPrompt>[4]> = (event) => {
        if (event.type === "interaction.requested" && event.title === "Run notebook?")
          void runtime.sendNotification("extension_ui_response", { id: event.id, value: "once" });
      };
      expect(
        await runHiddenPrompt(
          runtime,
          "Run Notebook",
          "notebook-background",
          Date.now() + 25_000,
          approveNotebook,
        ),
      ).toBe(automatic ? "Notebook dispatched." : "Notebook settled.");
      if (automatic) {
        expect(await service.delete(workspace, created.id)).toMatchObject({
          success: false,
          code: "busy",
        });
        expect(
          await service.configure(
            workspace,
            created.id,
            `${fixture.model.provider}/lab-b`,
            "off",
            sessionConfig,
          ),
        ).toMatchObject({ success: true });
        expect(
          await runHiddenPrompt(
            runtime,
            "Try an overlapping run",
            "overlapping-notebook",
            Date.now() + 15_000,
            approveNotebook,
          ),
        ).toBe("Overlapping Notebook run rejected.");
        expect(
          await runHiddenPrompt(
            runtime,
            "Run an overlapping Bash",
            "evidence-overlap",
            Date.now() + 15_000,
            approveBashOnce(runtime),
          ),
        ).toBe("Bash writer settled.");
        expect(await readFile(join(workspace, "bash.csv"), "utf8")).toBe("42\n");
        expect(await readFile(join(workspace, "kernel.csv"), "utf8")).toBe("kernel");
        expect(await readFile(join(workspace, "cell-runs.txt"), "utf8")).toBe("ran\n");
        const configService = new ModelConfigService();
        const before = configService.readSync();
        const after = await configService.setCredential(fixture.model.provider, before.revision, {
          source: "managed",
          secret: "rotated-test-credential",
        });
        expect(after.credential_refs[fixture.model.provider]).not.toBe(
          before.credential_refs[fixture.model.provider],
        );
        await service.reloadConfiguration();
        expect(service.liveRuntime(workspace)).toBe(runtime);
        await writeFile(join(workspace, "release-cell"), "");
        const repository = new AgentSessionRepository();
        await vi.waitFor(
          async () => {
            const history = await repository.messages(workspace, runtime.sessionId);
            expect(history.filter((message) => message.role === "user")).toHaveLength(3);
            expect(
              JSON.stringify(history.filter((message) => message.role === "assistant")),
            ).toContain("Notebook settled.");
          },
          { timeout: 10000 },
        );
        expect(runtime.isClosed).toBe(true);
        expect(service.liveRuntime(workspace)?.modelConfigRevision).toBe(after.revision);
        const executions = await modules.executions.list(workspace);
        for (const run of [
          executions.find((row) => row.kind === "kernel_cell" && row.request.cell_id === "prepare"),
          executions.find((row) => row.producer === "bash"),
        ]) {
          expect(run).toMatchObject({
            result: { artifact_attribution_skipped: "concurrent_execution" },
            files: { written: [] },
            artifacts: [],
          });
        }
      }
      expect(await readFile(join(workspace, "cell-runs.txt"), "utf8")).toBe("ran\n");
      const notebook = JSON.parse(await readFile(notebookPath, "utf8"));
      if (action === "collect") {
        expect(
          notebook.cells.map((cell: { execution_count: number }) => cell.execution_count),
        ).toEqual([1, 2]);
        expect(JSON.stringify(notebook.cells[1].outputs)).toContain("notebook-value 42");
      } else {
        expect(notebook.cells[1]).toMatchObject({ execution_count: null, outputs: [] });
      }
    },
    45_000,
  );
});
