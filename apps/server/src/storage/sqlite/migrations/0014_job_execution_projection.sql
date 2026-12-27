DROP TRIGGER jobs_update_execution_record;

CREATE TRIGGER jobs_update_execution_record
AFTER UPDATE OF status, started_at, ended_at, stdout, stderr, return_code ON jobs
WHEN NEW.execution_id IS NOT NULL
BEGIN
  UPDATE execution_records
  SET record_json = json_patch(
        CASE WHEN NEW.ended_at IS NULL THEN record_json ELSE json_set(
          record_json,
          '$.ended_at', strftime('%Y-%m-%dT%H:%M:%fZ', NEW.ended_at / 1000.0, 'unixepoch'),
          '$.result', json_object(
            'exit_code', NEW.return_code,
            'stdout_preview', substr(NEW.stdout, -64000),
            'stderr_preview', substr(NEW.stderr, -64000)
          )
        ) END,
        json_object(
          'status', NEW.status,
          'producer', 'node-job-coordinator',
          'started_at', COALESCE(
            strftime('%Y-%m-%dT%H:%M:%fZ', NEW.started_at / 1000.0, 'unixepoch'),
            json_extract(record_json, '$.started_at')
          )
        )
      ),
      updated_at = NEW.updated_at
  WHERE execution_id = NEW.execution_id;
END;

UPDATE execution_records
SET record_json = json_remove(record_json, '$.started_at')
WHERE json_extract(record_json, '$.kind') = 'job'
  AND json_type(record_json, '$.started_at') = 'null';
