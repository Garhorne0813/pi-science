CREATE UNIQUE INDEX environment_revision_identity
  ON environment_revisions (revision_id, environment_id);

CREATE TABLE workspace_environment_bindings (
  workspace_path TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL,
  revision_id TEXT NOT NULL,
  bound_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  FOREIGN KEY (revision_id, environment_id)
    REFERENCES environment_revisions (revision_id, environment_id) ON DELETE RESTRICT
) STRICT, WITHOUT ROWID;

CREATE INDEX workspace_environment_bindings_revision
  ON workspace_environment_bindings (revision_id);

CREATE TABLE environment_revision_deletions (
  revision_id TEXT PRIMARY KEY REFERENCES environment_revisions (revision_id) ON DELETE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE settings (
  key TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json) AND json_type(payload_json) = 'object'),
  revision INTEGER NOT NULL CHECK (revision > 0),
  updated_at TEXT NOT NULL
) STRICT, WITHOUT ROWID;

CREATE TABLE egress_audit (
  id INTEGER PRIMARY KEY,
  occurred_at REAL NOT NULL,
  connector_type TEXT NOT NULL CHECK (connector_type IN ('mcp', 'literature', 'connector')),
  connector_id TEXT NOT NULL,
  project_id TEXT,
  target_domain TEXT NOT NULL,
  approved INTEGER NOT NULL CHECK (approved IN (0, 1)),
  note TEXT
) STRICT;

CREATE INDEX egress_audit_occurred ON egress_audit (occurred_at, id);
