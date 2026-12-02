# Execution history (#141, revised in #306)

Execution history opens on the conversation it came from. Its conversation
selector can load older conversations and changes the list without switching
the open conversation. Back returns
to the originating conversation. The workspace entry defaults to the most
recently active conversation and makes no list request when none exists.

A conversation route uses `view=runs`. In history, `session_id` selects the
conversation to browse and `execution` identifies an explicit target. Search,
Only errors, expanded rows, and loaded pages are local to the selected
conversation. Ordinary rows start collapsed and expand inline.

## List, details, and updates

`GET /api/executions` takes `cwd`, `session_id`, `search`, `only_errors`, `limit`
and `offset`. SQLite applies search and error filtering before pagination. The
API orders rows by creation time descending and uses execution ID to break ties.

- `total` and `status_counts` cover the full session, including rows beyond the
  loaded pages. The conversation badge requests one row and uses those summaries.
- `filtered_total` counts matches before pagination. Load more appends the next
  page at the current filter settings.
- Pending and running records count as active. Failed, timed out, interrupted
  and lost records count as errors. Cancellation keeps its own status.

A link from artifact provenance fetches its record through
`GET /api/executions/:execution_id`. The record determines the conversation. If
the target is outside the loaded pages, it appears at the top until its page is
loaded or the user applies a filter. An unassociated record opens on its own,
and a missing record shows an error.

The expanded row displays recorded input, result, files and artifact links.
Exact timestamps, correlation, environment, hashes and versions remain in the
collapsible original evidence. Logs are read from
`GET /api/executions/:execution_id/logs` on expansion. An incomplete response is
labeled as a preview. Active logs continue to refresh. Run history and Notebook
share the existing execution invalidation stream, with polling when disconnected.

## Ask Agent and project archives

Ask Agent appends a draft in the conversation associated with the execution.
The draft includes the execution ID and status, relevant recorded inputs,
results, file references and bounded excerpts from available logs. The user
reviews and sends the draft. Runs with no conversation show only their evidence.

Historical research archives are available from the workspace's Memory page.
The archive export and continuation actions use their existing implementation.

## Storage

Execution records and status updates remain in SQLite. Startup imports legacy
`execution-events-v1.jsonl` files for known workspaces, preserving execution IDs,
session associations, and artifact references. The import leaves source files
in place and preserves rows already present in SQLite.
