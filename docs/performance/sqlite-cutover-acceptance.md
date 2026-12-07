# SQLite cutover acceptance for issue #301

## Recovery

The recovery drill used a disk-backed SQLite database with the Server and Agent Workers still running when the snapshot started. A new home restored the same database and the independent test credentials file. The workspace stayed at its registered path. Over loopback HTTP, concurrent create requests with the same key returned one new session and one replay. The restored Server returned that same session ID, reopened the fork and original session, and recovered the Worker's durable Steer acceptance. SSE replay resumed from a cursor inside the snapshot. A cursor written after the snapshot returned a stream gap. A second snapshot case captured a Core reservation before Worker initialization. Replaying its creation key restored the original session ID, model and approval. An injected completion-write failure withheld the HTTP success until the completion retry.

In one Linux Cloud run on Node 24.19.0, the 589,824-byte database snapshot took 13 ms. Restore through Worker reopen and receipt verification took 4.46 seconds. The restored state ended at the snapshot. The event committed afterward was absent as expected. These measurements describe the test fixture. Operational recovery time depends on database size, credentials, environment prefixes and workspace files.

The WAL drill killed a standalone process immediately before and immediately after SQLite COMMIT. The former restored the previous revision, and the latter restored the newly committed revision. Both reopened through the normal application writer and passed SQLite integrity and foreign-key checks. The backup CLI rejected an existing output directory, an unexpected WAL sidecar and a modified snapshot. A SQLite page quota forced `SQLITE_FULL` during a write batch, Core creation and SSE publication, and a held write lock forced `SQLITE_BUSY`. Both surfaced their native failure categories and left the previous committed revision intact.

The Memory `0011` upgrade exercise applied `0012`–`0019` with their published checksums and passed `integrity_check` and `foreign_key_check`. The DeepSeek Flash live test used high reasoning effort and passed six provider requests and two sandboxed Bash executions.

## Mixed load

The repository harness uses the normal app writer, a separate reader, Core commits and entry lookups, SSE journal append and replay, queue reads and edits, and job heartbeats. It measures the full repository call, collects Store request timings, and checks that event and message counts match acknowledged writes. Its fixture uses 50 sessions, 100,000 messages and 10,000 events with approximately 4 KiB payloads. Events account for 75% of scheduled operations.

```sh
pnpm --filter @pi-science/server exec tsx scripts/benchmark-sqlite-repositories.ts 500 120 30 2000 200
```

The first 500 operations/second run completed all 60,000 scheduled operations inside the 120-second window after a 30-second warmup. There were no errors or rejected operations. Sampled pending operations peaked at 10 and ended at zero. Final counts were 103,750 messages and 66,250 events. Counts matched acknowledged writes, and integrity and foreign-key checks passed. This Linux Cloud executor exposed two CPUs.

| Operation | Samples | P50 (ms) | P95 (ms) | P99 (ms) |
| --- | ---: | ---: | ---: | ---: |
| Event append | 45,000 | 0.412 | 1.331 | 8.167 |
| Message append | 3,000 | 0.586 | 1.760 | 8.972 |
| Message lookup | 3,000 | 3.200 | 5.586 | 11.636 |
| Event replay | 1,500 | 0.411 | 0.970 | 4.926 |
| Queue update | 3,000 | 0.444 | 1.246 | 10.235 |
| Queue read | 3,000 | 0.336 | 1.509 | 7.782 |
| Job update | 1,500 | 0.501 | 1.524 | 14.584 |

P99 writer queue time was 5.736 ms, writer processing was 1.629 ms, and arrival lag was 1.822 ms. The on-disk database and WAL occupied 873,877,504 and 5,310,712 bytes. RSS at measurement completion was 516,907,008 bytes. The run met the issue's preliminary repository latency targets for this fixture and executor.

## Release gates still open

The remaining file-backed authority includes model provider configuration, execution budgets and approvals, citation evidence and verification claims, and workspace compute definitions, bookmarks and review records. The database snapshot excludes independent secrets and files. Whole-home recovery at the registered workspace paths is covered by the drill. A portable single-project export and import across homes still needs explicit conflict handling for project identity and workspace paths.

The full performance gate requires the legacy repository comparison, repeated windows at each required rate, scale and burst cases, and a 60-minute run on the target machine. Process termination during delivery and cleanup is covered by committed cross-process SIGKILL tests:
`src/runtime/node/prompt-delivery-crash.test.ts` reconciles a prompt whose Worker commit survived the
Server kill without redispatching it, and `src/app/workspace-retirement-crash.test.ts` resumes a
retirement and preserves a replacement at the original path. Storage I/O errors are covered on Linux
by `src/storage/sqlite/state-io-error.test.ts`, which injects `fsync`/`fdatasync` failures through an
`LD_PRELOAD` shim. A commit-sync failure is treated as an unknown outcome: the acknowledged write,
integrity and foreign keys survive, and the uncertain commit is retried with its original request ID.
A visible receipt may still be unsynced. Migration `0021` lets Core replay change a receipt marker
inside the writer transaction so WAL `synchronous=FULL` must sync before the replay is acknowledged.
With the fault still armed after reopening the database, replay fails with `SQLITE_IOERR`. Once
sync succeeds, the original request resolves with one mutation and one receipt. The Server classification of a native `SQLITE_IOERR`
commit is covered by `apps/server/src/runtime/agent/agent-runtime-client.test.ts`, and the IPC
receipt recovery by `apps/server/src/runtime/agent/sqlite-core-session-repo.test.ts`. Deterministic
precommit rejections remain covered by the Core commit rollback tests. Real power loss and the full
performance gate (legacy comparison, repeated windows, scale, burst and a 60-minute run on the
target machine) remain manual acceptance work.
