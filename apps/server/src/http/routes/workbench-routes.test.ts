import { AgentSessionRegistry } from "../../runtime/agent/agent-session-registry.js";
import { signWorkbench } from "../../runtime/agent/workbench-grant.js";
import { expect, it, vi } from "vitest";
import fastify from "fastify";
import { createHash, randomUUID } from "node:crypto";
import { mkdtemp, writeFile, rm, mkdir, truncate, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import { WorkspaceRepository } from "../../storage/sqlite/repositories/workspace-repository.js";
import { isSnapshotReadableText } from "@pi-science/contracts/viewers";
import { registerWorkbenchRoutes } from "./workbench-routes.js";
import { WorkbenchService } from "../../workbench/workbench-service.js";

it("classifies all supported scientific text formats for Agent snapshot reads", () => {
  const readable = `
    a3m afa aln clustal clw sto stockholm msa mol mol2 sdf smi smiles
    cif mcif mmcif pdb pqr xyz cube csv tsv bed bedgraph bdg gff gff3 gtf
    vcf qcode anom phase fa faa fasta fna json txt
  `
    .trim()
    .split(/\s+/);
  const binary = `
    stl obj ply gltf glb fits fit fts dos doscar eigenval
  `
    .trim()
    .split(/\s+/);
  for (const extension of readable) {
    expect(isSnapshotReadableText("input." + extension), extension).toBe(true);
  }
  for (const extension of binary) {
    expect(isSnapshotReadableText("input." + extension), extension).toBe(false);
  }
  expect(isSnapshotReadableText("INPUT.STOCKHOLM")).toBe(true);
});

it("pins project bytes across restart, serializes retries and guards revisions and ranges", async () => {
  const dir = await mkdtemp(join(tmpdir(), "workbench-"));
  const cwd = join(dir, "project");
  const db = new SqliteStateStore({ path: join(dir, "test.sqlite") });
  const app = fastify();
  try {
    await mkdir(join(cwd, ".pi-science"), { recursive: true });
    await db.start();
    const publish = vi.fn(async () => {});
    const registry = new AgentSessionRegistry();
    const service = new WorkbenchService(db, new WorkspaceRepository(db), registry, { publish });
    registerWorkbenchRoutes(app, service, "test");
    const path = "demo.a3m";
    await writeFile(join(cwd, path), "abcdefgh");
    const panelId = randomUUID();
    const digest = (value: string) => createHash("sha256").update(value).digest("hex");
    const payload = {
      observed: { [panelId]: { source: digest("abcdefgh") } },
      id: randomUUID(),
      request_id: randomUUID(),
      expected_revision: 0,
      spec: {
        title: "Test",
        template: "auto",
        panels: [{ id: panelId, source: { path }, viewerId: "science.msa", settingsVersion: 1 }],
      },
    };
    const base = "/api/workbenches";
    const query = "?cwd=" + encodeURIComponent(cwd);
    await registry.register(cwd, "root", "test");
    await registry.register(cwd, "child", "test", { parentSessionId: "root", purpose: "subagent" });
    const agent = (body: object, sessionId = "root", scope = "workspace") =>
      app.inject({
        method: "POST",
        url: base + "/agent",
        payload: body,
        headers: {
          "x-workbench-grant": signWorkbench(
            "test",
            {
              cwd,
              sessionId,
              scope: scope as "workspace",
              delegated: false,
              expires: Date.now() + 10000,
            },
            body,
          ),
        },
      });
    const create = {
      name: "workbench_create",
      input: { request_id: randomUUID(), title: "Agent", panels: [{ files: [{ path }] }] },
    };
    expect((await agent(create, "child")).statusCode).toBe(403);
    expect((await agent(create, "root", "confined")).statusCode).toBe(403);
    expect((await agent(create, "root", "candidate")).statusCode).toBe(403);
    expect((await agent(create)).statusCode).toBe(200);
    expect((await agent(create)).statusCode).toBe(200);
    expect(publish).toHaveBeenCalledTimes(1);
    const patch = {
      name: "workbench_patch",
      input: {
        workbench_id: create.input.request_id,
        request_id: randomUUID(),
        expected_revision: 1,
        operations: [{ op: "rename", value: "Renamed" }],
      },
    };
    expect((await agent(patch)).json().revision).toBe(2);
    expect(
      (
        await agent({ name: "workbench_get", input: { workbench_id: create.input.request_id } })
      ).json().spec.title,
    ).toBe("Renamed");
    await writeFile(join(cwd, "model.pdb"), "structure");
    await writeFile(join(cwd, "map.mrc"), "density");
    const pairId = randomUUID();
    const pair = {
      name: "workbench_create",
      input: {
        request_id: pairId,
        title: "Density",
        panels: [{ files: [{ path: "model.pdb" }, { path: "map.mrc", role: "density" }] }],
      },
    };
    expect((await agent(pair)).statusCode).toBe(200);
    const paired = (await app.inject(base + "/" + pairId + query)).json().spec.panels[0];
    expect(paired.source.binding).toBe("snapshot");
    expect(paired.density.binding).toBe("snapshot");
    await writeFile(join(cwd, "map.mrc"), "new density");
    expect(
      (
        await app.inject(
          base + "/" + pairId + "/content/" + paired.density.sha256 + query + "&path=map.mrc",
        )
      ).body,
    ).toBe("density");
    const save = (body: object) => app.inject({ method: "POST", url: base + query, payload: body });
    const csv = "pos,label\n1,example\n";
    await writeFile(join(cwd, "scores.csv"), csv);
    const tableId = randomUUID();
    const tableSave = (tableSha256?: string) =>
      save({
        ...payload,
        id: tableId,
        request_id: randomUUID(),
        observed: { [panelId]: { source: digest(csv) } },
        spec: {
          ...payload.spec,
          panels: [
            {
              ...payload.spec.panels[0],
              source: { path: "scores.csv" },
              viewerId: "science.table",
              column: "pos",
              anchorSha256: digest("reference"),
              tableSha256,
            },
          ],
        },
      });
    expect((await tableSave()).statusCode).toBe(409);
    expect((await tableSave(digest("old file"))).statusCode).toBe(409);
    expect((await tableSave(digest(csv))).statusCode).toBe(200);
    expect((await app.inject(base + "/" + tableId + query)).json().spec.panels[0].tableSha256).toBe(
      digest(csv),
    );
    await writeFile(join(cwd, "map.json"), "new mapping");
    for (const role of ["mapping", "density"]) {
      const result = await save({
        ...payload,
        observed: { [panelId]: { source: digest("structure"), [role]: digest("old") } },
        spec: {
          ...payload.spec,
          panels: [
            {
              ...payload.spec.panels[0],
              source: { path: "model.pdb" },
              viewerId: "science.molecule",
              [role]: { path: role === "mapping" ? "map.json" : "map.mrc" },
            },
          ],
        },
      });
      expect(result.statusCode).toBe(409);
      expect(result.json().error).toBe("input_changed");
    }
    const invalidMapping = await save({
      ...payload,
      id: randomUUID(),
      request_id: randomUUID(),
      observed: { [panelId]: { source: digest("structure"), mapping: digest("new mapping") } },
      spec: {
        ...payload.spec,
        panels: [
          {
            ...payload.spec.panels[0],
            source: { path: "model.pdb" },
            viewerId: "science.molecule",
            mapping: { path: "map.json" },
          },
        ],
      },
    });
    expect(invalidMapping.statusCode).toBe(422);
    const pending = await save({ ...payload, observed: {} });
    expect(pending.statusCode).toBe(422);
    expect(pending.json()).toEqual({ error: "input_pending", path });
    await writeFile(join(cwd, path), "overwritten");
    const mismatch = await save(payload);
    expect(mismatch.statusCode).toBe(409);
    expect(mismatch.json().error).toBe("input_changed");
    await writeFile(join(cwd, path), "abcdefgh");
    const [a, b] = await Promise.all([save(payload), save(payload)]);
    expect(a.statusCode, a.body).toBe(200);
    expect(a.json()).toEqual(b.json());
    expect(a.json()).toMatchObject({
      id: payload.id,
      revision: 1,
      spec: { panels: [{ source: { sha256: digest("abcdefgh"), binding: "snapshot" } }] },
    });
    const snapshot = {
      name: "workbench_read_snapshot",
      input: {
        workbench_id: payload.id,
        revision: 1,
        path,
        sha256: digest("abcdefgh"),
      },
    };
    expect((await agent(snapshot)).json()).toMatchObject({ text: "abcdefgh", next_offset: null });
    expect(
      (await agent({ ...snapshot, input: { ...snapshot.input, revision: 2 } })).statusCode,
    ).toBe(404);
    expect((await agent(snapshot, "child")).statusCode).toBe(403);
    expect((await save({ ...payload, request_id: randomUUID() })).statusCode).toBe(409);
    expect((await save({ ...payload, expected_revision: 1 })).statusCode).toBe(409);
    await writeFile(join(cwd, path), "changed");
    await db.close();
    await db.start();
    const url = base + "/" + payload.id;
    const saved = (await app.inject(url + query)).json();
    const hash = saved.spec.panels[0].source.sha256;
    const content = url + "/content/" + hash + query + "&path=";
    expect((await app.inject(content + "other")).statusCode).toBe(404);
    const range = (range: string) => app.inject({ url: content + path, headers: { range } });
    const part = await range("bytes=1-3");
    expect(part.statusCode).toBe(206);
    expect(part.headers["content-range"]).toBe("bytes 1-3/8");
    expect(part.body).toBe("bcd");
    expect((await range("bytes=-2")).body).toBe("gh");
    expect((await range("bytes=8-")).statusCode).toBe(416);
    expect((await app.inject(content + path)).body).toBe("abcdefgh");
    const source = payload.spec.panels[0]!.source;
    source.path = "../bad.a3m";
    const update = () => save({ ...payload, request_id: randomUUID(), expected_revision: 1 });
    expect((await update()).statusCode).toBe(400);
    if (process.platform !== "win32") {
      source.path = "link.a3m";
      await symlink(path, join(cwd, source.path));
      expect((await update()).statusCode).toBe(422);
    }
    source.path = path;
    await truncate(join(cwd, path), 150 * 1024 * 1024);
    const oversized = await save({
      ...payload,
      observed: {},
      request_id: randomUUID(),
      expected_revision: 1,
    });
    expect(oversized.statusCode).toBe(422);
    expect(oversized.json()).toEqual({ error: "input_too_large", path });
    await truncate(join(cwd, path), 200 * 1024 * 1024 + 1);
    expect((await update()).statusCode).toBe(409);
    payload.observed = {};
    const results = await Promise.all([update(), update()]);
    expect(results.map((r) => r.statusCode).sort()).toEqual([200, 409]);
    expect((await app.inject(url + query)).json().spec.panels[0].source.binding).toBe(
      "live-unpinned",
    );
    await rm(join(cwd, path));
    expect((await app.inject(content + path)).statusCode).toBe(404);
    expect((await app.inject(content + path + "&revision=1")).body).toBe("abcdefgh");
    expect((await app.inject(content + path + "&revision=2")).statusCode).toBe(404);
    expect((await app.inject(content + "other&revision=1")).statusCode).toBe(404);
    const copy = {
      ...payload,
      id: randomUUID(),
      request_id: randomUUID(),
      copyFrom: { id: payload.id, revision: 1 },
      spec: saved.spec,
    };
    expect((await save(copy)).statusCode).toBe(200);
    expect(
      (await app.inject(base + "/" + copy.id + "/content/" + hash + query + "&path=" + path)).body,
    ).toBe("abcdefgh");
    expect(
      (
        await save({
          ...copy,
          id: randomUUID(),
          request_id: randomUUID(),
          copyFrom: { id: pairId, revision: 1 },
        })
      ).statusCode,
    ).toBe(422);
    expect(
      (await app.inject({ method: "DELETE", url: url + query + "&revision=2" })).statusCode,
    ).toBe(204);
    expect((await app.inject(content + path + "&revision=1")).statusCode).toBe(404);
  } finally {
    await app.close();
    await db.close();
    await rm(dir, { recursive: true, force: true });
  }
});
