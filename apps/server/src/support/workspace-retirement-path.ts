import { resolve, sep } from "node:path";
import { ApplicationError } from "../modules/application-error.js";

const stagingPrefix = ".pi-science-retired-";
const tokenPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function workspaceRetirementDirectoryName(token: string): string {
  if (!tokenPattern.test(token)) throw new Error("Invalid workspace retirement token");
  return stagingPrefix + token;
}

export function isWorkspaceRetirementPath(path: string): boolean {
  return resolve(path)
    .split(sep)
    .some((part) => {
      const name = part.toLowerCase();
      return name.startsWith(stagingPrefix) && tokenPattern.test(name.slice(stagingPrefix.length));
    });
}

export function assertNotWorkspaceRetirementPath(...paths: string[]): void {
  if (paths.some(isWorkspaceRetirementPath))
    throw new ApplicationError(
      "forbidden",
      "workspace_catalog",
      "Workspace deletion staging is reserved",
    );
}
