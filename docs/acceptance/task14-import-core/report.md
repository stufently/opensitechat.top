# Workspace import core

The import core is implemented as PostgreSQL capabilities and a standalone `PortabilityImportRunner`. Production source enrollment, transfer gates, HTTP routes, worker composition and dashboard actions remain subsequent work. This checkpoint does not establish a usable public migration flow or SaaS acceptance.

## Verified behavior

The real PostgreSQL/ZIP fixture exports all 22 nonempty entity families, uploads and validates the archive, stages it invisibly, activates it and exports the destination again. Comparison follows the remapped identifiers and checks content, relationships, sequence counters, timestamps and physical attachment SHA256/bytes. It includes Gregorian year0000 and microseconds. The fixture uses two workspaces, test-owned stopped processes, independently enrolled mirrored source/target journals and a completed-source-artifact proof. It is not a deployed cross-installation rehearsal or a production remote-authority test.

Admission preserves existing destination Owner/Admin accounts and memberships. Historical actors remain separate from live principals. Imported invitations carry inert display metadata; matching email never grants authentication or a role. Source credentials, sessions and site keys are not transplanted.

The importer freezes verified staging before journal replay. Actual visitor/range deletion removes staged data and files; an interrupted operation reclaimed with a new fence cannot restage deleted messages. Unknown writers retain capacity. Additional staged attachment bytes reserve global temporary space separately from the uploaded ZIP. Activation transfers file ownership and commits quota in one transaction; a deferred guard rejects missing or mismatched quota, hash, fence and bytes. Cancellation after quota but before COMMIT rolls back the live data and storage transfer.

The runner tracks its complete owned lifecycle, including heartbeat, I/O and authority closure. A stop timeout retains unresolved operations rather than proving termination. Attachment writer kind follows the actual primary LocalStorage/S3Storage backend; reserved ZIP spool storage is separate.

## Changes and checks

Migration0045 is additive. Released001–044 remain byte-identical. The trusted restore registry contains117 fixed functions, including23 new import capabilities; no new private-owned tables were introduced. The migration also repairs two reproduced predecessor interactions: purge progress now counts actual changed rows, and background export revocation applies/restores the exact workspace context required by RLS.

The implementer ran a fresh combined **35/35 tests in11 files**,79.15s, including the no-owner restore checks. Root verified the19-file handoff inventory and then ran a broader fresh privacy/portability regression: **225/225 tests in41 files**,261.04s. TypeScript, lint and build exited0 (1.72s,0.34s and1.74s). Lint retains28 warnings and21 informational diagnostics. The final21-file inventory includes two corrected predecessor test fixtures.

The first broad run passed222/225 and failed three obsolete quota expectations: they admitted5MiB staging alongside an8MiB upload under a10MiB budget, or reserved1MiB under a1KiB budget. The fixtures now prove atomic refusal when room is insufficient and verify separate holds with sufficient room. Their focused12/12 run passed before the clean225-test repeat. Runtime guards were preserved. This checkpoint does not claim a new full backend/browser/load run.

## Independent review

Native Grok completed a scoped import-core review in541.14s with no data-loss or privilege blocker in the inspected runner/capabilities. Its review excluded the two predecessor trigger/progress corrections.

AGY with Claude Sonnet4.6 returned a substantive review in108.04s. The first78-byte exploratory response was not a review. Its five required labels were checked against actual code: the byte check precedes materialization; the completion trigger is deferred; sequence counters are preserved; frozen staging cannot acquire new rows; and recovery verifies exact bytes/SHA plus a settled writer. The suggested sequence-floor reset would weaken deletion protection. These claims were rejected with source and test evidence. This is a reviewed disposition, not an unqualified Claude approval. A further actual cancellation-before-COMMIT test was added and passed.

[Public source hashes](source-manifest.json) and [root verification results](final-checks.json) accompany this report. Raw native/debug/profile output remains private. Production transfer authority, cancellation orchestration, API/UI wiring, real SaaS quotas and the full project release gate remain outstanding.
