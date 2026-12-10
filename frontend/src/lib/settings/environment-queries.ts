import { apiRequest } from "../client/api";

export interface EnvironmentRevision {
  environment_id: string;
  revision_id: string;
  display_name: string;
  language: "python" | "r";
  status: "creating" | "ready" | "failed" | "archived";
  packages: string[];
  failure?: { message: string };
}

export interface EnvironmentBinding {
  revision_id?: string;
  display_name?: string;
  ready: boolean;
}

export const environmentsKey = ["environments", "list"] as const;

/** Shared by EnvironmentSettings and the Research tools inventory so a
 *  create/delete/bind is reflected in both from one cache entry. */
export const environmentsQuery = {
  queryKey: environmentsKey,
  queryFn: () => apiRequest<{ environments: EnvironmentRevision[] }>("/api/environments"),
  staleTime: 0,
};

export const environmentBindingKey = (cwd: string | null) => ["environments", "workspace", cwd] as const;

export const environmentBindingQuery = (cwd: string | null) => ({
  queryKey: environmentBindingKey(cwd),
  queryFn: () => apiRequest<EnvironmentBinding>(`/api/environments/workspace?cwd=${encodeURIComponent(cwd ?? "")}`),
  enabled: Boolean(cwd),
  staleTime: 0,
});

export const environmentMutations = {
  create() {
    return apiRequest<unknown>("/api/environments", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name: `analysis-${Date.now()}`, display_name: "Analysis", language: "python" }),
    });
  },
  remove(revisionId: string) {
    return apiRequest<unknown>(`/api/environments/${encodeURIComponent(revisionId)}`, { method: "DELETE" });
  },
  bind(cwd: string, revisionId: string) {
    return apiRequest<EnvironmentBinding>(`/api/environments/workspace?cwd=${encodeURIComponent(cwd)}`, {
      method: "PUT",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ revision_id: revisionId }),
    });
  },
};
