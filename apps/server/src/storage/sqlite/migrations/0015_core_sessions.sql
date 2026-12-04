CREATE TABLE core_sessions (
  workspace_path TEXT NOT NULL,
  session_id TEXT NOT NULL,
  parent_session_id TEXT,
  storage_version INTEGER NOT NULL CHECK (storage_version > 0),
  created_at INTEGER NOT NULL,
  modified_at INTEGER NOT NULL,
  next_seq INTEGER NOT NULL CHECK (next_seq > 0),
  stats_json TEXT NOT NULL CHECK (json_valid(stats_json)),
  PRIMARY KEY (workspace_path, session_id)
) STRICT, WITHOUT ROWID;

CREATE INDEX core_sessions_by_modified
  ON core_sessions (workspace_path, modified_at DESC, session_id);

-- Entries and usage share the Core ID and sequence space.
CREATE TABLE core_entries (
  workspace_path TEXT NOT NULL,
  session_id TEXT NOT NULL,
  id TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  kind TEXT NOT NULL CHECK (kind IN ('entry', 'usage')),
  parent_id TEXT,
  entry_type TEXT,
  custom_type TEXT,
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  PRIMARY KEY (workspace_path, session_id, id),
  UNIQUE (workspace_path, session_id, seq),
  FOREIGN KEY (workspace_path, session_id)
    REFERENCES core_sessions (workspace_path, session_id) ON DELETE CASCADE ON UPDATE CASCADE
) STRICT, WITHOUT ROWID;

CREATE INDEX core_entries_by_type
  ON core_entries (workspace_path, session_id, kind, entry_type, seq);

CREATE INDEX core_entries_delivery
  ON core_entries (workspace_path, session_id, json_extract(payload_json, '$.message.client_message_id'), seq DESC)
  WHERE kind = 'entry' AND entry_type = 'message' AND json_extract(payload_json, '$.message.role') = 'user';

CREATE TABLE core_values (
  workspace_path TEXT NOT NULL,
  session_id TEXT NOT NULL,
  namespace TEXT NOT NULL,
  key TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  PRIMARY KEY (workspace_path, session_id, namespace, key),
  FOREIGN KEY (workspace_path, session_id)
    REFERENCES core_sessions (workspace_path, session_id) ON DELETE CASCADE ON UPDATE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE core_list_elements (
  workspace_path TEXT NOT NULL,
  session_id TEXT NOT NULL,
  namespace TEXT NOT NULL,
  key TEXT NOT NULL,
  seq INTEGER NOT NULL CHECK (seq > 0),
  payload_json TEXT NOT NULL CHECK (json_valid(payload_json)),
  PRIMARY KEY (workspace_path, session_id, namespace, key, seq),
  FOREIGN KEY (workspace_path, session_id)
    REFERENCES core_sessions (workspace_path, session_id) ON DELETE CASCADE ON UPDATE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE core_commits (
  workspace_path TEXT NOT NULL,
  session_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  fingerprint TEXT NOT NULL,
  result_json TEXT NOT NULL CHECK (json_valid(result_json)),
  PRIMARY KEY (workspace_path, session_id, request_id),
  FOREIGN KEY (workspace_path, session_id)
    REFERENCES core_sessions (workspace_path, session_id) ON DELETE CASCADE ON UPDATE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE core_task_links (
  workspace_path TEXT NOT NULL,
  task_key TEXT NOT NULL,
  session_id TEXT NOT NULL,
  PRIMARY KEY (workspace_path, task_key),
  FOREIGN KEY (workspace_path, session_id)
    REFERENCES session_registry (workspace_path, session_id) ON UPDATE CASCADE
) STRICT, WITHOUT ROWID;
