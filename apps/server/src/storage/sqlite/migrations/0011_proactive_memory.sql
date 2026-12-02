-- Preserve records, provenance, IDs, version hashes and review history. Old
-- session-only records are archived for the project owner without widening recall.

CREATE TEMP TABLE saved_memory_records AS SELECT * FROM memory_records;
CREATE TEMP TABLE saved_memory_sources AS SELECT * FROM memory_sources;
CREATE TEMP TABLE saved_memory_revisions AS SELECT * FROM memory_revisions;
CREATE TEMP TABLE saved_memory_review_events AS SELECT * FROM memory_review_events;
CREATE TEMP TABLE saved_memory_change_proposals AS SELECT * FROM memory_change_proposals;
CREATE TEMP TABLE saved_memory_run_usage AS SELECT * FROM memory_run_usage;
DROP TABLE memory_dream_proposals;
DROP TABLE memory_recall_events;
DROP TABLE memory_sources;
DROP TABLE memory_revisions;
DROP TABLE memory_review_events;
DROP TABLE memory_change_proposals;
DROP TABLE memory_records;
DROP TABLE memory_run_usage;
CREATE TABLE memory_records(id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, project_id TEXT, scope TEXT NOT NULL CHECK(scope IN ('profile','project')), agent_key TEXT, status TEXT NOT NULL CHECK(status IN ('active','pending_review','needs_review','rejected','superseded','archived')), revision INTEGER NOT NULL CHECK(revision>0), content_hash TEXT NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)), CHECK((scope='profile' AND project_id IS NULL) OR (scope='project' AND project_id IS NOT NULL))) STRICT;
CREATE INDEX memory_acl ON memory_records(owner_id,project_id,scope,status);
INSERT INTO memory_records
SELECT id,owner_id,project_id,CASE WHEN scope='profile' THEN 'profile' ELSE 'project' END,
  agent_key,CASE WHEN scope='frame' THEN 'archived' ELSE status END,revision,content_hash,
  json_remove(json_patch(data, json_object(
  'scope', CASE WHEN json_extract(data, '$.scope') = 'profile' THEN 'profile' ELSE 'project' END,
  'pinned', json('false'),
  'sources', CASE WHEN json_extract(data, '$.scope') = 'artifact'
    THEN json_insert(json_extract(data, '$.sources'), '$[#]', json_patch('{}', json_object(
      'kind','artifact','locator',json_extract(data, '$.artifactId'),
      'version',json_extract(data, '$.artifactVersionId'),'projectId',json_extract(data, '$.projectId'))))
    ELSE json_extract(data, '$.sources') END,
  'origin', CASE WHEN json_extract(data, '$.origin') = 'background_extractor' THEN 'historical'
    ELSE json_extract(data, '$.origin') END,
  'status', CASE WHEN json_extract(data, '$.scope') = 'frame' THEN 'archived'
    ELSE json_extract(data, '$.status') END
)), '$.categoryId', '$.artifactId', '$.artifactVersionId', '$.subjectFrameId')
FROM saved_memory_records;
CREATE TABLE memory_sources(record_id TEXT NOT NULL REFERENCES memory_records(id) ON DELETE CASCADE, revision INTEGER NOT NULL, data TEXT NOT NULL CHECK(json_valid(data))) STRICT;
CREATE TABLE memory_revisions(record_id TEXT NOT NULL REFERENCES memory_records(id) ON DELETE CASCADE, revision INTEGER NOT NULL, content_hash TEXT NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)), PRIMARY KEY(record_id,revision)) STRICT;
CREATE TABLE memory_review_events(id TEXT PRIMARY KEY, record_id TEXT NOT NULL REFERENCES memory_records(id) ON DELETE CASCADE, revision INTEGER NOT NULL, content_hash TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE memory_change_proposals(id TEXT PRIMARY KEY, record_id TEXT NOT NULL REFERENCES memory_records(id) ON DELETE CASCADE, owner_id TEXT NOT NULL, project_id TEXT, expected_revision INTEGER NOT NULL, expected_hash TEXT NOT NULL, candidate_hash TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','stale_proposal')), data TEXT NOT NULL CHECK(json_valid(data))) STRICT;
INSERT INTO memory_sources SELECT * FROM saved_memory_sources;
INSERT INTO memory_review_events SELECT id,record_id,revision,content_hash,actor,action,created_at FROM saved_memory_review_events;
INSERT INTO memory_revisions SELECT record_id,revision,content_hash,
  json_remove(json_patch(data, json_object(
  'scope', CASE WHEN json_extract(data, '$.scope') = 'profile' THEN 'profile' ELSE 'project' END,
  'pinned', json('false'),
  'sources', CASE WHEN json_extract(data, '$.scope') = 'artifact'
    THEN json_insert(json_extract(data, '$.sources'), '$[#]', json_patch('{}', json_object(
      'kind','artifact','locator',json_extract(data, '$.artifactId'),
      'version',json_extract(data, '$.artifactVersionId'),'projectId',json_extract(data, '$.projectId'))))
    ELSE json_extract(data, '$.sources') END,
  'origin', CASE WHEN json_extract(data, '$.origin') = 'background_extractor' THEN 'historical'
    ELSE json_extract(data, '$.origin') END,
  'status', CASE WHEN json_extract(data, '$.scope') = 'frame' THEN 'archived'
    ELSE json_extract(data, '$.status') END
)), '$.categoryId', '$.artifactId', '$.artifactVersionId', '$.subjectFrameId')
FROM saved_memory_revisions;
INSERT INTO memory_change_proposals
SELECT id,record_id,owner_id,project_id,expected_revision,expected_hash,candidate_hash,
  CASE WHEN status='pending' THEN 'stale_proposal' ELSE status END,
  json_set(json_remove(data, '$.mode'), '$.candidate', json_remove(json_patch(json_extract(data,'$.candidate'), json_object(
  'scope', CASE WHEN json_extract(json_extract(data,'$.candidate'), '$.scope') = 'profile' THEN 'profile' ELSE 'project' END,
  'pinned', json('false'),
  'sources', CASE WHEN json_extract(json_extract(data,'$.candidate'), '$.scope') = 'artifact'
    THEN json_insert(json_extract(json_extract(data,'$.candidate'), '$.sources'), '$[#]', json_patch('{}', json_object(
      'kind','artifact','locator',json_extract(json_extract(data,'$.candidate'), '$.artifactId'),
      'version',json_extract(json_extract(data,'$.candidate'), '$.artifactVersionId'),'projectId',json_extract(json_extract(data,'$.candidate'), '$.projectId'))))
    ELSE json_extract(json_extract(data,'$.candidate'), '$.sources') END,
  'origin', CASE WHEN json_extract(json_extract(data,'$.candidate'), '$.origin') = 'background_extractor' THEN 'historical'
    ELSE json_extract(json_extract(data,'$.candidate'), '$.origin') END,
  'status', CASE WHEN json_extract(json_extract(data,'$.candidate'), '$.scope') = 'frame' THEN 'archived'
    ELSE json_extract(json_extract(data,'$.candidate'), '$.status') END
)), '$.categoryId', '$.artifactId', '$.artifactVersionId', '$.subjectFrameId'),
    '$.status', CASE WHEN status='pending' THEN 'stale_proposal' ELSE status END)
FROM saved_memory_change_proposals;
CREATE TABLE memory_background_runs(id TEXT PRIMARY KEY, owner_id TEXT NOT NULL, project_id TEXT NOT NULL, kind TEXT NOT NULL CHECK(kind IN ('dream','science_review')), logical_key TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('queued','running','completed','failed','cancelled','interrupted')), lease_until INTEGER NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)), UNIQUE(owner_id,logical_key)) STRICT;
INSERT INTO memory_background_runs
SELECT id,owner_id,project_id,CASE WHEN kind='dream' THEN 'dream' ELSE 'science_review' END,
  logical_key,CASE WHEN status IN ('queued','running') THEN 'interrupted' ELSE status END,0,
  json_set(json_remove(data,'$.purpose','$.windowStartLocalDate','$.timeZone','$.watermark',
    '$.records','$.messages','$.evidence','$.results','$.settingsRevision','$.reviewMode','$.effectiveReviewMode'),
    '$.kind',CASE WHEN kind='dream' THEN 'dream' ELSE 'science_review' END,
    '$.status',CASE WHEN status IN ('queued','running') THEN 'interrupted' ELSE status END)
FROM memory_dream_runs WHERE kind='dream' OR json_extract(data,'$.purpose')='science_review';
DROP TABLE memory_dream_runs;
CREATE INDEX memory_run_status ON memory_background_runs(owner_id,status);

CREATE TABLE memory_run_usage (
  lease_token TEXT PRIMARY KEY,
  owner_id TEXT NOT NULL,
  run_id TEXT NOT NULL REFERENCES memory_background_runs(id) ON DELETE CASCADE,
  day INTEGER NOT NULL,
  tokens REAL NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  reserved_tokens REAL NOT NULL DEFAULT 0,
  reserved_cost_usd REAL NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'reserved'
    CHECK(state IN ('reserved','dispatched','settled','estimated','released')),
  dispatched_at INTEGER,
  finalized_at INTEGER,
  reason TEXT
) STRICT;
INSERT INTO memory_run_usage SELECT u.* FROM saved_memory_run_usage u
  JOIN memory_background_runs r ON r.id=u.run_id;
CREATE INDEX memory_usage_unsettled ON memory_run_usage(owner_id)
  WHERE state IN ('reserved','dispatched');
CREATE INDEX memory_usage_run ON memory_run_usage(run_id);

UPDATE memory_settings SET data=json_object(
  'enabled',json(CASE WHEN json_extract(data,'$.enabled')=0 THEN 'false' ELSE 'true' END),
  'proactive',json('true')
);
DELETE FROM memory_fts WHERE record_id IN (SELECT id FROM memory_records WHERE status <> 'active');
DELETE FROM memory_background_events WHERE json_extract(data,'$.kind')='extraction'
  AND json_extract(data,'$.purpose') IS NOT 'science_review';
UPDATE memory_background_events
  SET data=json_set(json_remove(data,'$.purpose'),'$.kind','science_review')
  WHERE json_extract(data,'$.purpose')='science_review';
DELETE FROM memory_operations;
DROP TABLE memory_categories;
DROP TABLE memory_project_settings;
DROP TABLE memory_dream_schedules;
DROP TABLE memory_extraction_cursors;
DROP TABLE saved_memory_records;
DROP TABLE saved_memory_sources;
DROP TABLE saved_memory_revisions;
DROP TABLE saved_memory_review_events;
DROP TABLE saved_memory_change_proposals;
DROP TABLE saved_memory_run_usage;
