# Task14C bounded review disposition

## Native Grok
Actual native exit0,189.43s,1697bytes. Packet native-review.txt covers new API/UI/runtime/CLI and selected overview/retry SQL; not complete lower45/46 TLS,journal/fsync,or full project.

1. Confirmed: workspace cleanup effect had empty dependencies. Existing delayed-response test covered a different race. Modified real EN/RU transfer tests leave issued key visible and switch projects; wait for destination enrollment form before asserting absence. review-secret-red-r1 premature-loading control passed; r2 correctly failed expected0/received1. Effect now uses actual workspace ID, resets saved trust/draft and aborts upload on switch. Existing generation/mount guard remains. Browser GREEN result recorded separately after completion.
2. Confirmed legacy CLI stop unconditionally ended borrowed pools despite pending failure. Extracted identical internal shutdown boundary, proved real pool.ending=true RED after PRIVACY_STOP_TIMEOUT; now reuses existing closeDrainedPools terminal-vs-pending classifier. Targeted14testsPASS12.50s; pending pool remains usable and later drains; terminal rejection closes pool and preserves error. No fake terminal writer receipt.
3. Credential lifetime supplemental observation: server enforces max24h/revocation. One-time display cleared on workspace/unmount/manual-hide; no claim that textarea itself revokes credential or that expiry depends on UI.

## AGY/Claude
### Completed AGY disposition
Actual claude-sonnet-4-6 exit0,151.97s,25268bytes, no timeout. Full public-source review saved agy-final/review.md. Packet scope excludes full auth/TLS/fsync/prior import layers and some47 SQL; not whole-project approval.

- 1.1 rejected: packages/db/src/tenant-transaction.ts:26 awaits callback BEFORE COMMIT:27; callback exception executes ROLLBACK:30. SQL functions do not COMMIT. Abort check after replay_complete but inside callback intentionally prevents a stale completed receipt. Moving it outside transaction as suggested would weaken atomic cancellation. 1.2 similarly checks heartbeat after drain BEFORE DB; failclosed intentional.
- 1.3 diagnostic only: when both heartbeat and reconciliation cancellation exist, actual heartbeat failure takes precedence over generic AbortError. No receipt/commit on either failure; no proven correctness defect.
- 2.1/2.5/3.1/3.2/7.1/11.1 were explicitly self-withdrawn in review body. JSON nulls, clock pin guard, idempotent stop/cancel, exact stored proof all match source.
- 2.2 full independent history verification is intentional; records are bounded by fixed receipt cursor and no records can occur beyond it. A break at final cursor does not avoid validating preceding chain. Large-history performance remains later load evidence, not a correctness change or generic liveness claim.
- 3.3 rejected: worker portability.ts:50 uses Promise.allSettled; done resolves an array of outcomes and never rejects from service.stop. Late rejection is observed, retained pending resources remain owned, retry stop can drain. Existing held-callback timeout/later drain tests remain meaningful.
- 9.2 intentional: lineage_maps schema47:980 stores ONLY visitors/conversations, not messages/files. Range erasure deletes selected message coordinates but not their live parent conversation; clearing parent map would prevent applying later source range/visitor intents. Actual mapped range goes through portability_replay_associate and privacy cleanup. Visitor clears UUIDs/parents; W clears whole lineage. No deleted message identifier retained in this table.
- 11.2 safety check intentionally refuses incomplete mapped privacy jobs; completed receipt is issued only after actual reconcile+physical cleanup. Workspace serialization and terminal privacy-state guards prohibit the hypothesized completed-to-pending rollback. Transient pending refusal is correct, not authority to skip cleanup.
- 12.2 conditional hypothesis not supported: completed privacy jobs cannot be ordinarily reversed; trusted privacy context and W locking remain required. Never weaken receipt validation for speculative race.

No source change made for AGY hypotheses. Grok real blockers corrected; post-fix browser18/18PASS2.5m, runtime+CLI14/14PASS12.50s. Final post-fix scoped regression59/59, types/build/lint exit0; Root delivery checks are recorded in the acceptance report. Reviews are bounded evidence, not blanket approval.

Root independently read both complete reports and checked actual tenant BEGIN/callback/COMMIT/ROLLBACK, worker allSettled, completion receipt guards and visitor/conversation-only lineage. No speculative AGY SQL changes were made. Review exclusions remain in force. Abort-error attribution is a diagnostic limitation when simultaneous heartbeat/reconcile cancellation exists; it does not permit incomplete replay or a fresh receipt.
