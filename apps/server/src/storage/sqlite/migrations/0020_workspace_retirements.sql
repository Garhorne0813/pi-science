CREATE TABLE workspace_retirements (
  workspace_path TEXT PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(project_id),
  token TEXT NOT NULL UNIQUE,
  metadata_key TEXT NOT NULL
) STRICT;
