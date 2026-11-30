import { createReadStream, watch as watchFiles } from "node:fs";
import { spawn } from "node:child_process";
import {
  lstat,
  mkdir,
  open,
  readFile,
  readdir,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { isUtf8 } from "node:buffer";
import { basename, dirname, extname, join, relative, sep } from "node:path";
import type { FastifyInstance } from "fastify";
import { resolveWorkspaceFile, validateWorkspaceCwd } from "../../security/workspace-security.js";
import { isArtifactSurfaceablePath } from "../../runtime/artifacts/artifact-surface-policy.js";
import { recordProvenance } from "./artifact-routes.js";
import { appendJsonLine, workspaceFile } from "../../storage/persistence.js";

const contentTypes: Record<string, string> = {
  ".css": "text/css",
  ".csv": "text/csv",
  ".gif": "image/gif",
  ".html": "text/html",
  ".htm": "text/html",
  ".jpeg": "image/jpeg",
  ".jpg": "image/jpeg",
  ".js": "application/javascript",
  ".json": "application/json",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".svg": "image/svg+xml",
  ".txt": "text/plain",
  ".webp": "image/webp",
};

function queryValue(request: { query: unknown }, key: string, fallback = ""): string {
  const query = request.query as Record<string, unknown>;
  return typeof query[key] === "string" ? query[key] : fallback;
}

function parseMultipartUpload(
  body: Buffer,
  contentType: string,
): { filename: string; content?: Buffer } {
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  const boundaryValue = boundaryMatch?.[1] ?? boundaryMatch?.[2];
  if (!boundaryValue) return { filename: "" };
  const boundary = Buffer.from(`--${boundaryValue}`);
  const headerSeparator = Buffer.from("\r\n\r\n");
  let cursor = 0;
  while (cursor < body.length) {
    const partStart = body.indexOf(boundary, cursor);
    if (partStart < 0) break;
    const markerEnd = partStart + boundary.length;
    if (body.subarray(markerEnd, markerEnd + 2).equals(Buffer.from("--"))) break;
    let headerStart = markerEnd;
    if (body[headerStart] === 13 && body[headerStart + 1] === 10) headerStart += 2;
    const headerEnd = body.indexOf(headerSeparator, headerStart);
    if (headerEnd < 0) break;
    const header = body.subarray(headerStart, headerEnd).toString("utf8");
    const nextBoundary = body.indexOf(boundary, headerEnd + headerSeparator.length);
    if (nextBoundary < 0) break;
    cursor = nextBoundary;
    if (!/filename=/i.test(header)) continue;
    let contentEnd = nextBoundary;
    if (body[contentEnd - 2] === 13 && body[contentEnd - 1] === 10) contentEnd -= 2;
    return {
      filename:
        header.match(/filename="([^"]+)"/i)?.[1] ??
        header.match(/filename=([^;\r\n]+)/i)?.[1]?.trim() ??
        "",
      content: body.subarray(headerEnd + headerSeparator.length, contentEnd),
    };
  }
  return { filename: "" };
}

async function safeWorkspace(request: { query: unknown }): Promise<string> {
  return validateWorkspaceCwd(queryValue(request, "cwd", "."));
}

function normalizeApiPath(path: string): string {
  return path.replaceAll("\\", "/");
}
const hiddenFilePath = /(?:^|[/\\])(?:\.|node_modules(?:[/\\]|$))/;

function apiPath(root: string, target: string): string {
  return relative(root, target).split(sep).join("/");
}
async function resolveApiFile(root: string, path: string): Promise<string> {
  return resolveWorkspaceFile(root, normalizeApiPath(path));
}

/** Automatic artifact surfaces must never follow symlinks. Validate every
 * lexical component with lstat, then apply the sensitive-path policy again to
 * the canonical relative path returned by resolveWorkspaceFile. This second
 * check is intentionally performed on every automatic read/serve request so a
 * file swapped after an earlier probe cannot create a TOCTOU disclosure. */
async function resolveSurfaceableApiFile(root: string, path: string): Promise<string> {
  const normalized = normalizeApiPath(path).replace(/^\.\//, "");
  if (
    !normalized ||
    normalized.startsWith("/") ||
    normalized.split("/").some((part) => part === "..") ||
    !isArtifactSurfaceablePath(normalized)
  ) {
    throw new Error("File is not available for automatic artifact discovery");
  }
  let lexical = root;
  for (const part of normalized.split("/").filter((entry) => entry && entry !== ".")) {
    lexical = join(lexical, part);
    const info = await lstat(lexical);
    if (info.isSymbolicLink())
      throw new Error("Symlinks are not available for automatic artifact discovery");
  }
  const target = await resolveApiFile(root, normalized);
  const canonicalPath = apiPath(root, target);
  if (!isArtifactSurfaceablePath(canonicalPath)) {
    throw new Error("File is not available for automatic artifact discovery");
  }
  return target;
}

interface GitLineStats {
  additions: number;
  deletions: number;
}
interface GitStatusResult {
  repository: boolean;
  entries: Record<string, string>;
  stats: Record<string, GitLineStats>;
}

function runGit(
  root: string,
  args: string[],
): Promise<{ code: number | null; stdout: Buffer; overflow: boolean }> {
  return new Promise((resolve) => {
    const child = spawn("git", ["-c", "core.fsmonitor=false", "-C", root, ...args], {
      stdio: ["ignore", "pipe", "ignore"],
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" },
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let settled = false;
    const finish = (code: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      resolve({ code, stdout: Buffer.concat(chunks), overflow: size > 2 * 1024 * 1024 });
    };
    const timeout = setTimeout(() => {
      child.kill();
      finish(null);
    }, 5_000);
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > 2 * 1024 * 1024) child.kill();
      else chunks.push(chunk);
    });
    child.once("error", () => finish(null));
    child.once("close", finish);
  });
}

function parseNumstat(output: Buffer): Record<string, GitLineStats> {
  const stats: Record<string, GitLineStats> = {};
  for (const field of output.toString("utf8").split("\0")) {
    if (!field) continue;
    const [rawAdditions, rawDeletions, ...pathParts] = field.split("\t");
    const additions = Number.parseInt(rawAdditions ?? "", 10);
    const deletions = Number.parseInt(rawDeletions ?? "", 10);
    const path = normalizeApiPath(pathParts.join("\t"));
    // Git reports binary files as "-\t-". Keep their status marker instead of
    // presenting a misleading line count.
    if (!path || !Number.isFinite(additions) || !Number.isFinite(deletions)) continue;
    stats[path] = { additions, deletions };
  }
  return stats;
}

function mergeGitStats(
  target: Record<string, GitLineStats>,
  source: Record<string, GitLineStats>,
): void {
  for (const [path, value] of Object.entries(source)) {
    const current = target[path] ?? { additions: 0, deletions: 0 };
    target[path] = {
      additions: current.additions + value.additions,
      deletions: current.deletions + value.deletions,
    };
  }
}

async function countUntrackedLines(
  root: string,
  entries: Record<string, string>,
  stats: Record<string, GitLineStats>,
): Promise<void> {
  const paths = Object.entries(entries)
    .filter(([, status]) => status === "??")
    .map(([path]) => path)
    .slice(0, 500);
  let cursor = 0;
  await Promise.all(
    Array.from({ length: Math.min(paths.length, 16) }, async () => {
      while (cursor < paths.length) {
        const path = paths[cursor++];
        if (!path) continue;
        try {
          const target = await resolveApiFile(root, path);
          const metadata = await stat(target);
          if (!metadata.isFile() || metadata.size > 1024 * 1024) continue;
          const content = await readFile(target);
          if (!isUtf8(content)) continue;
          let additions = content.length > 0 && content.at(-1) !== 10 ? 1 : 0;
          for (let index = 0; index < content.length; index += 1) {
            if (content[index] === 10) additions += 1;
          }
          stats[path] = { additions, deletions: 0 };
        } catch {
          // The working tree may change while status is being collected.
        }
      }
    }),
  );
}

async function readGitStatus(root: string): Promise<GitStatusResult> {
  const empty = { repository: false, entries: {}, stats: {} };
  const statusResult = await runGit(root, [
    "status",
    "--porcelain=v1",
    "-z",
    "--untracked-files=all",
  ]);
  if (statusResult.code !== 0 || statusResult.overflow) return empty;

  const fields = statusResult.stdout.toString("utf8").split("\0");
  const entries: Record<string, string> = {};
  for (let index = 0; index < fields.length; index += 1) {
    const field = fields[index];
    if (!field || field.length < 4) continue;
    const status = field.slice(0, 2);
    const path = normalizeApiPath(field.slice(3));
    entries[path] = status;
    if (status.includes("R") || status.includes("C")) {
      const previousPath = fields[index + 1];
      if (previousPath) entries[normalizeApiPath(previousPath)] = status;
      index += 1;
    }
  }

  const stats: Record<string, GitLineStats> = {};
  if (Object.values(entries).some((status) => status !== "??")) {
    // Comparing with HEAD avoids double-counting staged and unstaged edits.
    const diffResult = await runGit(root, [
      "diff",
      "--numstat",
      "-z",
      "--no-renames",
      "HEAD",
      "--",
    ]);
    if (diffResult.code === 0 && !diffResult.overflow) {
      mergeGitStats(stats, parseNumstat(diffResult.stdout));
    } else {
      // An unborn repository has no HEAD, but staged files still have useful counts.
      const [staged, unstaged] = await Promise.all([
        runGit(root, ["diff", "--cached", "--numstat", "-z", "--no-renames", "--"]),
        runGit(root, ["diff", "--numstat", "-z", "--no-renames", "--"]),
      ]);
      if (staged.code === 0 && !staged.overflow) mergeGitStats(stats, parseNumstat(staged.stdout));
      if (unstaged.code === 0 && !unstaged.overflow)
        mergeGitStats(stats, parseNumstat(unstaged.stdout));
    }
  }
  await countUntrackedLines(root, entries, stats);
  return { repository: true, entries, stats };
}

export function registerFileReadRoutes(app: FastifyInstance): void {
  // Keep the public upload contract used by the browser without bringing a
  // second multipart implementation into the Python runtime.
  app.addContentTypeParser(
    /^multipart\/form-data(?:;.*)?$/,
    { parseAs: "buffer" },
    (_request, body, done) => done(null, body),
  );
  app.get("/api/files", async (request, reply) => {
    let root: string;
    try {
      root = await safeWorkspace(request);
    } catch (error) {
      return reply.code(403).send({ error: String(error) });
    }
    const subdir = queryValue(request, "subdir", ".");
    let target: string;
    try {
      target = await resolveApiFile(root, subdir);
    } catch (error) {
      return reply.code(403).send({ error: String(error) });
    }
    try {
      const includeMetadata = queryValue(request, "metadata") !== "false";
      const entries = await readdir(target, { withFileTypes: true });
      const directoryPath = apiPath(root, target);
      const rows = [];
      for (const entry of entries) {
        if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
        const row = {
          path: directoryPath ? `${directoryPath}/${entry.name}` : entry.name,
          name: entry.name,
          isDir: entry.isDirectory(),
        };
        if (includeMetadata) {
          const metadata = await stat(join(target, entry.name));
          rows.push({ ...row, size: metadata.size, modified: metadata.mtimeMs / 1000 });
        } else {
          rows.push(row);
        }
      }
      return rows.sort(
        (left, right) =>
          Number(right.isDir) - Number(left.isDir) || left.name.localeCompare(right.name),
      );
    } catch {
      return [];
    }
  });

  app.get("/api/files/breadcrumbs", async (request, reply) => {
    let root: string;
    try {
      root = await safeWorkspace(request);
    } catch (error) {
      return reply.code(403).send({ error: String(error) });
    }
    const subdir = queryValue(request, "subdir", "");
    if (!subdir) return [];
    try {
      const target = await resolveApiFile(root, subdir);
      const parts = relative(root, target).split(/[\\/]/).filter(Boolean);
      return parts.map((name, index) => ({ name, path: parts.slice(0, index + 1).join("/") }));
    } catch (error) {
      return reply.code(403).send({ error: String(error) });
    }
  });

  app.get("/api/files/git-status", async (request, reply) => {
    let root: string;
    try {
      root = await safeWorkspace(request);
    } catch (error) {
      return reply.code(403).send({ error: String(error) });
    }
    return readGitStatus(root);
  });

  app.get("/api/files/events", async (request, reply) => {
    let root: string;
    try {
      root = await safeWorkspace(request);
    } catch (error) {
      return reply.code(403).send({ error: String(error) });
    }
    reply.hijack();
    reply.raw.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-cache",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    const push = (event: unknown) => {
      if (!reply.raw.destroyed && !reply.raw.writableEnded)
        reply.raw.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    reply.raw.write(": connected\n\n");
    let watcher: ReturnType<typeof watchFiles>;
    try {
      // Keep event filtering for runtimes that do not support the ignore option.
      const options = { recursive: true, ignore: hiddenFilePath };
      watcher = watchFiles(root, options, (eventType, filename) => {
        if (!filename) return;
        const path = normalizeApiPath(String(filename));
        if (hiddenFilePath.test(path)) return;
        push({ type: eventType, path });
      });
    } catch {
      reply.raw.end();
      return;
    }
    const heartbeat = setInterval(() => {
      if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.write(": ping\n\n");
    }, 15_000);
    let closed = false;
    const cleanup = () => {
      if (closed) return;
      closed = true;
      clearInterval(heartbeat);
      watcher.close();
    };
    watcher.once("error", () => {
      cleanup();
      if (!reply.raw.destroyed && !reply.raw.writableEnded) reply.raw.end();
    });
    request.raw.once("close", cleanup);
    reply.raw.once("close", cleanup);
  });

  app.get("/api/files/search", async (request, reply) => {
    let root: string;
    try {
      root = await safeWorkspace(request);
    } catch (error) {
      return reply.code(403).send({ error: String(error) });
    }
    const query = queryValue(request, "q").trim().toLocaleLowerCase();
    if (!query) return [];

    // Search is deliberately bounded and never follows symlinks. The regular
    // directory endpoint remains the source of truth for expanding the tree;
    // this endpoint only supplies a compact cross-workspace result set.
    const pending: Array<{ absolute: string; relativePath: string }> = [
      { absolute: root, relativePath: "" },
    ];
    const matches: Array<{
      path: string;
      name: string;
      isDir: boolean;
      size: number;
      modified: number;
    }> = [];
    let visited = 0;
    let directoryIndex = 0;
    while (directoryIndex < pending.length && visited < 20_000 && matches.length < 200) {
      const directory = pending[directoryIndex++];
      if (!directory) break;
      let children;
      try {
        children = await readdir(directory.absolute, { withFileTypes: true });
      } catch {
        continue;
      }
      for (const entry of children) {
        if (visited >= 20_000 || matches.length >= 200) break;
        if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.isSymbolicLink())
          continue;
        visited += 1;
        const relativePath = directory.relativePath
          ? `${directory.relativePath}/${entry.name}`
          : entry.name;
        const absolute = join(directory.absolute, entry.name);
        if (entry.isDirectory()) pending.push({ absolute, relativePath });
        if (
          !entry.name.toLocaleLowerCase().includes(query) &&
          !relativePath.toLocaleLowerCase().includes(query)
        )
          continue;
        try {
          const metadata = await stat(absolute);
          matches.push({
            path: relativePath,
            name: entry.name,
            isDir: entry.isDirectory(),
            size: metadata.size,
            modified: metadata.mtimeMs / 1000,
          });
        } catch {
          /* Entry changed during the search. */
        }
      }
    }
    return matches.sort(
      (left, right) =>
        Number(right.isDir) - Number(left.isDir) ||
        left.path.localeCompare(right.path, undefined, { numeric: true, sensitivity: "base" }),
    );
  });

  app.post("/api/files/upload", async (request, reply) => {
    let root: string;
    try {
      root = await safeWorkspace(request);
    } catch (error) {
      return reply.code(403).send({ error: String(error) });
    }
    const body = request.body as Buffer | Record<string, unknown> | undefined;
    const queryPath = queryValue(request, "path", "");
    let filename = "";
    let content: Buffer | undefined;
    if (Buffer.isBuffer(body)) {
      ({ filename, content } = parseMultipartUpload(
        body,
        String(request.headers["content-type"] ?? ""),
      ));
    } else if (body && typeof body === "object") {
      filename = typeof body.filename === "string" ? body.filename : "";
      if (typeof body.content_base64 === "string")
        content = Buffer.from(body.content_base64, "base64");
      else if (typeof body.content === "string") content = Buffer.from(body.content, "utf8");
    }
    const bodyPath =
      body && typeof body === "object" && !Buffer.isBuffer(body) && typeof body.path === "string"
        ? body.path
        : "";
    const requestedPath = queryPath || bodyPath || (filename.split(/[\\/]/).at(-1) ?? "");
    if (!requestedPath || requestedPath === "." || requestedPath === ".." || !content)
      return reply.code(400).send({ error: "Invalid upload" });
    try {
      const destination = await resolveApiFile(root, requestedPath);
      const relativePath = apiPath(root, destination);
      try {
        await stat(destination);
        return reply.code(409).send({ error: `File already exists: ${relativePath}` });
      } catch {
        /* expected */
      }
      await mkdir(dirname(destination), { recursive: true });
      const temporary = `${destination}.${process.pid}.${Math.random().toString(16).slice(2)}.tmp`;
      await writeFile(temporary, content, { flag: "wx" });
      await rename(temporary, destination);
      await appendJsonLine(workspaceFile(root, "provenance.jsonl"), {
        path: relativePath,
        version: 1,
        ts: Date.now() / 1000,
        tool: "file_upload",
        sessionId: "",
        contentHash: "",
        content: null,
      });
      return { ok: true, path: relativePath, filename: basename(destination) };
    } catch (error) {
      return reply.code(403).send({ error: String(error) });
    }
  });

  app.post("/api/files/move", async (request, reply) => moveFile(request, reply, "move"));
  app.post("/api/files/rename", async (request, reply) => moveFile(request, reply, "rename"));
  app.post("/api/files/content", async (request, reply) => {
    let root: string;
    try {
      root = await safeWorkspace(request);
    } catch (error) {
      return reply.code(403).send({ error: String(error) });
    }
    const body = (request.body ?? {}) as { path?: unknown; content?: unknown };
    if (typeof body.path !== "string" || typeof body.content !== "string") {
      return reply.code(400).send({ error: "path and content are required" });
    }
    try {
      const target = await resolveApiFile(root, body.path);
      const relativePath = apiPath(root, target);
      const metadata = await stat(target);
      if (!metadata.isFile()) return reply.code(400).send({ error: `Not a file: ${relativePath}` });
      if (metadata.size > 50 * 1024 * 1024) {
        return reply.code(400).send({ error: `File too large to edit (${metadata.size} bytes).` });
      }
      // Refuse binary content that round-trips as lossy text (UTF-8 re-encode
      // of a PDF/PNG would corrupt the file). Only allow overwrites when the
      // existing file reads back as UTF-8 text.
      const existing = await readFile(target);
      if (!isUtf8(existing)) {
        return reply.code(400).send({ error: `Cannot edit binary file: ${relativePath}` });
      }
      await writeFile(target, Buffer.from(body.content, "utf8"));
      // Record the edit with a content snapshot and an auto-incremented version
      // (v1, v2, …) so the version-history panel can show every revision.
      // recordProvenance computes version = max(version for path) + 1 and
      // stores contentHash + content (truncated to 100k) for diffing.
      await recordProvenance(root, {
        path: relativePath,
        tool: "file_edit",
        session_id: "",
        content: body.content,
      });
      return { ok: true, path: relativePath, size: Buffer.byteLength(body.content, "utf8") };
    } catch (error) {
      // Path containment/validation failures are 403 (matching the sibling file
      // routes); missing files stay 404; write-side failures (EACCES, ENOSPC)
      // surface as 500 so the client does not mistake them for a missing path.
      if (
        error instanceof Error &&
        /escapes the workspace|must be relative|metadata paths/i.test(error.message)
      ) {
        return reply.code(403).send({ error: error.message });
      }
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        return reply.code(404).send({ error: `File not found: ${body.path}` });
      }
      return reply.code(500).send({ error: String(error) });
    }
  });
  app.get("/api/files/probe/*", async (request, reply) => {
    try {
      const root = await safeWorkspace(request);
      const wildcard =
        (request.params as { path?: string; "*"?: string }).path ??
        (request.params as { "*"?: string })["*"] ??
        "";
      const target = await resolveSurfaceableApiFile(root, wildcard);
      const info = await stat(target);
      return {
        path: apiPath(root, target),
        name: basename(target),
        size: info.size,
        modified: info.mtimeMs / 1000,
        is_dir: info.isDirectory(),
      };
    } catch (error) {
      return reply.code(404).send({ error: String(error) });
    }
  });
  app.delete<{ Params: { path: string } }>("/api/files/*", async (request, reply) => {
    let root: string;
    try {
      root = await safeWorkspace(request);
    } catch (error) {
      return reply.code(403).send({ error: String(error) });
    }
    const wildcard =
      (request.params as { path?: string; "*"?: string }).path ??
      (request.params as { "*"?: string })["*"] ??
      "";
    const recursive = queryValue(request, "recursive") === "true";
    try {
      const target = await resolveApiFile(root, wildcard);
      const relativePath = apiPath(root, target);
      // The workspace root and its metadata sidecar are structural; deleting
      // either from the file browser would corrupt session/provenance state.
      if (
        !relativePath ||
        relativePath === ".pi-science" ||
        relativePath.startsWith(".pi-science/")
      ) {
        return reply.code(403).send({
          error: "Refusing to delete the workspace root or its .pi-science metadata directory",
        });
      }
      const info = await stat(target);
      if (info.isDirectory() && !recursive) {
        try {
          await rm(target, { recursive: false });
        } catch (error) {
          const code = (error as NodeJS.ErrnoException).code;
          if (code === "ENOTEMPTY" || code === "EEXIST" || code === "ERR_FS_EISDIR")
            return reply
              .code(409)
              .send({ error: "Folder is not empty; pass recursive=true after user confirmation" });
          throw error;
        }
      } else {
        await rm(target, { recursive: info.isDirectory() && recursive });
      }
      await appendJsonLine(workspaceFile(root, "provenance.jsonl"), {
        path: relativePath,
        version: 1,
        ts: Date.now() / 1000,
        tool: "file_delete",
        sessionId: "",
        ...(recursive && info.isDirectory() ? { recursive: true } : {}),
      });
      return { ok: true };
    } catch (error) {
      return reply.code(404).send({ error: String(error) });
    }
  });
  app.post("/api/files/mkdir", async (request, reply) => {
    let root: string;
    try {
      root = await safeWorkspace(request);
    } catch (error) {
      return reply.code(403).send({ error: String(error) });
    }
    const body = (request.body ?? {}) as { path?: unknown; exclusive?: unknown };
    const requested = String(body.path ?? "");
    if (!requested.trim() || requested.includes(".."))
      return reply
        .code(400)
        .send({ error: "A non-empty workspace-relative folder path is required" });
    try {
      const target = await resolveApiFile(root, requested);
      const relativePath = apiPath(root, target);
      const exclusive = body.exclusive === true;
      try {
        await mkdir(target, { recursive: !exclusive });
      } catch (error) {
        if (exclusive && (error as NodeJS.ErrnoException).code === "EEXIST")
          return reply.code(409).send({ error: `Folder already exists: ${relativePath}` });
        throw error;
      }
      await appendJsonLine(workspaceFile(root, "provenance.jsonl"), {
        path: relativePath,
        version: 1,
        ts: Date.now() / 1000,
        tool: "file_mkdir",
        sessionId: "",
      });
      return { ok: true, path: relativePath };
    } catch (error) {
      return reply.code(400).send({ error: String(error) });
    }
  });
  app.post("/api/files/create", async (request, reply) => {
    let root: string;
    try {
      root = await safeWorkspace(request);
    } catch (error) {
      return reply.code(403).send({ error: String(error) });
    }
    const body = (request.body ?? {}) as { path?: unknown };
    const requested = String(body.path ?? "");
    if (!requested.trim() || requested.includes(".."))
      return reply
        .code(400)
        .send({ error: "A non-empty workspace-relative file path is required" });
    try {
      const target = await resolveApiFile(root, requested);
      const relativePath = apiPath(root, target);
      await mkdir(dirname(target), { recursive: true });
      try {
        await writeFile(target, "", { flag: "wx" });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "EEXIST")
          return reply.code(409).send({ error: `File already exists: ${relativePath}` });
        throw error;
      }
      await appendJsonLine(workspaceFile(root, "provenance.jsonl"), {
        path: relativePath,
        version: 1,
        ts: Date.now() / 1000,
        tool: "file_create",
        sessionId: "",
      });
      return { ok: true, path: relativePath };
    } catch (error) {
      return reply.code(400).send({ error: String(error) });
    }
  });
  app.post("/api/files/reveal", async (request, reply) => {
    let root: string;
    try {
      root = await safeWorkspace(request);
    } catch (error) {
      return reply.code(403).send({ error: String(error) });
    }
    const body = (request.body ?? {}) as { path?: unknown };
    try {
      const target = await resolveApiFile(root, String(body.path ?? ""));
      const info = await stat(target);
      const isDirectory = info.isDirectory();
      let command: string;
      let args: string[];
      if (process.platform === "win32") {
        command = "explorer.exe";
        args = isDirectory ? [target] : ["/select,", target];
      } else if (process.platform === "darwin") {
        command = "open";
        args = isDirectory ? [target] : ["-R", target];
      } else {
        command = "xdg-open";
        args = [isDirectory ? target : dirname(target)];
      }
      const child = spawn(command, args, { stdio: "ignore", detached: true });
      child.on("error", () => undefined);
      child.unref();
      return { ok: true, path: apiPath(root, target), is_directory: isDirectory };
    } catch (error) {
      return reply.code(400).send({ error: String(error) });
    }
  });

  app.get<{ Params: { path: string } }>("/api/files/serve/*", async (request, reply) =>
    serveFile(request, reply, "serve"),
  );
  app.get<{ Params: { path: string } }>("/api/files/*", async (request, reply) => {
    const wildcard = normalizeApiPath(
      (request.params as { path?: string; "*"?: string }).path ??
        (request.params as { "*"?: string })["*"] ??
        "",
    );
    if (wildcard.endsWith("/preview"))
      return previewFile(request, reply, wildcard.slice(0, -"/preview".length));
    if (wildcard.endsWith("/raw")) return serveFile(request, reply, "raw");
    return readWorkspaceFile(request, reply, wildcard);
  });
}

async function readWorkspaceFile(
  request: { query: unknown },
  reply: { code: (status: number) => { send: (body: unknown) => unknown } },
  path: string,
) {
  let root: string;
  try {
    root = await safeWorkspace(request);
  } catch (error) {
    return reply.code(403).send({ error: String(error) });
  }
  let maxBytes: number | null = null;
  const maxBytesRaw = queryValue(request, "maxBytes", "");
  if (maxBytesRaw !== "") {
    if (!/^\d+$/.test(maxBytesRaw))
      return reply.code(400).send({ error: "maxBytes must be a positive integer" });
    const parsed = Number(maxBytesRaw);
    if (!Number.isSafeInteger(parsed) || parsed <= 0)
      return reply.code(400).send({ error: "maxBytes must be a positive integer" });
    maxBytes = parsed;
  }
  let target: string;
  try {
    target =
      maxBytes === null
        ? await resolveApiFile(root, path)
        : await resolveSurfaceableApiFile(root, path);
  } catch (error) {
    return reply.code(403).send({ error: String(error) });
  }
  try {
    const metadata = await stat(target);
    if (!metadata.isFile()) return reply.code(400).send({ error: `Not a file: ${path}` });
    if (metadata.size > 50 * 1024 * 1024)
      return reply.code(400).send({
        error: `File too large to read (${metadata.size} bytes). Use /api/files/probe for structure.`,
      });
    // Optional snippet read: cap the response to the first N bytes (used by
    // per-turn artifact cards to preview file content without transferring
    // the whole file). Automatic snippets re-run the surface policy here so a
    // path cannot become a sensitive symlink between probe and read.
    const truncated = maxBytes !== null && metadata.size > maxBytes;
    const data = maxBytes !== null ? await readFileChunk(target, maxBytes) : await readFile(target);
    const forceBase64 = queryValue(request, "format", "text") === "base64";
    const encoding = !forceBase64 && isUtf8(data) ? "utf8" : "base64";
    return {
      path: apiPath(root, target),
      encoding,
      data: encoding === "utf8" ? data.toString("utf8") : data.toString("base64"),
      size: data.byteLength,
      ...(truncated ? { truncated: true } : {}),
    };
  } catch (error) {
    return reply.code(404).send({ error: String(error) });
  }
}

/** Read only the first `maxBytes` bytes of a file without loading the rest. */
async function readFileChunk(path: string, maxBytes: number): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    const { bytesRead } = await handle.read(buffer, 0, maxBytes, 0);
    const chunk = buffer.subarray(0, bytesRead);
    if (bytesRead < maxBytes || isUtf8(chunk)) return chunk;

    // A byte cap can land in the middle of a multi-byte UTF-8 character. Read
    // a few bytes beyond the cap so text previews remain decodable instead of
    // being misclassified as binary. The returned window may exceed maxBytes
    // by at most three bytes; binary data still falls back to the original
    // invalid chunk and is encoded as base64 by the caller.
    const extra = Buffer.alloc(4);
    const { bytesRead: extraBytes } = await handle.read(extra, 0, extra.length, bytesRead);
    for (let length = 1; length <= extraBytes; length += 1) {
      const candidate = Buffer.concat([chunk, extra.subarray(0, length)]);
      if (isUtf8(candidate)) return candidate;
    }
    return chunk;
  } finally {
    await handle.close();
  }
}

async function previewFile(
  request: { query: unknown },
  reply: { code: (status: number) => { send: (body: unknown) => unknown } },
  path: string,
) {
  try {
    const root = await safeWorkspace(request);
    const target = await resolveSurfaceableApiFile(root, path);
    const info = await stat(target);
    if (!info.isFile()) return reply.code(400).send({ error: "Not a file" });
    return {
      path: apiPath(root, target),
      name: basename(target),
      size: info.size,
      modified: info.mtimeMs / 1000,
      extension: extname(target),
      preview: null,
    };
  } catch (error) {
    return reply.code(404).send({ error: String(error) });
  }
}

async function moveFile(
  request: { query: unknown; body?: unknown },
  reply: { code: (status: number) => { send: (body: unknown) => unknown } },
  action: string,
) {
  let root: string;
  try {
    root = await safeWorkspace(request);
  } catch (error) {
    return reply.code(403).send({ error: String(error) });
  }
  const body = (request.body ?? {}) as { source?: unknown; target?: unknown };
  if (typeof body.source !== "string" || typeof body.target !== "string")
    return reply.code(400).send({ error: "source and target are required" });
  try {
    const source = await resolveApiFile(root, body.source);
    const target = await resolveApiFile(root, body.target);
    const sourcePath = apiPath(root, source);
    const targetPath = apiPath(root, target);
    try {
      await stat(target);
      return reply.code(409).send({ error: "Target already exists" });
    } catch {
      /* expected */
    }
    await mkdir(dirname(target), { recursive: true });
    await rename(source, target);
    await appendJsonLine(workspaceFile(root, "provenance.jsonl"), {
      path: targetPath,
      version: 1,
      ts: Date.now() / 1000,
      tool: `file_${action}`,
      sessionId: "",
      diff: `${sourcePath} -> ${targetPath}`,
    });
    return { ok: true, source: sourcePath, target: targetPath };
  } catch (error) {
    return reply.code(400).send({ error: String(error) });
  }
}

async function serveFile(
  request: { params: { path?: string }; query: unknown },
  reply: {
    code: (status: number) => { send: (body: unknown) => unknown };
    type: (value: string) => { send: (body: unknown) => unknown };
    send: (body: unknown) => unknown;
  },
  prefix: string,
) {
  try {
    const root = await safeWorkspace(request);
    const path = normalizeApiPath(
      request.params.path ?? (request.params as { "*"?: string })["*"] ?? "",
    );
    const relativePath = prefix === "raw" ? path.replace(/\/raw$/, "") : path;
    const file =
      prefix === "raw"
        ? await resolveApiFile(root, relativePath)
        : await resolveSurfaceableApiFile(root, relativePath);
    const metadata = await stat(file);
    if (!metadata.isFile()) return reply.code(400).send({ error: "Not a file" });
    const extension = file.slice(file.lastIndexOf(".")).toLowerCase();
    const response = createReadStream(file);
    return reply.type(contentTypes[extension] ?? "application/octet-stream").send(response);
  } catch (error) {
    return reply.code(403).send({ error: String(error) });
  }
}
