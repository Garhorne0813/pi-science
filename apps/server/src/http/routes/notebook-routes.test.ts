import Fastify from "fastify";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { NotebookService } from "../../runtime/notebooks/notebook-service.js";
import { registerNotebookRoutes } from "./notebook-routes.js";

import { ExecutionRepository } from "../../runtime/executions/execution-repository.js";
import { InMemorySqliteStateStore } from "../../storage/sqlite/state-store.js";
import {
  SANDBOX_GRANT_HEADER,
  workerKernelGrant,
} from "../../runtime/sandbox/kernel-authorization.js";

const cleanup: string[] = [];

afterEach(async () => {
  await Promise.all(
    cleanup
      .splice(0)
      .map((path) => rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 })),
  );
});

async function notebookRoutesFixture(cwd: string, secret?: string) {
  const store = new InMemorySqliteStateStore();
  await store.start();
  const executions = new ExecutionRepository(store);
  const app = Fastify();
  app.addHook("onClose", () => store.close());
  registerNotebookRoutes(
    app,
    new NotebookService({ configPath: (name) => join(cwd, ".pi-science", name) }),
    secret,
    executions,
  );
  return { app, executions };
}

describe("notebook document routes", () => {
  it("reads stable ids, edits atomically, and rejects stale revisions", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-science-notebook-routes-"));
    cleanup.push(cwd);
    await mkdir(join(cwd, ".pi-science"));
    const path = "analysis/demo.ipynb";
    await mkdir(join(cwd, "analysis"));
    await writeFile(
      join(cwd, path),
      `${JSON.stringify(
        {
          metadata: { kernelspec: { language: "python" } },
          cells: [
            {
              cell_type: "code",
              source: "value = 1\n",
              execution_count: 1,
              outputs: [{ output_type: "execute_result", data: { "text/plain": ["1"] } }],
            },
          ],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );
    await chmod(join(cwd, path), 0o600);

    const { app } = await notebookRoutesFixture(cwd);
    const read = await app.inject({
      method: "GET",
      url: `/api/notebooks/document?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}`,
    });
    expect(read.statusCode).toBe(200);
    const readBody = read.json() as { sha256: string; document: { cells: Array<{ id: string }> } };
    const cellId = readBody.document.cells[0]!.id;

    const edited = await app.inject({
      method: "POST",
      url: `/api/notebooks/edit?cwd=${encodeURIComponent(cwd)}`,
      payload: {
        path,
        expected_sha256: readBody.sha256,
        operations: [{ cell_id: cellId, action: "replace_source", source: "value = 2\n" }],
      },
    });
    expect(edited.statusCode).toBe(200);
    const editedBody = edited.json() as { sha256: string };
    expect(editedBody).toMatchObject({
      ok: true,
      changed_cell_ids: [cellId],
      stale_cell_ids: [cellId],
    });
    const stored = JSON.parse(await readFile(join(cwd, path), "utf8")) as {
      cells: Array<{
        id: string;
        source: string;
        execution_count: number | null;
        outputs: unknown[];
      }>;
    };
    expect(stored.cells[0]).toMatchObject({
      id: cellId,
      source: "value = 2\n",
      execution_count: null,
      outputs: [],
    });
    if (process.platform !== "win32") {
      expect((await stat(join(cwd, path))).mode & 0o7777).toBe(0o600);
    }

    const output = await app.inject({
      method: "POST",
      url: `/api/notebooks/output?cwd=${encodeURIComponent(cwd)}`,
      payload: {
        path,
        expected_sha256: editedBody.sha256,
        cell_id: cellId,
        execution_count: 2,
        execution_id: "exec-notebook-cell",
        outputs: [
          { output_type: "stream", name: "stdout", text: "value\n" },
          { output_type: "execute_result", execution_count: 2, data: { "text/plain": "2" } },
          { output_type: "display_data", data: { "image/png": "x".repeat(20_000) } },
          { output_type: "error", ename: "ExampleError", evalue: "ignored preview" },
        ],
      },
    });
    expect(output.statusCode).toBe(200);
    expect(output.json()).toMatchObject({
      ok: true,
      cell_id: cellId,
      execution_count: 2,
      output_count: 4,
    });
    const afterOutput = JSON.parse(await readFile(join(cwd, path), "utf8")) as {
      cells: Array<{
        execution_count: number | null;
        outputs: Array<{
          output_type?: string;
          name?: string;
          text?: string;
          data?: Record<string, string>;
        }>;
      }>;
    };
    expect(afterOutput.cells[0]).toMatchObject({
      execution_count: 2,
      outputs: expect.arrayContaining([{ output_type: "stream", name: "stdout", text: "value\n" }]),
    });
    expect(
      afterOutput.cells[0]!.outputs.find((item) => item.output_type === "display_data")?.data?.[
        "image/png"
      ],
    ).toHaveLength(20_000);
    if (process.platform !== "win32") {
      expect((await stat(join(cwd, path))).mode & 0o7777).toBe(0o600);
    }
    const provenance = (await readFile(join(cwd, ".pi-science", "provenance.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(provenance.at(-1)).toMatchObject({
      tool: "notebook_run",
      executionId: "exec-notebook-cell",
    });

    const conflict = await app.inject({
      method: "POST",
      url: `/api/notebooks/edit?cwd=${encodeURIComponent(cwd)}`,
      payload: {
        path,
        expected_sha256: readBody.sha256,
        operations: [{ cell_id: cellId, action: "replace_source", source: "value = 3\n" }],
      },
    });
    expect(conflict.statusCode).toBe(409);
    await app.close();
  });

  it.each(["edit", "output"])(
    "records a signed Notebook %s as a writer after the cell has settled",
    async (route) => {
      const tmp = await mkdtemp(join(tmpdir(), "notebook-mutation-"));
      cleanup.push(tmp);
      const cwd = await realpath(tmp);
      await mkdir(join(cwd, ".pi-science"));
      const path = "demo.ipynb";
      await writeFile(
        join(cwd, path),
        JSON.stringify({
          cells: [
            { id: "cell", cell_type: "code", source: "1", execution_count: null, outputs: [] },
          ],
        }),
      );
      const secret = "notebook-test-secret";
      const { app, executions } = await notebookRoutesFixture(cwd, secret);
      try {
        const kernel = await executions.start(cwd, {
          kind: "kernel_cell",
          surface: "python",
          producer: "node-kernel-gateway",
          created_at: "2026-01-01T00:00:00.000Z",
          correlation: { operation_id: "notebook-turn" },
        });
        await executions.finish(cwd, kernel.execution_id, {
          producer: kernel.producer,
          status: "succeeded",
          ended_at: "2026-01-01T00:00:01.000Z",
        });
        const baseline = new Date().toISOString();
        expect(await executions.hasOverlappingFileExecution(cwd, "foreground", baseline)).toBe(
          false,
        );
        const query = `?cwd=${encodeURIComponent(cwd)}`;
        const read = await app.inject({
          method: "GET",
          url: `/api/notebooks/document${query}&path=${path}`,
        });
        const grant = await workerKernelGrant({ cwd, sessionId: "agent" }, "notebook-turn", secret);
        const written = await app.inject({
          method: "POST",
          url: `/api/notebooks/${route}${query}`,
          headers: { [SANDBOX_GRANT_HEADER]: grant },
          payload: {
            path,
            expected_sha256: read.json().sha256,
            ...(route === "edit"
              ? { operations: [{ cell_id: "cell", action: "replace_source", source: "2" }] }
              : {
                  cell_id: "cell",
                  execution_count: 1,
                  execution_id: kernel.execution_id,
                  outputs: [],
                }),
          },
        });
        expect(written.statusCode, written.body).toBe(200);
        expect(
          await executions.hasOverlappingFileExecution(
            cwd,
            "foreground",
            baseline,
            "different-turn",
          ),
        ).toBe(true);
        expect(
          await executions.hasOverlappingFileExecution(
            cwd,
            "foreground",
            baseline,
            "notebook-turn",
          ),
        ).toBe(false);
      } finally {
        await app.close();
      }
    },
  );

  it("allows cell-scoped edits when an unrelated cell changed, but rejects a stale targeted cell", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-science-notebook-cell-revisions-"));
    cleanup.push(cwd);
    await mkdir(join(cwd, ".pi-science"));
    const path = "analysis/collaborative.ipynb";
    await mkdir(join(cwd, "analysis"));
    await writeFile(
      join(cwd, path),
      `${JSON.stringify(
        {
          metadata: { kernelspec: { language: "python" } },
          cells: [
            {
              id: "cell-a",
              cell_type: "code",
              source: "a = 1\n",
              execution_count: null,
              outputs: [],
            },
            {
              id: "cell-b",
              cell_type: "code",
              source: "b = 1\n",
              execution_count: null,
              outputs: [],
            },
          ],
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    const { app } = await notebookRoutesFixture(cwd);
    const initial = await app.inject({
      method: "GET",
      url: `/api/notebooks/document?cwd=${encodeURIComponent(cwd)}&path=${encodeURIComponent(path)}`,
    });
    expect(initial.statusCode).toBe(200);
    const initialBody = initial.json() as {
      document: { cells: Array<{ id: string; cell_revision: string }> };
    };
    const cellARevision = initialBody.document.cells.find(
      (cell) => cell.id === "cell-a",
    )?.cell_revision;
    expect(cellARevision).toMatch(/^[0-9a-f]{64}$/);

    const changedExternally = JSON.parse(await readFile(join(cwd, path), "utf8")) as {
      cells: Array<{ id: string; source: string }>;
    };
    changedExternally.cells[1]!.source = "b = 2\n";
    await writeFile(join(cwd, path), `${JSON.stringify(changedExternally, null, 2)}\n`, "utf8");

    const unrelatedEdit = await app.inject({
      method: "POST",
      url: `/api/notebooks/edit?cwd=${encodeURIComponent(cwd)}`,
      payload: {
        path,
        expected_cell_revisions: { "cell-a": cellARevision },
        operations: [{ cell_id: "cell-a", action: "replace_source", source: "a = 2\n" }],
      },
    });
    expect(unrelatedEdit.statusCode).toBe(200);
    const storedAfterUnrelatedEdit = JSON.parse(await readFile(join(cwd, path), "utf8")) as {
      cells: Array<{ id: string; source: string }>;
    };
    expect(storedAfterUnrelatedEdit.cells).toEqual([
      expect.objectContaining({ id: "cell-a", source: "a = 2\n" }),
      expect.objectContaining({ id: "cell-b", source: "b = 2\n" }),
    ]);

    const staleEdit = await app.inject({
      method: "POST",
      url: `/api/notebooks/edit?cwd=${encodeURIComponent(cwd)}`,
      payload: {
        path,
        expected_cell_revisions: { "cell-a": cellARevision },
        operations: [{ cell_id: "cell-a", action: "replace_source", source: "a = 3\n" }],
      },
    });
    expect(staleEdit.statusCode).toBe(409);
    expect(staleEdit.json()).toMatchObject({
      error: "One or more notebook cells changed since they were read",
      expected_cell_revisions: { "cell-a": cellARevision },
      actual_cell_revisions: { "cell-a": expect.stringMatching(/^[0-9a-f]{64}$/) },
    });
    await app.close();
  });
});
