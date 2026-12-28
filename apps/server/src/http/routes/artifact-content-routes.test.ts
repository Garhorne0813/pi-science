import Fastify from "fastify";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { createHash } from "node:crypto";
import { publishExecutionOutput } from "../../runtime/artifacts/workspace-artifact-publisher.js";
import { workspaceFile } from "../../storage/persistence.js";
import { registerArtifactRoutes } from "./artifact-routes.js";

const apps: Array<{ close(): Promise<unknown> }> = [];
const workspaces: string[] = [];

afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
  await Promise.all(workspaces.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

describe("immutable artifact content", () => {
  it("materializes a historical manifest once and serves the same bytes after the source changes", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-science-artifact-content-"));
    workspaces.push(cwd);
    const root = join(cwd, ".pi-science");
    await mkdir(root);
    const path = "historical.txt";
    const digest = createHash("sha256").update("original").digest("hex");
    await writeFile(join(cwd, path), "original");
    await writeFile(join(root, "artifacts.jsonl"), JSON.stringify({ path, sha256: digest }) + "\n");
    const app = Fastify({ logger: false });
    registerArtifactRoutes(app);
    apps.push(app);

    const url = `/api/artifacts/content/${digest}?cwd=${encodeURIComponent(cwd)}&path=${path}`;
    const initial = await app.inject(url);
    expect(initial.statusCode).toBe(200);
    expect(initial.json().data).toBe("original");
    expect(await readFile(join(root, "artifact-content", digest), "utf8")).toBe("original");
    await writeFile(join(cwd, path), "changed");
    expect((await app.inject(url)).json().data).toBe("original");
  });

  it("serves the published bytes for an older SHA after the workspace path advances", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-science-artifact-content-"));
    workspaces.push(cwd);
    await mkdir(join(cwd, ".pi-science"), { recursive: true });
    await writeFile(join(cwd, "result.txt"), "version-one", "utf8");

    const app = Fastify({ logger: false });
    registerArtifactRoutes(app);
    apps.push(app);

    const first = await app.inject({
      method: "POST",
      url: `/api/artifacts/publish?cwd=${encodeURIComponent(cwd)}`,
      payload: { path: "result.txt", tool: "test" },
    });
    expect(first.statusCode).toBe(200);
    const firstArtifact = first.json() as { sha256: string; version: number };
    expect(firstArtifact.version).toBe(1);

    await writeFile(join(cwd, "result.txt"), "version-two", "utf8");
    const second = await app.inject({
      method: "POST",
      url: `/api/artifacts/publish?cwd=${encodeURIComponent(cwd)}`,
      payload: { path: "result.txt", tool: "test" },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json()).toMatchObject({ version: 2 });

    const oldRead = await app.inject({
      method: "GET",
      url: `/api/artifacts/content/${firstArtifact.sha256}?cwd=${encodeURIComponent(cwd)}&path=result.txt&maxBytes=8192`,
    });
    expect(oldRead.statusCode).toBe(200);
    expect(oldRead.json()).toMatchObject({
      path: "result.txt",
      data: "version-one",
      encoding: "utf8",
    });

    const oldServe = await app.inject({
      method: "GET",
      url: `/api/artifacts/content/${firstArtifact.sha256}/serve?cwd=${encodeURIComponent(cwd)}&path=result.txt`,
    });
    expect(oldServe.statusCode).toBe(200);
    expect(oldServe.body).toBe("version-one");
    await writeFile(
      join(cwd, ".pi-science", "artifact-content", firstArtifact.sha256),
      "version-bad",
    );
    const tampered = await app.inject({
      method: "GET",
      headers: { range: "bytes=0-2" },
      url: `/api/artifacts/content/${firstArtifact.sha256}/serve?cwd=${encodeURIComponent(cwd)}&path=result.txt`,
    });
    expect(tampered.statusCode).toBeGreaterThanOrEqual(400);
  });

  it("verifies an execution output from its immutable bytes even if a live file has the same path", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-science-artifact-verify-"));
    workspaces.push(cwd);
    await mkdir(join(cwd, ".pi-science"), { recursive: true });
    const executionId = "exec_0123456789abcdef01234567";
    const content = "measurement,42";
    const artifact = await publishExecutionOutput(cwd, "result.csv", content, {
      executionId,
      tool: "bash",
      source: "command_output",
    });
    const sha256 = createHash("sha256").update(content).digest("hex");
    const app = Fastify({ logger: false });
    registerArtifactRoutes(app);
    apps.push(app);
    const verify = () =>
      app.inject({
        method: "POST",
        url: `/api/artifacts/verify?cwd=${encodeURIComponent(cwd)}`,
        payload: { artifact_id: artifact.artifact_id, version: artifact.version },
      });

    const valid = await verify();
    expect(valid.statusCode).toBe(200);
    expect(valid.json()).toMatchObject({
      verification: { status: "passed", checks: { sha256, expected: sha256 } },
    });

    const label = join(cwd, "execution-outputs", executionId);
    await mkdir(label, { recursive: true });
    await writeFile(join(label, "result.csv"), content);
    await writeFile(workspaceFile(cwd, `artifact-content/${sha256}`), "measurement,43");
    const invalid = await verify();
    expect(invalid.statusCode).toBe(200);
    expect(invalid.json()).toMatchObject({
      verification: {
        status: "failed",
        checks: { expected: sha256, error: expect.stringContaining("hash mismatch") },
      },
    });

    await rm(workspaceFile(cwd, `artifact-content/${sha256}`));
    expect((await verify()).json()).toMatchObject({
      verification: { status: "failed", checks: { expected: sha256 } },
    });
  });

  it("rejects request-controlled hashes and paths before filesystem access", async () => {
    const cwd = await mkdtemp(join(tmpdir(), "pi-science-artifact-content-"));
    workspaces.push(cwd);
    await mkdir(join(cwd, ".pi-science"), { recursive: true });
    await writeFile(join(cwd, "result.txt"), "published", "utf8");

    const app = Fastify({ logger: false });
    registerArtifactRoutes(app);
    apps.push(app);

    const published = await app.inject({
      method: "POST",
      url: `/api/artifacts/publish?cwd=${encodeURIComponent(cwd)}`,
      payload: { path: "result.txt", tool: "test" },
    });
    const { sha256 } = published.json() as { sha256: string };

    const invalidHash = await app.inject({
      method: "GET",
      url: `/api/artifacts/content/not-a-sha?cwd=${encodeURIComponent(cwd)}&path=result.txt`,
    });
    expect(invalidHash.statusCode).toBe(404);
    expect(invalidHash.json()).toMatchObject({ error: "Invalid artifact SHA-256" });

    await rm(join(cwd, ".pi-science", "artifact-content", sha256));
    await writeFile(join(cwd, "result.txt"), "changed");
    const missingSnapshot = await app.inject({
      method: "GET",
      url: `/api/artifacts/content/${sha256}?cwd=${encodeURIComponent(cwd)}&path=result.txt`,
    });
    expect(missingSnapshot.statusCode).toBe(404);

    const traversal = await app.inject({
      method: "GET",
      url: `/api/artifacts/content/${sha256}?cwd=${encodeURIComponent(cwd)}&path=..%2Fresult.txt`,
    });
    expect(traversal.statusCode).toBe(404);
    expect(traversal.json()).toMatchObject({
      error: "Artifact path is not available for automatic preview",
    });
  });
});
