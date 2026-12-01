import { ApplicationError } from "../modules/application-error.js";
import { validateWorkspaceCwd } from "../security/workspace-security.js";

export async function requireWorkspace(cwd: string): Promise<string> {
  try {
    return await validateWorkspaceCwd(cwd);
  } catch (cause) {
    throw new ApplicationError("forbidden", "workspace_invalid", String(cause), undefined, {
      cause,
    });
  }
}
