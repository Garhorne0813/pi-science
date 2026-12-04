CREATE TABLE session_registry (
  workspace_path TEXT NOT NULL,
  session_id TEXT NOT NULL,
  backend TEXT NOT NULL CHECK (backend = 'agent-core'),
  state TEXT NOT NULL CHECK (state IN ('active', 'deleted')),
  target TEXT NOT NULL,
  purpose TEXT CHECK (purpose IN ('conversation', 'subagent', 'research', 'review')),
  parent_session_id TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  PRIMARY KEY (workspace_path, session_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX session_registry_by_purpose
  ON session_registry (workspace_path, purpose, state, updated_at, session_id);

CREATE TABLE prompt_delivery_receipts (
  workspace_path TEXT NOT NULL,
  session_id TEXT NOT NULL,
  client_message_id TEXT NOT NULL,
  content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
  status TEXT NOT NULL CHECK (status IN ('pending', 'accepted', 'persisted', 'rejected', 'indeterminate')),
  server_instance_id TEXT NOT NULL,
  durable_message_id TEXT,
  error_code TEXT,
  dismissed_at TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
  PRIMARY KEY (workspace_path, session_id, client_message_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX prompt_delivery_blockers
  ON prompt_delivery_receipts (workspace_path, session_id, created_at, client_message_id)
  WHERE dismissed_at IS NULL AND status IN ('pending', 'accepted', 'indeterminate');

CREATE TABLE steer_delivery_receipts (
  workspace_path TEXT NOT NULL,
  session_id TEXT NOT NULL,
  client_message_id TEXT NOT NULL,
  content_sha256 TEXT NOT NULL CHECK (length(content_sha256) = 64),
  status TEXT NOT NULL CHECK (status IN ('reserved', 'dispatching', 'accepted', 'rejected', 'indeterminate')),
  attempt_id TEXT NOT NULL,
  reserved_until INTEGER,
  error_code TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK (status = 'reserved' OR reserved_until IS NULL),
  PRIMARY KEY (workspace_path, session_id, client_message_id)
) STRICT, WITHOUT ROWID;
