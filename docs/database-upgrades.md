# Upgrading from main to dev

The tested SQLite upgrade starts with main schema version 7 and applies dev migrations 8 through 10. Stop all pi-science processes and back up the full PI_SCIENCE_HOME directory and your workspace directories before upgrading. Include hidden metadata, session data, and any credential store managed outside PI_SCIENCE_HOME. If SQLite sidecar files remain after shutdown, keep them with state.sqlite.

SQLite commits each numbered migration and its applied checksum in one transaction. A failed migration rolls back its own transaction. Earlier committed migrations remain applied, so restarting after fixing the failure resumes from the recorded version. Legacy imports and Job-to-Execution backfill run at startup and can be repeated. Backfill preserves execution IDs that were already assigned and leaves existing Execution Records in place.

Older versions must use the pre-upgrade backup. To roll back, stop dev, restore the backup as a unit, and start the previous version against that copy. Any writes made by dev after the backup remain in the upgraded copy.
