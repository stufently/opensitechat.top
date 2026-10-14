# Task14C — Portability runtime and operator flows

Self-hosted portability is wired through the real API, worker and EN/RU dashboard. This completes the14C implementation unit; Free SaaS admission, onboarding and final project acceptance remain subsequent work. No public deployment or release is claimed.

## Delivered behavior

- Trusted independent transfer journal enrollment is explicit. API and worker verify coverage and replay gate history before traffic; rollback restores preparing/fenced state and requires fresh drain. Missing or mismatched pins refuse startup.
- Runtime uses role-separated pools, CompositeStorage, real SelfhostProtocolQuota and encrypted persisted source enrollment. New worker instances recover authority from the server-selected enrollment ID; archive fields cannot select trust.
- Cookie operator API supports streaming export/download/upload, dry-run, import, status, retry and cancel. Closed-workspace navigation uses narrow authorization; ordinary business access stays closed. Origin, roles, idempotency, size/expiry, no-store and per-chunk download authorization are enforced. Source machine bearer reads remain separate.
- Fresh real Owner session/MFA permits cancellation, credential issue/enrollment, manual finalization and separate source cleanup. Finalization disables ordinary source access and preserves original data. Remote finalization is explicitly Owner-attested, not a fabricated cryptographic read-back.
- Completed imports retain minimal private visitor/conversation mappings and receipts across temporary job cleanup. New source-workspace deletions are actually replayed into target privacy and physical file cleanup before a refreshed finalization receipt. Visitor erasure removes mapped UUIDs; workspace erasure removes lineage. Range erasure preserves live parent mappings for later deletions.
- Cancel/expiry physically remove owned temporary objects before releasing holds. A verified ready ZIP retains actual bytes and releases only unused selection; immutable selectedCap survives replay. Unknown writers and failed storage I/O retain reservations.
- EN/RU Archives flows display progress/results and meaningful import/replay/retry/cancel actions. Source credentials are transient and cleared on project change, including already shown and delayed responses. [Explicit operator enrollment](../../operations/transfer-journal.md) documents persistent mounts and pins.

## Verified evidence

Frozen helper final regression59/59 in13files,136.57s,exit0. Actual final browser18/18 in Chromium/Firefox/WebKit,2.5m, includes MFA, real sourceTLS enrollment,22-family archive upload/validation/import/reload, imported message visibly in Inbox, Owner preservation, replay, manual finalization, cancellation/reprepare and secret project-change boundaries. Ownership and actual no-owner restore6/6 in2files,15.66s. Types, build and lint exit0; lint27warnings/21infos. [Final checks](final-checks.json), [42-file source inventory](source-manifest.json).

Root fresh broader portability/privacy/API/startup regression313/313 in66files,453.99s (wrapper454.45s),exit0. Root types1.87s/lint0.37s/build1.89s exit0; lint27warnings/21infos,0errors. All42 frozen source hashes remained unchanged through these checks. All42 source hashes matched the frozen handoff. Additive0047 alone changes schema; released001–046 are byte-identical. The literal version-gated registry has171 functions and six private forced-RLS tables; arbitrary archive-selected owners are not accepted.

## Failures and review resolution

Earlier coherent regression221PASS/1FAIL in47files380.24s was not a pass: an old test expected a ready100B object to retain1024B forever. Updated fixture proves100B physical hold, original1024B selection,924B remaining and further429 rollback; focused4/4 passed. The earlier HTTP429 on cancelled export was a correct hold until actual worker cleanup, not a limit increase.

Real RED/GREEN checks cover startup rollback/missing config, missing persisted authority, cancel/finalized denial, job-GC lineage, crash after durable append, mapped physical erasure, storage-I/O classification, sealed-before-activation cancellation, download stale chunk/open-stop races and rejected cleanup.

[Actual Grok review](../../reviews/2026-10-14-portability-runtime-grok.md), exit0/189.43s, found two real defects: already shown secret on workspace change and privacy CLI closing pools after unfinished stop. Exact real-browser/real-pool REDs reproduced both; fixed14testsPASS12.50s and final18browserPASS. [Actual AGY/Claude review](../../reviews/2026-10-14-portability-runtime-agy.md), exit0/151.97s, made a false premature-COMMIT assumption. Root independently verified BEGIN→callback→COMMIT/catchROLLBACK and other dispositions. [Item-by-item resolution and scope exclusions](../../reviews/2026-10-14-portability-runtime-resolution.md). Neither review grants whole-project approval.

WebKit initially failed all six cases due missing host fontconfig: visible original inline labels/anchors had0px height. Official complex-text setting alone did not fix it; existing private fonts/config/cache restored17px. Product CSS workaround was reverted and exact assertions retained. Final all3 browsers passed. Operator CLI Grok author saved its files then stalled and was stopped in its owned group (exit-15/330.35s); only real CLI RED/GREEN4/4PASS1.80s verifies that implementation.

## Limits and cleanup

Selfhost-only acceptance uses real PostgreSQL, ownedTLS/CA and a trusted fixture connector checking public-address pins before routing to owned loopback. It is not live public DNS, production deployment, SMTP/S3 recovery or customer acceptance. Free quota48, onboarding49, full final backend/mobile/load/PITR/CLI evaluation remain sequential tasks. Staff invitation accept/reissue API/UI is part of15, not fabricated by imported intent rows. Personal CLI profiles remain engineering-only; owner configures app authorization later; payments remain deferred.

No matching active owned helper process remains and final fixtures ended normally. A possible early disposable DB/private path from failed dashboard startup cannot be uniquely identified because its name was not retained; no unknown or foreign resource was deleted. Deployment and restore rehearsal of new persistent transfer-journal mounts/pins remains17. The scoped diagnostic limit is abort-error attribution when heartbeat and reconciliation fail together; either failure prevents completion.
