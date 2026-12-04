CREATE TABLE session_queue_state (
  workspace_path TEXT NOT NULL,
  session_id TEXT NOT NULL,
  paused INTEGER NOT NULL CHECK (paused IN (0, 1)),
  pending INTEGER NOT NULL CHECK (pending IN (0, 1)),
  updated_at TEXT NOT NULL,
  PRIMARY KEY (workspace_path, session_id)
) STRICT;

CREATE INDEX session_queue_pending_idx
  ON session_queue_state(workspace_path, session_id) WHERE pending = 1;

CREATE TABLE session_queue_entries (
  workspace_path TEXT NOT NULL,
  session_id TEXT NOT NULL,
  entry_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal >= 0),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  status TEXT GENERATED ALWAYS AS (json_extract(payload_json, '$.status')) VIRTUAL NOT NULL
    CHECK (status IN ('queued', 'dispatching', 'dispatched', 'failed', 'cancelled', 'indeterminate')),
  PRIMARY KEY (workspace_path, session_id, entry_id),
  UNIQUE (workspace_path, session_id, ordinal),
  FOREIGN KEY (workspace_path, session_id)
    REFERENCES session_queue_state(workspace_path, session_id) ON DELETE CASCADE
) STRICT;

CREATE UNIQUE INDEX session_queue_active_claim_idx
  ON session_queue_entries(workspace_path, session_id) WHERE status = 'dispatching';
