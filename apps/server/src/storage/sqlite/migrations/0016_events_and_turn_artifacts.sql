CREATE TABLE session_streams (
  workspace_path TEXT NOT NULL,
  session_id TEXT NOT NULL,
  active_epoch TEXT,
  last_ordinal INTEGER NOT NULL DEFAULT 0,
  last_event_id TEXT,
  retained_bytes INTEGER NOT NULL DEFAULT 0 CHECK (retained_bytes >= 0),
  requires_sort INTEGER NOT NULL DEFAULT 0 CHECK (requires_sort IN (0, 1)),
  retained_count INTEGER NOT NULL DEFAULT 0 CHECK (retained_count >= 0),
  PRIMARY KEY (workspace_path, session_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE session_stream_epochs (
  workspace_path TEXT NOT NULL,
  session_id TEXT NOT NULL,
  epoch TEXT NOT NULL,
  sequence INTEGER NOT NULL CHECK (sequence >= 0),
  PRIMARY KEY (workspace_path, session_id, epoch),
  FOREIGN KEY (workspace_path, session_id) REFERENCES session_streams (workspace_path, session_id)
    ON DELETE CASCADE ON UPDATE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE session_events (
  workspace_path TEXT NOT NULL,
  session_id TEXT NOT NULL,
  ordinal INTEGER NOT NULL CHECK (ordinal > 0),
  event_id TEXT,
  publish_id TEXT,
  event_type TEXT,
  data TEXT NOT NULL,
  created_at TEXT NOT NULL,
  byte_size INTEGER NOT NULL CHECK (byte_size > 0),
  PRIMARY KEY (workspace_path, session_id, ordinal),
  UNIQUE (workspace_path, session_id, event_id),
  UNIQUE (workspace_path, session_id, publish_id),
  FOREIGN KEY (workspace_path, session_id) REFERENCES session_streams (workspace_path, session_id)
    ON DELETE CASCADE ON UPDATE CASCADE
) STRICT, WITHOUT ROWID;

CREATE TABLE turn_artifacts (
  workspace_path TEXT NOT NULL,
  session_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  turn_ordinal INTEGER NOT NULL CHECK (turn_ordinal > 0),
  assistant_message_id TEXT,
  ended_at TEXT NOT NULL,
  items_json TEXT NOT NULL CHECK (json_valid(items_json)),
  PRIMARY KEY (workspace_path, session_id, turn_id),
  UNIQUE (workspace_path, session_id, turn_ordinal)
) STRICT, WITHOUT ROWID;

CREATE TABLE session_turn_counters (
  workspace_path TEXT NOT NULL,
  session_id TEXT NOT NULL,
  last_ordinal INTEGER NOT NULL CHECK (last_ordinal > 0),
  PRIMARY KEY (workspace_path, session_id)
) STRICT, WITHOUT ROWID;

CREATE TABLE turn_lifecycles (
  workspace_path TEXT NOT NULL,
  session_id TEXT NOT NULL,
  operation_id TEXT NOT NULL,
  turn_id TEXT NOT NULL,
  turn_ordinal INTEGER CHECK (turn_ordinal > 0),
  baseline_json TEXT CHECK (json_valid(baseline_json)),
  started INTEGER NOT NULL DEFAULT 0 CHECK (started IN (0, 1)),
  completed INTEGER NOT NULL DEFAULT 0 CHECK (completed IN (0, 1)),
  PRIMARY KEY (workspace_path, session_id, operation_id),
  UNIQUE (workspace_path, session_id, turn_id)
) STRICT, WITHOUT ROWID;
