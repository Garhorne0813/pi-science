import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import { verifyWorkbench } from "../../runtime/agent/workbench-grant.js";
import { AgentSessionRegistry } from "../../runtime/agent/agent-session-registry.js";
import type { ConversationEventHub } from "../../runtime/events/conversation-event-hub.js";
import { viewers, inputKind, inputLimitMiB, type ScienceKind } from "@pi-science/contracts/viewers";
import { command, compileWorkbench } from "./workbench-compiler.js";
import type { FastifyReply, FastifyInstance } from "fastify";
import {
  residueMapSchema,
  saveSchema,
  workbenchSchema,
  type Panel,
} from "@pi-science/contracts/workbench";
import type { SqliteStateStore } from "../../storage/sqlite/state-store.js";
import type { WorkspaceRepository } from "../../storage/sqlite/repositories/workspace-repository.js";
import {
  persistArtifactFile,
  resolveArtifactContent,
  resolveSnapshot,
  sha256File,
} from "../../runtime/artifacts/artifact-content-store.js";
import { resolveSurfaceableApiFile } from "../../runtime/workspace/workspace-files.js";
import { requireQueryWorkspace } from "../workspace-context.js";
import { serveBytes } from "./byte-range.js";

type Row = { id: string; revision: number; spec_json: string };
function decode(row: Row) {
  const spec = workbenchSchema.parse(JSON.parse(row.spec_json));
  // Older boards did not record which table bytes the user confirmed.
  for (const panel of spec.panels) if (!panel.tableSha256) delete panel.anchorSha256;
  return {
    id: row.id,
    revision: row.revision,
    spec,
  };
}
function sources(row: Row) {
  return decode(row).spec.panels.flatMap((p) => [
    p.source,
    ...(p.mapping ? [p.mapping] : []),
    ...(p.density ? [p.density] : []),
  ]);
}
class InputTooLarge extends Error {}
class InputPending extends Error {}
class InputChanged extends Error {}
type SaveOptions = Pick<ReturnType<typeof saveSchema.parse>, "observed" | "copyFrom">;
async function pin(
  cwd: string,
  source: Panel["source"],
  authorized: Panel["source"][],
  expected?: string,
  kind?: keyof typeof inputLimitMiB,
): Promise<void> {
  if (source.binding === "snapshot") {
    const member = authorized.find(
      (s) => s.binding === "snapshot" && s.path === source.path && s.sha256 === source.sha256,
    );
    if (!member) throw new Error("Unknown snapshot");
    const snapshot = await resolveSnapshot(cwd, member.path, member.sha256!);
    await snapshot.handle.close();
    return;
  }
  if (source.binding === "artifact") {
    const resolved = await resolveArtifactContent(cwd, source.path, source.sha256!);
    await resolved.handle.close();
    return;
  }
  const file = await resolveSurfaceableApiFile(cwd, source.path);
  const info = await stat(file);
  if (!info.isFile()) throw new Error("Invalid input");
  if (info.size > 200 * 1024 * 1024) {
    if (expected) throw new InputChanged();
    source.binding = "live-unpinned";
    return;
  }
  if (kind && !expected) {
    if (info.size > inputLimitMiB[kind] * 1024 * 1024) throw new InputTooLarge(source.path);
    throw new InputPending(source.path);
  }
  source.sha256 = await sha256File(file);
  if (kind && expected !== source.sha256) throw new InputChanged();
  await persistArtifactFile(cwd, file, source.sha256);
  source.binding = "snapshot";
}

export function registerWorkbenchRoutes(
  app: FastifyInstance,
  db: SqliteStateStore,
  workspaces: WorkspaceRepository,
  agent?: { secret?: string; events: Pick<ConversationEventHub, "publish"> },
) {
  const base = "/api/workbenches";
  async function project(query: unknown) {
    const cwd = await requireQueryWorkspace(query);
    const location =
      (await workspaces.getByPath(cwd)) ??
      (await workspaces.rememberWorkspace(cwd, { touch: false }));
    return { cwd, projectId: location.project_id };
  }
  const get = (projectId: string, id: string) =>
    db.get<Row>("SELECT * FROM scientific_workbenches WHERE project_id=? AND id=?", [
      projectId,
      id,
    ]);
  const list = (projectId: string) =>
    db.all(
      "SELECT id,revision,json_extract(spec_json,'$.title') AS title FROM scientific_workbenches WHERE project_id=? ORDER BY updated_at DESC",
      [projectId],
    );
  app.get(base, async (request) => {
    const { projectId } = await project(request.query);
    return list(projectId);
  });
  app.get<{ Params: { id: string } }>(base + "/:id", async (request, reply) => {
    const { projectId } = await project(request.query);
    const row = await get(projectId, request.params.id);
    return row ? decode(row) : reply.code(404).send();
  });
  app.get<{
    Params: { id: string; hash: string };
    Querystring: { path: string; revision?: string };
  }>(base + "/:id/content/:hash", async (request, reply) => {
    const { cwd, projectId } = await project(request.query);
    const { path, revision } = request.query;
    if (
      typeof path !== "string" ||
      (revision !== undefined &&
        (!/^[1-9]\d*$/.test(revision) || !Number.isSafeInteger(Number(revision))))
    )
      return reply.code(400).send();
    const source = await db.get<{ path: string; sha256: string }>(
      "SELECT i.path,i.sha256 FROM workbench_snapshot_inputs i JOIN scientific_workbenches b ON b.project_id=i.project_id AND b.id=i.board_id WHERE i.project_id=? AND i.board_id=? AND i.revision=COALESCE(?,b.revision) AND i.path=? AND i.sha256=?",
      [
        projectId,
        request.params.id,
        revision === undefined ? null : Number(revision),
        path,
        request.params.hash,
      ],
    );
    if (!source) return reply.code(404).send();
    const file = await resolveSnapshot(cwd, source.path, source.sha256);
    return serveBytes(file.handle, reply, "application/octet-stream", request.params.hash);
  });
  app.delete<{ Params: { id: string }; Querystring: { revision: string } }>(
    base + "/:id",
    async (request, reply) => {
      const { projectId } = await project(request.query);
      const result = await db.serialized("workbench:" + projectId, () =>
        db.run("DELETE FROM scientific_workbenches WHERE project_id=? AND id=? AND revision=?", [
          projectId,
          request.params.id,
          Number(request.query.revision),
        ]),
      );
      return reply.code(result.changes ? 204 : 409).send();
    },
  );
  app.post(base, async (request, reply) => {
    const parsed = saveSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: "Invalid workbench" });
    const { cwd, projectId } = await project(request.query);
    const { id, request_id, expected_revision, spec } = parsed.data;
    return save(
      reply,
      cwd,
      projectId,
      id,
      request_id,
      expected_revision,
      parsed.data,
      () => spec,
      undefined,
      parsed.data,
    );
  });
  app.post(base + "/agent", async (request, reply) => {
    const grant = verifyWorkbench(
      agent?.secret ?? "",
      request.headers["x-workbench-grant"],
      request.body,
    );
    if (!grant || !agent) return reply.code(403).send();
    const { cwd, projectId } = await project({ cwd: grant.cwd });
    const owner = await new AgentSessionRegistry().get(cwd, grant.sessionId);
    if (owner?.state !== "active" || owner.parentSessionId || owner.purpose !== "conversation")
      return reply.code(403).send();
    const parsed = command.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send();
    const action = parsed.data;
    if (action.name === "workbench_catalog")
      return {
        viewers: Object.entries(viewers).map(([kind, extensions]) => ({
          viewer_id: "science." + kind,
          extensions,
          ...(kind === "msa" ? { explicitExtensions: ["fa", "faa", "fasta", "fna"] } : {}),
        })),
        templates: workbenchSchema.shape.template.options,
      };
    if (action.name === "workbench_list") return list(projectId);
    if (action.name === "workbench_get") {
      const row = await get(projectId, action.input.workbench_id);
      return row ? decode(row) : reply.code(404).send();
    }
    if (action.name === "workbench_read_snapshot") {
      const { workbench_id, revision, path, sha256, offset } = action.input;
      // Only text-based scientific inputs; do not expose binary or unbounded content.
      if (!/\.(pdb|cif|mmcif|a3m|aln|fa|faa|fasta|fna|csv|tsv|json|txt)$/i.test(path))
        return reply.code(422).send({ error: "Snapshot is not a supported text input" });
      const authorized = await db.get<{ path: string }>(
        "SELECT i.path FROM workbench_snapshot_inputs i JOIN scientific_workbenches b ON b.project_id=i.project_id AND b.id=i.board_id WHERE i.project_id=? AND i.board_id=? AND i.revision=? AND i.path=? AND i.sha256=?",
        [projectId, workbench_id, revision, path, sha256],
      );
      if (!authorized)
        return reply.code(404).send({ error: "Snapshot is not authorized for this revision" });
      const file = await resolveSnapshot(cwd, path, sha256);
      try {
        if (offset > file.size) return reply.code(416).send();
        const buffer = Buffer.alloc(Math.min(32_768, file.size - offset));
        const { bytesRead } = await file.handle.read(buffer, 0, buffer.length, offset);
        // Avoid splitting a UTF-8 codepoint at a chunk boundary.
        let end = bytesRead;
        if (offset + end < file.size && end) {
          let start = end - 1;
          while (start > 0 && (buffer[start]! & 0xc0) === 0x80) start--;
          const first = buffer[start]!;
          const width = first < 0x80 ? 1 : first < 0xe0 ? 2 : first < 0xf0 ? 3 : 4;
          if (end - start < width) end = start;
        }
        let text: string;
        try {
          text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
            buffer.subarray(0, end),
          );
        } catch {
          return reply.code(422).send({ error: "Snapshot is not valid UTF-8 text" });
        }
        if (end === 0 && offset < file.size)
          return reply.code(422).send({ error: "Invalid text offset" });
        return {
          path,
          sha256,
          revision,
          offset,
          text,
          next_offset: offset + end < file.size ? offset + end : null,
        };
      } finally {
        await file.handle.close();
      }
    }
    const input = action.input;
    const id = "workbench_id" in input ? input.workbench_id : input.request_id;
    const expected = "expected_revision" in input ? input.expected_revision : 0;
    return save(
      reply,
      cwd,
      projectId,
      id,
      input.request_id,
      expected,
      action,
      (row) => compileWorkbench(input, row ? decode(row) : undefined),
      grant.sessionId,
    );
  });
  function save(
    reply: FastifyReply,
    cwd: string,
    projectId: string,
    id: string,
    request_id: string,
    expected_revision: number,
    intent: unknown,
    compile: (row: Row | null) => unknown,
    sessionId?: string,
    options?: SaveOptions,
  ) {
    const digest = createHash("sha256").update(JSON.stringify(intent)).digest("hex");
    return db.serialized("workbench:" + projectId, async () => {
      const replay = await db.get<{ digest: string; revision: number }>(
        "SELECT digest,revision FROM workbench_requests WHERE project_id=? AND request_id=?",
        [projectId, request_id],
      );
      if (replay) {
        if (replay.digest !== digest) return reply.code(409).send();
        if (!options) return { id, revision: replay.revision };
        const row = await get(projectId, id);
        return row?.revision === replay.revision
          ? decode(row)
          : { id, revision: replay.revision, superseded: true };
      }
      const previous = await get(projectId, id);
      if ((previous?.revision ?? 0) !== expected_revision)
        return reply
          .code(409)
          .send({ error: "revision_conflict", revision: previous?.revision ?? 0 });
      const parsed = workbenchSchema.safeParse(compile(previous));
      if (!parsed.success) return reply.code(400).send();
      const spec = parsed.data;
      const authorized = previous ? sources(previous) : [];
      const copy = options?.copyFrom;
      if (copy) {
        if (previous || expected_revision !== 0 || copy.id === id) return reply.code(400).send();
        const original = await get(projectId, copy.id);
        if (!original || original.revision < copy.revision) return reply.code(403).send();
        const refs = await db.all<{ path: string; sha256: string }>(
          "SELECT path,sha256 FROM workbench_snapshot_inputs WHERE project_id=? AND board_id=? AND revision=?",
          [projectId, copy.id, copy.revision],
        );
        for (const ref of refs) authorized.push({ ...ref, binding: "snapshot" });
      }
      let validating: { panelId: string; path: string } | undefined;
      try {
        for (const p of spec.panels) {
          validating = { panelId: p.id, path: p.source.path };
          const seen = options?.observed[p.id];
          await pin(
            cwd,
            p.source,
            authorized,
            seen?.source,
            options ? inputKind(p.viewerId.slice(8) as ScienceKind) : undefined,
          );
          if (p.anchorSha256 && (!p.tableSha256 || p.tableSha256 !== p.source.sha256))
            throw new InputChanged();
          if (p.density) {
            validating = { panelId: p.id, path: p.density.path };
            await pin(cwd, p.density, authorized, seen?.density, options ? "density" : undefined);
          }
          if (p.mapping) {
            validating = { panelId: p.id, path: p.mapping.path };
            await pin(cwd, p.mapping, authorized, seen?.mapping, options ? "mapping" : undefined);
            if (!p.mapping.sha256) throw new Error("Mapping must be pinned");
            {
              const file =
                p.mapping.binding === "artifact"
                  ? await resolveArtifactContent(cwd, p.mapping.path, p.mapping.sha256)
                  : await resolveSnapshot(cwd, p.mapping.path, p.mapping.sha256);
              try {
                if (file.size > inputLimitMiB.mapping * 1024 * 1024)
                  throw new Error("Mapping exceeds size limit");
                const mapping = residueMapSchema.parse(
                  JSON.parse(await file.handle.readFile("utf8")),
                );
                if (mapping.sourceSha256 !== p.source.sha256) throw new Error("Stale mapping");
              } finally {
                await file.handle.close();
              }
            }
          }
        }
      } catch (error) {
        if (error instanceof InputTooLarge)
          return reply.code(422).send({ error: "input_too_large", path: error.message });
        if (error instanceof InputPending)
          return reply.code(422).send({ error: "input_pending", path: error.message });
        if (error instanceof InputChanged) return reply.code(409).send({ error: "input_changed" });
        return reply.code(422).send({ error: "Unavailable workbench input", ...validating });
      }
      const json = JSON.stringify(spec);
      if (Buffer.byteLength(json) > 262144) return reply.code(413).send();
      const revision = expected_revision + 1;
      // changes() refers to the immediately preceding statement in this single worker transaction.
      const [result] = await db.batch([
        previous
          ? {
              sql: "UPDATE scientific_workbenches SET revision=?,spec_json=?,updated_at=? WHERE project_id=? AND id=? AND revision=?",
              params: [revision, json, Date.now(), projectId, id, expected_revision],
            }
          : {
              sql: "INSERT INTO scientific_workbenches VALUES(?,?,?,?,?) ON CONFLICT DO NOTHING",
              params: [projectId, id, revision, json, Date.now()],
            },
        {
          sql: "INSERT INTO workbench_requests SELECT ?,?,?,? WHERE changes()=1",
          params: [projectId, request_id, digest, revision],
        },
        ...spec.panels.flatMap((p) =>
          [p.source, p.density, p.mapping].flatMap((s) =>
            s?.binding === "snapshot"
              ? [
                  {
                    sql: "INSERT OR IGNORE INTO workbench_snapshot_inputs SELECT ?,?,?,?,? WHERE EXISTS (SELECT 1 FROM workbench_requests WHERE project_id=? AND request_id=? AND digest=?)",
                    params: [
                      projectId,
                      id,
                      revision,
                      s.path,
                      s.sha256!,
                      projectId,
                      request_id,
                      digest,
                    ],
                  },
                ]
              : [],
          ),
        ),
      ]);
      if (!result?.changes) return reply.code(409).send();
      if (sessionId && agent)
        await agent.events.publish(cwd, sessionId, {
          type: "workbench.synced",
          sessionId,
          workbenchId: id,
          revision,
          actor: "agent",
        });
      return options ? { id, revision, spec } : { id, revision };
    });
  }
}
