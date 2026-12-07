# Resetting development data

Pi-Science uses the current development data format. To start with fresh application state, stop every running server and worker. Start the application with a new, empty `PI_SCIENCE_HOME` and open a new workspace directory. The application initializes its current SQLite schema on startup. If an earlier development database has a different schema checksum, use the fresh home above. Startup does not delete any existing data. The session index and history use the current Agent Core format in SQLite. Keep older transcript files in the workspace backup.

Session titles are stored in `state.sqlite`. Legacy `session-titles.jsonl` files stay in the workspace as backups. A fresh home starts without imported titles.

Migration `0011` contains Proactive Memory, `0012` is Session Queue, `0013` is Session Titles, `0014` is Session Registry and delivery receipts, `0015` is Agent Core session storage, `0016` is the conversation event journal and turn artifacts, and `0017` covers application state. Migrations `0018`–`0019` cover session creation receipts and initialization. Migration `0020` adds workspace retirement intents, and `0021` adds a WAL sync barrier for Core commit receipt replay. If a disposable development home applied the earlier draft Queue `0011` or Titles `0012`, keep that home as a backup and use a fresh one with the final sequence. Keep migration history intact.

A dev database with the published `0011` migration supports an in-place SQLite schema upgrade. This preserves Memory records, revisions, and review history. Migration `0015` starts with an empty Core transcript store. Startup leaves the legacy JSONL transcripts in place. Memory backed by a legacy message or session remains accessible through record and history reads. Recall omits those records, including approved records, while SQLite cannot verify the transcript source.

Back up both the home and workspaces before upgrading. If you need uninterrupted recall for transcript-backed Memory, keep using the matching dev release and backup set until you can carry out an explicit offline transcript import or evidence reconciliation. The upgrade does not perform that step.

Before removing or reusing old directories, make a backup of the old `PI_SCIENCE_HOME` and the relevant workspaces. Include hidden workspace metadata. Removing those directories or their metadata can delete sessions, queues, artifact snapshots, environments, settings and credential references. Keep original research files and any separate credential store in the backup.

To reset the browser cache, use the browser's site-data settings for the Pi-Science origin. Clearing that data removes prompt drafts, delivery recovery IDs and other preferences saved on that origin. Review conversation history before submitting messages whose delivery was uncertain.

For confined workloads that use a private CA for a company proxy, internal registry or lab service, configure `PI_SCIENCE_SANDBOX_CA_FILE` with a certificate-only PEM bundle up to 2 MiB. Credential discovery uses cooperative cancellation between filesystem operations. A blocked filesystem operation can outlast the scan deadline, and a failed scan prevents sandbox startup.

## Delivery recovery

The session queue lives in `state.sqlite`. Before switching from a version that stored queues in workspace `session-queue/*.json` files, drain outstanding messages and back up the old home and workspaces. A fresh home starts with an empty queue. Startup leaves the old queue files in place and does not import them.

Session ownership, deletion tombstones, and the Server's Prompt and Steer receipts are stored in `state.sqlite`. For this cutover, stop the old workers, resolve uncertain deliveries against the old conversation history, and start with a fresh home and workspace. Keep the old `agent-session-registry.json`, `prompt-requests.jsonl`, and `steer-requests/` in the backup. Old browser delivery IDs need manual verification before resubmission.

Agent Core writes its entries, branches, values and Worker inbox through the Server's SQLite writer. Session creation and fork record Core state and ownership in one transaction. Session deletion removes Core entries and preserves the registry tombstone in one transaction. Keep the old `agent-sessions/` and `agent-task-links/` directories in the backup. A fresh home starts without imported transcripts or hidden task links.

An expired Steer reservation means no Worker handoff began. The browser may retry with the same delivery ID. After the handoff begins, an interrupted Server can no longer prove whether IPC was sent. Steer uses at-most-once handoff in this case. The Worker can confirm acceptance from its durable inbox or transcript. Missing evidence leaves the request indeterminate. Use **Check delivery** to query the saved request. If the result permits a retry, re-enter the original message and choose **Retry Steer** for that request. A regular send creates a new request, even when its text matches.

An IPC abort stops the Server's local wait. A command already sent to a Worker can still be accepted. Queue recovery retries a pinned prompt with the same ID and delivery mode. Automatic Steer checks have a bounded retry budget and run only against active Workers. Use **Check delivery** on an unconfirmed queue entry to query its receipt manually. A dismissed steer receipt keeps its delivery state for future checks.

## Event and artifact history

The event journal, turn ordinals and previews live in `state.sqlite`. Keep the old workspace event and turn files, including any config-root event fallback, in the backup. A browser with an old event cursor receives a stream gap and reloads the conversation snapshot.

A turn preview and its SSE event are committed together. Workspace file contents remain on disk. A failed write leaves the turn available for reconciliation. Keep the workspace and its database backup together to recover both the preview metadata and the files it references.

## Projects, environments, settings and egress audit

Migration `0017` makes the existing projects and locations tables authoritative and adds workspace environment bindings, application settings and egress audit records. Keep old `project.json`, `environment.json`, `environments/registry.json`, `config.json` and `egress-audit.jsonl` files with the cutover backup. Startup leaves those files untouched. Settings begin with the application defaults. Recreate environment bindings against ready revisions. Keep managed environment directories and their database together in backups.

An app-managed rename preserves the project ID and workspace history. If you move a directory manually within the same application home, use `POST /api/workspaces/rebind` with the original `project_id`, `source` and `destination` before opening the destination. The source directory must be absent and the destination must be unregistered. Place the destination under your user directory, the configured workspace root, or the original workspace's parent directory. Opening a copied folder registers a new ID even if it contains a copy of an old project manifest. Moving historical state across application homes requires a separate export and import procedure.

Keep credentials in the independent credential store, and back that up separately with its original access restrictions. Settings store credential references. Egress events store the destination hostname, connector, workspace project when known, decision, timestamp and an optional operation label. Use `PUT /api/settings/egress-audit` with `{"enabled":false}` to turn off recording. Audit access is through the local database and its backups, with the same filesystem permissions. Entries older than 30 days are pruned in bounded batches on audit writes. Audit write failures are logged and requests may continue.

## Back up and restore SQLite state

The backup CLI takes a consistent SQLite snapshot while the source Server is running. The source connection is read-only. The output holds a standalone `state.sqlite` and a manifest with the schema version, file size, SHA-256 and snapshot completion time. The parent of each output directory must exist. Choose new paths for the bundle and restored home.

```sh
node apps/server/dist/cli/state-backup.js backup --source-home /path/to/current-home --bundle /backups/pi-science-snapshot
node apps/server/dist/cli/state-backup.js verify --bundle /backups/pi-science-snapshot
node apps/server/dist/cli/state-backup.js restore --bundle /backups/pi-science-snapshot --target-home /path/to/restored-home
```

The CLI verifies schema migration checksums, database integrity and foreign keys before accepting the snapshot. The manifest marks a completed bundle. Backup and restore sync the SQLite file before publishing it. They also sync the output directories and their parents where the platform and filesystem support it. On Windows and filesystems that reject directory sync, file contents are flushed and renamed atomically. Directory entries on those platforms may still be lost during a power failure. If backup fails before the manifest is written, keep the partial output for diagnosis and run backup again with a new directory. Use the matching application revision for verification and restore.

The database uses canonical workspace paths. For whole-home recovery, restore workspaces and managed prefixes to the paths recorded in the snapshot, then restore independent credentials and filesystem state with their original permissions. Archive them separately. The CLI writes only the database to the restored home. Record the snapshot completion time and the time at which a recovered Worker can reopen a session and replay its SSE cursor.

For a coordinated recovery point across database and files, quiesce external file writes and job activity before taking both backups. To roll back after cutover, stop new writers and take a separate snapshot of the new state first. Start the old release from its matching backup set and record which writes occurred after that backup. Keep both sets of files until recovery is verified.

Migration `0018` records HTTP session creation idempotency keys as hashes in the same transaction that creates the Core session. Migration `0019` records the non-secret initialization inputs and publishes a completed receipt after the Worker initializes. An interrupted reservation is recovered with its original session ID, model settings and approval. The 24-hour replay window starts at completion. Earlier receipts without initialization evidence return an explicit conflict when their keys are replayed. Existing sessions remain accessible by ID. Keep any old `session-creates.jsonl` with the cutover backup.

The [SQLite cutover acceptance report](performance/sqlite-cutover-acceptance.md) records the recovery drill, mixed-load sample and remaining release gates.
