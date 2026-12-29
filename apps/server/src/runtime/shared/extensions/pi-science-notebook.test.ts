import { afterEach, describe, expect, it, vi } from "vitest";
import registerNotebook from "./pi-science-notebook.js";

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

function batchResponse(url: string): Response | undefined {
  if (url.includes("/api/kernels/batches?"))
    return Response.json({ batch_id: "batch-test", environment_revision_id: "revision-1" });
  if (url.includes("/api/kernels/batches/")) return new Response(null, { status: 204 });
  return undefined;
}

describe("Pi-Science notebook extension", () => {
  it("reads, edits, and runs through the Node control plane", async () => {
    vi.stubEnv("PI_SCIENCE_INTERNAL_TOKEN", "test-control-token");
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init: RequestInit = {}) => {
        const url = String(input);
        calls.push({ url, init });
        const batch = batchResponse(url);
        if (batch) return batch;
        if (url.includes("/api/notebooks/document")) {
          return new Response(
            JSON.stringify({
              path: "analysis/demo.ipynb",
              sha256: "a".repeat(64),
              document: {
                metadata: { kernelspec: { language: "python" } },
                cells: [
                  {
                    id: "c1",
                    cell_type: "code",
                    source: "x = 1\n",
                    execution_count: null,
                    outputs: [],
                  },
                  {
                    id: "c2",
                    cell_type: "code",
                    source: "print(x)\n",
                    execution_count: null,
                    outputs: [],
                  },
                ],
              },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
          );
        }
        if (url.includes("/api/notebooks/edit")) {
          return new Response(
            JSON.stringify({
              ok: true,
              path: "analysis/demo.ipynb",
              sha256: "b".repeat(64),
              changed_cell_ids: ["c1"],
              stale_cell_ids: ["c1"],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/api/notebooks/output")) {
          return new Response(
            JSON.stringify({ ok: true, path: "analysis/demo.ipynb", sha256: "c".repeat(64) }),
            { status: 200 },
          );
        }
        if (url.includes("/api/kernels/execute")) {
          return new Response(
            JSON.stringify({
              ok: true,
              execution_id: "exec-1",
              status: "succeeded",
              stdout: "hello\n",
              result: "42",
              mime: {},
            }),
            { status: 200 },
          );
        }
        if (url.includes("/api/executions/exec-1")) {
          return new Response(
            JSON.stringify({
              execution_id: "exec-1",
              status: "succeeded",
              result: { stdout_preview: "1\n" },
            }),
            { status: 200 },
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    const tools = new Map<string, any>();
    registerNotebook({ registerTool: (tool: any) => tools.set(tool.name, tool) });
    const ctx = { cwd: "/workspace", sessionId: "session-1" };

    const read = await tools
      .get("notebook_read")
      .execute(
        "read-1",
        { path: "analysis/demo.ipynb", include_outputs: false },
        undefined,
        undefined,
        ctx,
      );
    expect(read.details).toMatchObject({ path: "analysis/demo.ipynb", sha256: "a".repeat(64) });
    expect(read.details.cells).toHaveLength(2);

    const edit = await tools.get("notebook_edit").execute(
      "edit-1",
      {
        path: "analysis/demo.ipynb",
        expected_sha256: "a".repeat(64),
        operations: [{ cell_id: "c1", action: "replace_source", source: "x = 2\n" }],
      },
      undefined,
      undefined,
      ctx,
    );
    expect(edit.content[0].text).toContain("New revision");

    const onUpdate = vi.fn();
    const run = await tools
      .get("notebook_run")
      .execute(
        "run-1",
        { path: "analysis/demo.ipynb", cell_ids: ["c1", "c2"] },
        undefined,
        onUpdate,
        ctx,
      );
    expect(run.content[0].text).toContain("Ran 2/2 cell(s)");
    expect(onUpdate.mock.calls.map(([update]) => update)).toEqual(
      [1, 2].map((current) => ({
        content: [],
        details: {
          progress: {
            version: 1,
            scopeId: "notebook-cells:1",
            scopeLabel: "Running notebook cells",
            current,
            total: 2,
            unit: "cells",
            totalKind: "fixed",
          },
        },
      })),
    );
    // The settled result keeps the last cell counted, so a restored thread
    // still knows how far the run got.
    expect(run.details).toMatchObject({
      progress: {
        version: 1,
        scopeId: "notebook-cells:1",
        scopeLabel: "Running notebook cells",
        current: 2,
        total: 2,
        unit: "cells",
        totalKind: "fixed",
      },
    });
    expect(
      calls
        .filter((call) => call.url.includes("/api/kernels/execute"))
        .map((call) => JSON.parse(String(call.init.body)).cell_id),
    ).toEqual(["c1", "c2"]);
    expect(
      JSON.parse(String(calls.find((call) => call.url.includes("/api/notebooks/edit"))?.init.body)),
    ).toMatchObject({ session_id: "session-1", expected_sha256: "a".repeat(64) });
    expect(
      calls
        .filter((call) => call.url.includes("/api/kernels/execute"))
        .map((call) => JSON.parse(String(call.init.body))),
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          cell_id: "c1",
          batch_id: "batch-test",
          environment_revision_id: "revision-1",
        }),
        expect.objectContaining({
          cell_id: "c2",
          batch_id: "batch-test",
          environment_revision_id: "revision-1",
        }),
      ]),
    );
    expect(calls.at(-1)).toMatchObject({
      url: expect.stringContaining("/api/kernels/batches/batch-test?"),
      init: { method: "DELETE" },
    });
    const outputCalls = calls.filter((call) => call.url.includes("/api/notebooks/output"));
    expect(outputCalls).toHaveLength(2);
    expect(JSON.parse(String(outputCalls[0]!.init.body))).toMatchObject({
      session_id: "session-1",
      expected_sha256: "a".repeat(64),
      cell_id: "c1",
      execution_count: 1,
      outputs: [
        { output_type: "stream", name: "stdout", text: "hello\n" },
        { output_type: "execute_result", data: { "text/plain": "42" } },
      ],
    });
    expect(JSON.parse(String(outputCalls[1]!.init.body))).toMatchObject({
      expected_sha256: "c".repeat(64),
      cell_id: "c2",
      execution_count: 2,
    });
    expect(run.details).toMatchObject({ notebook_revision: "c".repeat(64) });
    expect(
      calls.every(
        (call) =>
          new Headers(call.init.headers).get("x-pi-science-internal-token") ===
          "test-control-token",
      ),
    ).toBe(true);
  });

  it.each([false, true])(
    "reports processed cells around failures (continue=%s)",
    async (continueOnError) => {
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: string | URL) => {
          const url = String(input);
          const batch = batchResponse(url);
          if (batch) return batch;
          if (url.includes("/api/notebooks/document"))
            return new Response(
              JSON.stringify({
                path: "test.ipynb",
                sha256: "",
                document: {
                  metadata: {},
                  cells: [
                    { id: "c1", cell_type: "code", source: "1" },
                    { id: "c2", cell_type: "code", source: "2" },
                  ],
                },
              }),
            );
          if (url.includes("/api/kernels/execute"))
            return new Response(
              JSON.stringify({ ok: false, status: "failed", error: "failed", mime: {} }),
            );
          throw new Error(`Unexpected URL: ${url}`);
        }),
      );
      const tools = new Map<string, any>();
      registerNotebook({ registerTool: (tool: any) => tools.set(tool.name, tool) });
      const onUpdate = vi.fn();
      await tools
        .get("notebook_run")
        .execute(
          "run-1",
          { path: "test.ipynb", cell_ids: ["c1", "c2"], continue_on_error: continueOnError },
          undefined,
          onUpdate,
          { cwd: "/workspace" },
        );
      expect(
        onUpdate.mock.calls.map(([update]) => [
          update.details.progress.current,
          update.details.progress.total,
        ]),
      ).toEqual(
        continueOnError
          ? [
              [1, 2],
              [2, 2],
            ]
          : [[1, 2]],
      );
    },
  );

  it("stops after an environment revision conflict even when continue_on_error is set", async () => {
    let cells = 0;
    let saves = 0;
    const fetcher = vi.fn(async (input: string | URL, init: RequestInit = {}) => {
      const url = String(input);
      const batch = batchResponse(url);
      if (batch) return batch;
      if (url.includes("/api/notebooks/document"))
        return Response.json({
          path: "batch.ipynb",
          sha256: "a".repeat(64),
          document: {
            cells: ["c1", "c2", "c3"].map((id) => ({ id, cell_type: "code", source: "1" })),
          },
        });
      if (url.includes("/api/kernels/execute")) {
        expect(JSON.parse(String(init.body)).environment_revision_id).toBe("revision-1");
        cells += 1;
        if (cells === 1) return Response.json({ ok: true });
        return Response.json(
          { error: "The workspace environment changed. Restart the Notebook batch." },
          { status: 409 },
        );
      }
      if (url.includes("/api/notebooks/output")) {
        saves += 1;
        return Response.json({ sha256: "b".repeat(64) });
      }
      throw new Error(`Unexpected URL: ${url}`);
    });
    vi.stubGlobal("fetch", fetcher);
    const tools = new Map<string, any>();
    registerNotebook({ registerTool: (tool: any) => tools.set(tool.name, tool) });
    const result = await tools.get("notebook_run").execute(
      "run",
      {
        path: "batch.ipynb",
        cell_ids: ["c1", "c2", "c3"],
        continue_on_error: true,
      },
      undefined,
      undefined,
      { cwd: "/workspace" },
    );
    expect(result.details.execution_task_status).toBe("failed");
    expect(result.content[0].text).toContain("Restart the Notebook batch");
    expect(cells).toBe(2);
    expect(saves).toBe(1);
    expect(String(fetcher.mock.calls.at(-1)?.[0])).toContain("/api/kernels/batches/batch-test?");
  });

  it("marks control-plane failures as tool errors", async () => {
    vi.stubEnv("PI_SCIENCE_INTERNAL_TOKEN", "test-control-token");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ error: "control-plane authentication required" }), {
            status: 401,
          }),
      ),
    );

    const tools = new Map<string, any>();
    registerNotebook({ registerTool: (tool: any) => tools.set(tool.name, tool) });
    const result = await tools
      .get("notebook_read")
      .execute("read-1", { path: "analysis/demo.ipynb" }, undefined, undefined, {
        cwd: "/workspace",
      });

    expect(result).toMatchObject({ isError: true });
    expect(result.content[0].text).toContain("control-plane authentication required");
  });

  it("persists multiple rich outputs without truncating image data", async () => {
    vi.stubEnv("PI_SCIENCE_INTERNAL_TOKEN", "test-control-token");
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init: RequestInit = {}) => {
        const url = String(input);
        calls.push({ url, init });
        const batch = batchResponse(url);
        if (batch) return batch;
        if (url.includes("/api/notebooks/document")) {
          return new Response(
            JSON.stringify({
              path: "analysis/demo.ipynb",
              sha256: "a".repeat(64),
              document: {
                metadata: { kernelspec: { language: "python" } },
                cells: [
                  {
                    id: "c1",
                    cell_type: "code",
                    source: "display('hello')\n",
                    execution_count: null,
                    outputs: [],
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url.includes("/api/kernels/execute")) {
          return new Response(
            JSON.stringify({
              ok: true,
              execution_id: "exec-1",
              status: "succeeded",
              result: "figure",
              mime: {},
              outputs: [
                { output_type: "display_data", data: { "text/plain": "'shown'" } },
                {
                  output_type: "execute_result",
                  data: { "image/png": "x".repeat(20_000), "text/plain": "figure" },
                },
              ],
            }),
            { status: 200 },
          );
        }
        if (url.includes("/api/executions/exec-1"))
          return new Response(JSON.stringify({ execution_id: "exec-1", status: "succeeded" }), {
            status: 200,
          });
        if (url.includes("/api/notebooks/output"))
          return new Response(
            JSON.stringify({ ok: true, path: "analysis/demo.ipynb", sha256: "b".repeat(64) }),
            { status: 200 },
          );
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    const tools = new Map<string, any>();
    registerNotebook({ registerTool: (tool: any) => tools.set(tool.name, tool) });
    await tools
      .get("notebook_run")
      .execute("run-1", { path: "analysis/demo.ipynb", cell_ids: ["c1"] }, undefined, undefined, {
        cwd: "/workspace",
      });

    const outputRequest = calls.find((call) => call.url.includes("/api/notebooks/output"));
    const body = JSON.parse(String(outputRequest?.init.body));
    expect(body.outputs).toMatchObject([
      { output_type: "display_data", data: { "text/plain": "'shown'" } },
      { output_type: "execute_result", execution_count: 1, data: { "text/plain": "figure" } },
    ]);
    expect(body.outputs[1].data["image/png"]).toHaveLength(20_000);
  });

  it("reports an output persistence conflict after the kernel result is available", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL) => {
        const url = String(input);
        const batch = batchResponse(url);
        if (batch) return batch;
        if (url.includes("/api/notebooks/document")) {
          return new Response(
            JSON.stringify({
              path: "analysis/demo.ipynb",
              sha256: "a".repeat(64),
              document: {
                metadata: { kernelspec: { language: "python" } },
                cells: [
                  {
                    id: "c1",
                    cell_type: "code",
                    source: "1 + 1\n",
                    execution_count: null,
                    outputs: [],
                  },
                ],
              },
            }),
            { status: 200 },
          );
        }
        if (url.includes("/api/kernels/execute"))
          return new Response(
            JSON.stringify({
              ok: true,
              execution_id: "exec-1",
              status: "succeeded",
              result: "2",
              mime: {},
            }),
            { status: 200 },
          );
        if (url.includes("/api/executions/exec-1"))
          return new Response(JSON.stringify({ execution_id: "exec-1", status: "succeeded" }), {
            status: 200,
          });
        if (url.includes("/api/notebooks/output"))
          return new Response(JSON.stringify({ error: "Notebook changed since it was read" }), {
            status: 409,
          });
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    const tools = new Map<string, any>();
    registerNotebook({ registerTool: (tool: any) => tools.set(tool.name, tool) });
    const result = await tools
      .get("notebook_run")
      .execute("run-1", { path: "analysis/demo.ipynb", cell_ids: ["c1"] }, undefined, undefined, {
        cwd: "/workspace",
      });

    expect(result.content[0].text).toContain("Notebook output was not fully persisted");
    expect(result.details.results).toMatchObject([
      {
        cell_id: "c1",
        notebook_output_persisted: false,
        notebook_output_persistence_error: "Notebook changed since it was read",
      },
    ]);
  });

  it("passes cell-level revisions without forcing a whole-notebook reread", async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: string | URL, init: RequestInit = {}) => {
        const url = String(input);
        calls.push({ url, init });
        if (url.includes("/api/notebooks/edit"))
          return new Response(
            JSON.stringify({
              ok: true,
              path: "analysis/demo.ipynb",
              sha256: "b".repeat(64),
              changed_cell_ids: ["c1"],
              stale_cell_ids: ["c1"],
            }),
            { status: 200 },
          );
        throw new Error(`Unexpected URL: ${url}`);
      }),
    );

    const tools = new Map<string, any>();
    registerNotebook({ registerTool: (tool: any) => tools.set(tool.name, tool) });
    const cellRevision = "d".repeat(64);
    const result = await tools.get("notebook_edit").execute(
      "edit-1",
      {
        path: "analysis/demo.ipynb",
        expected_cell_revisions: { c1: cellRevision },
        operations: [{ cell_id: "c1", action: "replace_source", source: "x = 2\n" }],
      },
      undefined,
      undefined,
      { cwd: "/workspace" },
    );

    expect(result.content[0].text).toContain("New revision");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toContain("/api/notebooks/edit");
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({
      expected_cell_revisions: { c1: cellRevision },
      operations: [{ cell_id: "c1", action: "replace_source" }],
    });
  });
});
