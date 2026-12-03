-- Preserve records, provenance, IDs, version hashes and review history. Old
-- session-only records are archived for the project owner without widening recall.

CREATE TEMP TABLE saved_memory_records AS SELECT * FROM memory_records;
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
-- Convert each snapshot with the same rules before rebuilding its source rows.
CREATE TEMP TABLE upgraded_memory_content AS
WITH snapshots AS (
  SELECT 'record' AS entry, id, revision, data FROM saved_memory_records
  UNION ALL
  SELECT 'revision', record_id, revision, data FROM saved_memory_revisions
  UNION ALL
  SELECT 'proposal', id, expected_revision, json_extract(data,'$.candidate')
    FROM saved_memory_change_proposals
), fields AS (
  SELECT *, json_extract(data,'$.scope') AS scope,
    json_extract(data,'$.projectId') AS project,
    json_extract(data,'$.artifactId') AS artifact,
    json_extract(data,'$.artifactVersionId') AS old_version,
    json_extract(data,'$.sources') AS sources
  FROM snapshots
), versions AS (
  SELECT *, COALESCE(old_version, (
    SELECT CASE WHEN COUNT(DISTINCT source.value ->> '$.version')=1
      THEN MIN(source.value ->> '$.version') END
    FROM json_each(sources) AS source
    WHERE source.value ->> '$.kind'='artifact' AND source.value ->> '$.locator'=artifact
      AND COALESCE(source.value ->> '$.projectId',project)=project
      AND NULLIF(source.value ->> '$.version','') IS NOT NULL
  )) AS version
  FROM fields
), evidence AS (
  SELECT *, (
    SELECT CASE WHEN COUNT(DISTINCT source.value ->> '$.digest')=1 THEN MIN(source.key) END
    FROM json_each(sources) AS source
    WHERE source.value ->> '$.kind'='artifact' AND source.value ->> '$.locator'=artifact
      AND COALESCE(source.value ->> '$.projectId',project)=project
      AND source.value ->> '$.version'=version
      AND NULLIF(source.value ->> '$.digest','') IS NOT NULL
  ) AS verified_source
  FROM versions
)
SELECT entry,id,revision,json_remove(json_patch(data,json_object(
  'scope',CASE WHEN scope='profile' THEN 'profile' ELSE 'project' END,
  'pinned',json('false'),
  'origin',CASE WHEN data ->> '$.origin'='background_extractor' THEN 'historical' ELSE data ->> '$.origin' END,
  'status',CASE WHEN scope='frame' THEN 'archived'
    WHEN scope='artifact' AND verified_source IS NULL AND data ->> '$.status'='active' THEN 'needs_review'
    ELSE data ->> '$.status' END,
  'reviewRequired',json(CASE WHEN scope='artifact' AND verified_source IS NULL AND data ->> '$.status'='active'
    THEN 'true' ELSE COALESCE(data -> '$.reviewRequired','false') END),
  'reviewStatus',CASE WHEN scope='artifact' AND verified_source IS NULL AND data ->> '$.status'='active'
    THEN 'stale' ELSE data ->> '$.reviewStatus' END,
  'sources',json(CASE WHEN scope<>'artifact' THEN json(sources)
    WHEN verified_source IS NOT NULL THEN (
      SELECT json_group_array(json(source.value) ORDER BY source.key)
      FROM json_each(sources) AS source
      WHERE source.key=verified_source OR NOT (
        source.value ->> '$.kind'='artifact' AND source.value ->> '$.locator'=artifact
        AND COALESCE(source.value ->> '$.projectId',project)=project
        AND COALESCE(source.value ->> '$.version',version)=version
      )
    )
    WHEN EXISTS (
      SELECT 1 FROM json_each(sources) AS source
      WHERE source.value ->> '$.kind'='artifact' AND source.value ->> '$.locator'=artifact
        AND COALESCE(source.value ->> '$.projectId',project)=project
        AND (source.value ->> '$.version') IS version
    ) THEN json(sources)
    ELSE json_insert(sources,'$[#]',json_patch('{}',json_object(
      'kind','artifact','locator',artifact,'version',version,'projectId',project)))
  END)
)), '$.categoryId', '$.artifactId', '$.artifactVersionId', '$.subjectFrameId') AS data
FROM evidence;

INSERT INTO memory_records
SELECT old.id,old.owner_id,old.project_id,new.data ->> '$.scope',
  old.agent_key,new.data ->> '$.status',old.revision,old.content_hash,new.data
FROM saved_memory_records old JOIN upgraded_memory_content new
  ON new.entry='record' AND new.id=old.id AND new.revision=old.revision;
CREATE TABLE memory_sources(record_id TEXT NOT NULL REFERENCES memory_records(id) ON DELETE CASCADE, revision INTEGER NOT NULL, data TEXT NOT NULL CHECK(json_valid(data))) STRICT;
CREATE TABLE memory_revisions(record_id TEXT NOT NULL REFERENCES memory_records(id) ON DELETE CASCADE, revision INTEGER NOT NULL, content_hash TEXT NOT NULL, data TEXT NOT NULL CHECK(json_valid(data)), PRIMARY KEY(record_id,revision)) STRICT;
CREATE TABLE memory_review_events(id TEXT PRIMARY KEY, record_id TEXT NOT NULL REFERENCES memory_records(id) ON DELETE CASCADE, revision INTEGER NOT NULL, content_hash TEXT NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, created_at INTEGER NOT NULL) STRICT;
CREATE TABLE memory_change_proposals(id TEXT PRIMARY KEY, record_id TEXT NOT NULL REFERENCES memory_records(id) ON DELETE CASCADE, owner_id TEXT NOT NULL, project_id TEXT, expected_revision INTEGER NOT NULL, expected_hash TEXT NOT NULL, candidate_hash TEXT NOT NULL, status TEXT NOT NULL CHECK(status IN ('pending','approved','rejected','stale_proposal')), data TEXT NOT NULL CHECK(json_valid(data))) STRICT;
INSERT INTO memory_review_events SELECT id,record_id,revision,content_hash,actor,action,created_at FROM saved_memory_review_events;
INSERT INTO memory_revisions
SELECT old.record_id,old.revision,old.content_hash,new.data
FROM saved_memory_revisions old JOIN upgraded_memory_content new
  ON new.entry='revision' AND new.id=old.record_id AND new.revision=old.revision;
INSERT INTO memory_sources
SELECT record_id,revision,source.value FROM memory_revisions, json_each(data,'$.sources') AS source;
INSERT INTO memory_change_proposals
SELECT old.id,old.record_id,old.owner_id,old.project_id,old.expected_revision,old.expected_hash,old.candidate_hash,
  CASE WHEN old.status='pending' THEN 'stale_proposal' ELSE old.status END,
  json_set(json_remove(old.data,'$.mode'),'$.candidate',json(new.data),
    '$.status',CASE WHEN old.status='pending' THEN 'stale_proposal' ELSE old.status END)
FROM saved_memory_change_proposals old JOIN upgraded_memory_content new
  ON new.entry='proposal' AND new.id=old.id;
DROP TABLE upgraded_memory_content;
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

-- Scoped recall opt-outs cannot be represented by the new single Memory switch.
-- An owner can have a scoped opt-out without a row of global settings.
INSERT OR IGNORE INTO memory_settings(owner_id, revision, data)
  SELECT owner_id, 0, '{}' FROM memory_project_settings WHERE auto_recall=0
  UNION SELECT owner_id, 0, '{}' FROM memory_categories WHERE auto_recall=0;

WITH reauthorization(owner_id) AS (
  SELECT owner_id FROM memory_settings WHERE json_extract(data,'$.recall.enabled')=0
  UNION SELECT owner_id FROM memory_project_settings WHERE auto_recall=0
  UNION SELECT owner_id FROM memory_categories WHERE auto_recall=0
)
UPDATE memory_settings SET data=CASE
  WHEN json_extract(data,'$.enabled')=0 THEN '{"enabled":false,"proactive":true}'
  WHEN owner_id IN (SELECT owner_id FROM reauthorization)
    THEN '{"enabled":false,"proactive":true,"reauthorizationRequired":true}'
  ELSE '{"enabled":true,"proactive":true}'
END;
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
DROP TABLE saved_memory_revisions;
DROP TABLE saved_memory_review_events;
DROP TABLE saved_memory_change_proposals;
DROP TABLE saved_memory_run_usage;
