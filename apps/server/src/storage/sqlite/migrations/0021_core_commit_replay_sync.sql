ALTER TABLE core_commits ADD COLUMN replay_sync INTEGER NOT NULL DEFAULT 0
  CHECK (replay_sync IN (0, 1));
