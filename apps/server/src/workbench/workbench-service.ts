import { createHash } from "node:crypto";
import { stat } from "node:fs/promises";
import type { AgentSessionRegistry } from "../runtime/agent/agent-session-registry.js";
import type { ConversationEventHub } from "../runtime/events/conversation-event-hub.js";
import {
  viewers,
  inputKind,
  inputLimitMiB,
  isSnapshotReadableText,
  type ScienceKind,
} from "@pi-science/contracts/viewers";
import { command, compileWorkbench } from "./workbench-compiler.js";
import {
  residueMapSchema,
  saveSchema,
  workbenchSchema,
  type Panel,
} from "@pi-science/contracts/workbench";
import type { SqliteStateStore } from "../storage/sqlite/state-store.js";
import type { WorkspaceRepository } from "../storage/sqlite/repositories/workspace-repository.js";
import {
  persistArtifactFile,
  resolveArtifactContent,
  resolveSnapshot,
  sha256File,
} from "../runtime/artifacts/artifact-content-store.js";
import { resolveSurfaceableApiFile } from "../runtime/workspace/workspace-files.js";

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
    const snapshot = await resolveSnapshot(cwd, { path: member.path, sha256: member.sha256! });
    await snapshot.handle.close();
    return;
  }
  if (source.binding === "artifact") {
    const resolved = await resolveArtifactContent(cwd, {
      path: source.path,
      sha256: source.sha256!,
    });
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

export class WorkbenchError extends Error {
  constructor(
    readonly code:
      | "conflict"
      | "revision_conflict"
      | "range"
      | "snapshot_text"
      | "snapshot_unauthorized"
      | "invalid"
      | "forbidden"
      | "not_found"
      | "too_large"
      | "input_too_large"
      | "input_pending"
      | "input_changed"
      | "input_unavailable",
    readonly path?: string,
    readonly details?: { panelId?: string; path?: string; revision?: number },
    message: string = code,
  ) {
    super(message);
  }
}

interface Project {
  cwd: string;
  projectId: string;
}

export class WorkbenchService {
  constructor(
    private readonly db: SqliteStateStore,
    private readonly workspaces: WorkspaceRepository,
    private readonly sessions: Pick<AgentSessionRegistry, "get">,
    private readonly events?: Pick<ConversationEventHub, "publish">,
  ) {}

  async project(cwd: string): Promise<Project> {
    const location =
      (await this.workspaces.getByPath(cwd)) ??
      (await this.workspaces.rememberWorkspace(cwd, { touch: false }));
    return { cwd, projectId: location.project_id };
  }

  private get(projectId: string, id: string) {
    return this.db.get<Row>("SELECT * FROM scientific_workbenches WHERE project_id=? AND id=?", [
      projectId,
      id,
    ]);
  }

  list(projectId: string) {
    return this.db.all(
      "SELECT id,revision,json_extract(spec_json,'$.title') AS title FROM scientific_workbenches WHERE project_id=? ORDER BY updated_at DESC",
      [projectId],
    );
  }

  async board(projectId: string, id: string) {
    const row = await this.get(projectId, id);
    if (!row) throw new WorkbenchError("not_found");
    return decode(row);
  }

  async snapshot(
    { cwd, projectId }: Project,
    id: string,
    path: string,
    hash: string,
    revision: number | null,
  ) {
    const source = await this.db.get<{ path: string; sha256: string }>(
      "SELECT i.path,i.sha256 FROM workbench_snapshot_inputs i JOIN scientific_workbenches b ON b.project_id=i.project_id AND b.id=i.board_id WHERE i.project_id=? AND i.board_id=? AND i.revision=COALESCE(?,b.revision) AND i.path=? AND i.sha256=?",
      [projectId, id, revision, path, hash],
    );
    if (!source) throw new WorkbenchError("not_found");
    return resolveSnapshot(cwd, source);
  }

  async delete(projectId: string, id: string, revision: number) {
    const result = await this.db.serialized("workbench:" + projectId, () =>
      this.db.run("DELETE FROM scientific_workbenches WHERE project_id=? AND id=? AND revision=?", [
        projectId,
        id,
        revision,
      ]),
    );
    if (!result.changes) throw new WorkbenchError("conflict");
  }

  saveBoard({ cwd, projectId }: Project, input: ReturnType<typeof saveSchema.parse>) {
    return this.save(
      cwd,
      projectId,
      input.id,
      input.request_id,
      input.expected_revision,
      input,
      () => input.spec,
      undefined,
      input,
    );
  }

  async agentCommand({ cwd, projectId }: Project, sessionId: string, body: unknown) {
    const owner = await this.sessions.get(cwd, sessionId);
    if (owner?.state !== "active" || owner.parentSessionId || owner.purpose !== "conversation")
      throw new WorkbenchError("forbidden");
    const parsed = command.safeParse(body);
    if (!parsed.success) throw new WorkbenchError("invalid");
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
    if (action.name === "workbench_list") return this.list(projectId);
    if (action.name === "workbench_get") return this.board(projectId, action.input.workbench_id);
    if (action.name === "workbench_read_snapshot") {
      const { workbench_id, revision, path, sha256, offset } = action.input;
      // Only text-based scientific inputs; do not expose binary or unbounded content.
      if (!isSnapshotReadableText(path))
        throw new WorkbenchError(
          "snapshot_text",
          undefined,
          undefined,
          "Snapshot is not a supported text input",
        );
      const authorized = await this.db.get<{ path: string }>(
        "SELECT i.path FROM workbench_snapshot_inputs i JOIN scientific_workbenches b ON b.project_id=i.project_id AND b.id=i.board_id WHERE i.project_id=? AND i.board_id=? AND i.revision=? AND i.path=? AND i.sha256=?",
        [projectId, workbench_id, revision, path, sha256],
      );
      if (!authorized)
        throw new WorkbenchError(
          "snapshot_unauthorized",
          undefined,
          undefined,
          "Snapshot is not authorized for this revision",
        );
      const file = await resolveSnapshot(cwd, { path, sha256 });
      try {
        if (offset > file.size) throw new WorkbenchError("range");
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
          throw new WorkbenchError(
            "snapshot_text",
            undefined,
            undefined,
            "Snapshot is not valid UTF-8 text",
          );
        }
        if (end === 0 && offset < file.size)
          throw new WorkbenchError("snapshot_text", undefined, undefined, "Invalid text offset");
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
    return this.save(
      cwd,
      projectId,
      id,
      input.request_id,
      expected,
      action,
      (row) => compileWorkbench(input, row ? decode(row) : undefined),
      sessionId,
    );
  }

  private save(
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
    return this.db.serialized("workbench:" + projectId, async () => {
      const replay = await this.db.get<{ digest: string; revision: number }>(
        "SELECT digest,revision FROM workbench_requests WHERE project_id=? AND request_id=?",
        [projectId, request_id],
      );
      if (replay) {
        if (replay.digest !== digest) throw new WorkbenchError("conflict");
        if (!options) return { id, revision: replay.revision };
        const row = await this.get(projectId, id);
        return row?.revision === replay.revision
          ? decode(row)
          : { id, revision: replay.revision, superseded: true };
      }
      const previous = await this.get(projectId, id);
      if ((previous?.revision ?? 0) !== expected_revision)
        throw new WorkbenchError("revision_conflict", undefined, {
          revision: previous?.revision ?? 0,
        });
      const parsed = workbenchSchema.safeParse(compile(previous));
      if (!parsed.success) throw new WorkbenchError("invalid");
      const spec = parsed.data;
      const authorized = previous ? sources(previous) : [];
      const copy = options?.copyFrom;
      if (copy) {
        if (previous || expected_revision !== 0 || copy.id === id)
          throw new WorkbenchError("invalid");
        const original = await this.get(projectId, copy.id);
        if (!original || original.revision < copy.revision) throw new WorkbenchError("forbidden");
        const refs = await this.db.all<{ path: string; sha256: string }>(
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
                  ? await resolveArtifactContent(cwd, {
                      path: p.mapping.path,
                      sha256: p.mapping.sha256,
                    })
                  : await resolveSnapshot(cwd, { path: p.mapping.path, sha256: p.mapping.sha256 });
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
          throw new WorkbenchError("input_too_large", error.message);
        if (error instanceof InputPending) throw new WorkbenchError("input_pending", error.message);
        if (error instanceof InputChanged) throw new WorkbenchError("input_changed");
        throw new WorkbenchError("input_unavailable", undefined, validating);
      }
      const json = JSON.stringify(spec);
      if (Buffer.byteLength(json) > 262144) throw new WorkbenchError("too_large");
      const revision = expected_revision + 1;
      // changes() refers to the immediately preceding statement in this single worker transaction.
      const [result] = await this.db.batch([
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
      if (!result?.changes) throw new WorkbenchError("conflict");
      // Publish in board write order, after commit. A retry returns its
      // durable receipt even if publication failed after the original commit.
      if (sessionId)
        await this.events?.publish(cwd, sessionId, {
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
