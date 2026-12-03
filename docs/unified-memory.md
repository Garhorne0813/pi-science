# Unified Memory

The main Agent uses SQLite Memory to carry durable preferences, confirmed
decisions, workflows, constraints and evidence-backed lessons across turns and
sessions. Before completing a turn, it silently decides whether any knowledge is
worth keeping. It uses `search_memory`, `read_memory` and `write_memory` as needed.
An ordinary conversation can complete without memory writes or an additional
model request.

## Records and review

Profile memories apply across projects. Project memories are bound to the
stable project ID. Records can cite versioned artifacts, runs, files and
existing memory. Conversation context and compaction carry session-local
information. The Agent can pin essential preferences or constraints.

Append records new knowledge. Replace keeps the record ID and adds a version.
Archive excludes the record from recall. The server deduplicates equivalent
text within the same scope and subject independently of source IDs. The Agent
uses search and recall to recognize related records that need a replacement.

Explicit preferences, confirmed decisions, non-scientific workflows and
environment facts can take effect immediately. Scientific claims and
substantive edits to reviewed scientific content require review. Scientific
findings need verifiable run, file or artifact evidence. When a proposed
replacement is pending, the current accepted version remains effective.
Adoption allows the exact version to serve as a future reference. Scientific
validity still depends on the evidence. Pinning and archive restoration keep
the review requirements of the record.

## Recall

The Harness uses the current user message for prompt, steer and follow-up.
For short or referential messages, it adds keywords from up to two recent
user messages. FTS5/BM25 and Jaccard supply rankings. Keyword overlap filters
weak matches before reciprocal-rank fusion. Pinned records in the current
scope share an approximately 500-token budget. Up to six relevant unpinned
records share approximately 1,500 tokens.

A temporary `untrusted_memory_reference` message supplies readable record IDs,
bodies, scopes, evidence levels and review status. `read_memory` supplies details
on demand. Ranked candidates can be reused within the turn. Agent writes and
management changes invalidate the cache, and evidence is validated before
injection. The reference message stays out of the durable transcript.

## Manage memories

The Memory page contains a searchable, paginated list with All, User memories,
Project memories and Pending review filters. Pending candidates show their full
text, sources and adoption controls. Proposed changes include an inline
comparison. Create with a body and an optional title. Edit in place and save
with Ctrl/Cmd+Enter or cancel with Esc. Pin and archive directly on the card.
Undo is available after archiving. Select multiple cards to archive them
together. The More menu contains archived items, organization, run history,
export and settings. Permanent deletion is available from each card's menu.

Settings apply across projects and contain two switches, both enabled by
default. **Memory enabled** governs Agent tools and recall. Users can still
manage or delete their records while it is disabled. **Proactive memory**
governs the Agent's initiative. Explicit requests still work when proactive
memory is off.

## Organize memories and review reports

Organize memories runs on request with the application's default model. It
looks at existing records for duplicates, unnecessary wording, conflicts and
obsolete information. Suggestions show a diff before adoption. The run can
apply low-risk changes together, and scientific changes are reviewed
individually. Organization never permanently deletes records.

Science Review gathers evidence for a completed report, including available
citation verification and execution records. It submits sourced findings for
adoption and runs independently of Agent memory settings. The project endpoint
supports manual review. Set `PI_SCIENCE_SCIENCE_REVIEW=1` to enable automatic
report review.

## Storage and verification

Migration `0011_proactive_memory.sql` preserves the IDs, content, revisions and
review history of existing records. It archives former session-only records
within their projects and turns former artifact records into project records
with artifact provenance. Historical approval hashes are preserved. Use
`GET /api/memory/export` for record export and `SqliteStateStore.backup(path)` for
a consistent SQLite backup.

Run `pnpm typecheck`, `pnpm build` and `pnpm test`. The server tests include
SQLite migration and review checks, the Chinese/mixed-language recall
benchmark, and Worker tests for ephemeral context and trusted source binding.
Run `pnpm --filter frontend test:uat:memory` against a test server and frontend
to check the browser workflow with test data.
