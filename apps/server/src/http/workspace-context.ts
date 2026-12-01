import { ApplicationError } from "../modules/application-error.js";
import { validateWorkspaceCwd } from "../security/workspace-security.js";
import { queryString } from "./request-input.js";

export async function requireWorkspace(cwd: string): Promise<string> {
  try {
    return await validateWorkspaceCwd(cwd);
  } catch (cause) {
    throw new ApplicationError("forbidden", "workspace_invalid", String(cause), undefined, {
      cause,
    });
  }
}

export function requireQueryWorkspace(
  query: unknown,
  options: { allowEmpty?: boolean } = {},
): Promise<string> {
  return requireWorkspace(queryString(query, "cwd", ".", options.allowEmpty));
}
