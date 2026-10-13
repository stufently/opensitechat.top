# Workspace archive validation checkpoint

Date: 2026-10-13. This closes the current export/validation checkpoint at the owner's request to finish the current work and stop. Task14 and the complete product are not finished. No subsequent implementation or release is automatically scheduled.

Implemented as standalone services/adapters: repeatable-read export of all 22 entity families; canonical NDJSON and blob checks; bounded ZIP64 writing and streaming validation; job-role verified receipts followed by atomic tenant quota/publication; fresh admin download authority; export request/cancel/cleanup; upload and import-validation jobs; self-hosted temporary-storage accounting. Operational wrappers now expose the exact source installation/journal directories and support trusted resume with the saved plan.

The archive manifest ID is the storage object UUID. Snapshot/pin timestamps preserve PostgreSQL microseconds. Valid Gregorian manifest dates use years 0000–9999 and up to 6 fractional digits. A crash after the verified receipt commits but before publication reuses the same ready object under a newly claimed job fence: size, SHA256, manifest pins and all declared ZIP payloads are checked again. An old caller fence, cancellation, corrupt object or loss of admin authority cannot publish it.

New migration 0044 is integrated; released 001–043 are unchanged. The privileged-function owner inventory is 94. Trusted no-owner restore also restores and verifies the single version-gated private provenance-table owner, requiring enabled and forced RLS. The self-hosted 10 GiB temporary budget and archive-entry/expansion limits are technical resource bounds, not license restrictions or paid tiers. Capacity is released after actual cleanup, not merely because a reservation expired. A stop timeout reports pending operations and retains their promises rather than reporting successful termination.

## Verification

Fresh checks after both corrections:

| Check | Result |
| --- | --- |
| Full backend, `pnpm test` | 871/871 tests, 126/126 files; 645.59s |
| `pnpm typecheck` | Exit0 |
| `pnpm lint` | Exit0; 28 warnings, 21 informational diagnostics |
| `pnpm build` | Exit0 |
| Shell syntax and `git diff --check` | Exit0 |

The [source manifest](source-manifest.json) freezes 379 runtime/test/config files before this final run; all 379 hashes matched afterward. It covers migration 0044 and unchanged released 001–043. Documentation/evidence files are outside that runtime inventory. Browser UI code was not changed in this checkpoint; no new full browser-matrix result is claimed. Final browser/release acceptance remains separate.

Seven regression checks first failed on real PostgreSQL/ZIP behavior. After the bounded fixes, 36 related tests passed in 25.44s. A subsequent 27-test run passed in 16.89s, including actual corrupt-object, cancellation and admin-revocation recovery controls. The exact snapshot regression observed the original loss from `.700337Z` to `.700Z`; the corrected context returns the full timestamp. Test fixtures and generated archives were private under `/var/tmp` and disposed after use.

## Independent reviews and resolution

Native Grok reviewed 27 public source files and corresponding SQL, returning 4 findings in 242.74s. The archive-object identity, microsecond precision and crash recovery findings were confirmed and fixed. Its unknown-writer claim was rejected: `settleFailure` waits for the actual put/cancel work before calling terminal settlement. Proven completion may settle a previously unknown writer.

AGY running Claude Sonnet 4.6 reviewed the export publisher/store and 6 complete SQL functions in 113.21s, then the corrected delta in 173.94s. These are scoped engineering reviews, not whole-project approvals. Some findings were speculative, self-retracted or contradicted the provided code. The post-fix assertions were checked independently: `portability_writer_unknown` accepts only writing/unknown and cannot regress settled state; `portability_writer_terminal` may settle either live state after actual I/O completion. Concurrent row updates are serialized by PostgreSQL. Self-host quota commit is idempotent for the same reservation/actual bytes and rejects conflicting bytes; the existing test commits twice. Tenant publication still checks the current job fence before its completed-job idempotency branch. The original receipt retains its writer admission fence.

Other rejected assertions: slot counting already uses UNION and COUNT(DISTINCT); source-ID accounting includes earlier entities; pool transactions set the workspace context; the outer ZIP reader checks the exact manifest entry set before returning a reader. Valid year 0000 is intentional; the actual years00–99 Date.UTC bias was corrected. No speculative features were added to satisfy review comments.

Native Grok's test-writing attempt exhausted 24 turns without producing edits. Its subsequent fix attempt changed the permitted implementation files but exhausted 32 turns before a final response. These runs are not represented as successful reviewer approvals. Codex wrote/reran the regressions, inspected those edits and owns the final verification.

The first full integrated run passed 868/870 tests in 126 files, 570.56s, and exposed 2 real restore failures: `pg_dump --no-owner` removed the private provenance table's ownership authority. Restoring function owners alone did not restore its implicit data privileges. The correction restores only the approved literal table owner, guarded by migration 0044 and enabled/forced RLS, in the same trusted restore transaction. Read-only verification now rejects a wrong owner. A self-GRANT attempt did not solve no-owner dump semantics and was removed. The new owner regression failed before this correction; afterward 18 related restore/publication/owner tests passed in 22.77s, including both original failures. This failed full run remains recorded; it is not counted as successful acceptance.

Native Grok independently reviewed the final fixed-table restore correction in 168.28s, exit0, with no blockers in that inspected scope. It checked the version gate, literal table name, RLS/FORCE RLS requirements, wrong-owner verification, legacy behavior and transaction rollback. This narrow conclusion does not approve the remaining portability features.

The next full run passed 870/871 tests in 126 files, 601.95s. The restore failures were gone; an existing AI HTTP test raced the application's background worker and read `running` before asynchronous completion. The test now polls the authenticated HTTP status with a bounded 5s deadline, then still checks the successful private response, selected-purpose forwarding and absence of visitor-visible output. The related 29-test run passed in 23.95s; an additional 6-test HTTP-only run passed in 5.56s. Production AI behavior was not changed. This intermediate failed run is also retained separately from final acceptance.

## Explicit remaining scope

The portability services are not connected to production HTTP routes, startup workers or the dashboard. Import validation verifies an archive and its graph; it does not materialize destination rows or activate a workspace. Atomic import, full round-trip acceptance, source-project transfer/write-fence authority and remote enrollment remain unfinished. Non-null transfer-gate and unavailable SaaS quota paths fail closed.

Free cloud quotas/onboarding, final browser/release acceptance, production CLI authorization and measured external quality/delivery/PITR/pilot checks remain separate work. Existing personal CLI profiles were used only for engineering; server authorization remains owner configuration. Paid subscriptions and payments remain deferred. No public deployment/tag/release is certified. Git delivery is reported separately after final verification; subsequent work stays stopped.
