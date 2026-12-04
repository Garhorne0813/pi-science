ALTER TABLE session_create_receipts
  ADD COLUMN initialization_json TEXT CHECK (initialization_json IS NULL OR json_type(initialization_json) = 'object');

ALTER TABLE session_create_receipts
  ADD COLUMN initialized_at INTEGER CHECK (initialized_at IS NULL OR initialized_at > 0);
