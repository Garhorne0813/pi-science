import { realpathSync } from "node:fs";
import { resolve } from "node:path";

/** Use the filesystem's spelling, including Windows casing and directory aliases. */
export function workspaceIdentity(cwd: string): string {
  const path = resolve(cwd);
  try {
    return realpathSync.native(path);
  } catch {
    return path;
  }
}
