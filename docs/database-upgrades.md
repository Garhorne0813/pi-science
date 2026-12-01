# Upgrading from main to dev

The tested SQLite upgrade starts with main schema version 7 and applies dev migrations 8 through 10. Stop all pi-science processes and back up the full PI_SCIENCE_HOME directory and your workspace directories before upgrading. Include hidden metadata, session data, and any credential store managed outside PI_SCIENCE_HOME. If SQLite sidecar files remain after shutdown, keep them with state.sqlite.

SQLite commits each numbered migration and its applied checksum in one transaction. A failed migration rolls back its own transaction. Earlier committed migrations remain applied, so restarting after fixing the failure resumes from the recorded version. Legacy imports and Job-to-Execution backfill run at startup and can be repeated. Backfill preserves execution IDs that were already assigned and leaves existing Execution Records in place.

Older versions must use the pre-upgrade backup. To roll back, stop dev, restore the backup as a unit, and start the previous version against that copy. Any writes made by dev after the backup remain in the upgraded copy.

## Sandbox CA configuration

If an enterprise proxy, internal registry or laboratory endpoint uses a private CA, configure the public PEM certificates with `PI_SCIENCE_SANDBOX_CA_FILE` before upgrading. The setting applies to confined workloads. Existing `SSL_CERT_FILE`, `CURL_CA_BUNDLE`, `REQUESTS_CA_BUNDLE` and `NODE_EXTRA_CA_CERTS` settings still configure their host clients independently. Use a certificate-only PEM file, up to 2 MiB. The parser accepts multiple certificates, comment lines and CRLF line endings.

## Browser recovery

Browser request metadata is retained for 30 days. A tab can restore unsent draft text for six hours. If browser recovery is unavailable or past retention, check the conversation history before re-entering a message whose delivery was uncertain.
