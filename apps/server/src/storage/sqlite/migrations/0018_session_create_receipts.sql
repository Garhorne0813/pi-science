CREATE TABLE session_create_receipts (
  workspace_path TEXT NOT NULL,
  key_sha256 TEXT NOT NULL CHECK (length(key_sha256) = 64),
  session_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL CHECK (expires_at > 0),
  PRIMARY KEY (workspace_path, key_sha256),
  FOREIGN KEY (workspace_path, session_id)
    REFERENCES core_sessions (workspace_path, session_id) ON DELETE CASCADE ON UPDATE CASCADE
) STRICT, WITHOUT ROWID;

CREATE INDEX session_create_receipts_expiry ON session_create_receipts (expires_at);

CREATE INDEX session_create_receipts_session ON session_create_receipts (workspace_path, session_id);
