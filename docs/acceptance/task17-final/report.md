# Final local project acceptance

Free self-hosted and Free SaaS implementation has passed integrated local acceptance on source commit `a939efd976036664831be0bdd734783318b083eb`, migrations001–0052. Paid plans/payment integration remain deferred. This is repository delivery and locally verified release preparation; public production publishing and dedicated application CLI authorization remain owner-operated release gates.

## Executed checks

| Check | Result | Scope |
|---|---|---|
| Types, lint, build | PASS | Integrated application and load helpers |
| Full backend |1122/1122 tests,185/185 files;1198.46s | Includes fresh installs, logical restore, actual physical PITR, privacy/transfer replay and forced-generic authority checks |
| Browser matrix |192/192 cases;793.74s | Chromium, Firefox, WebKit; mobile, SaaS signup/email/domain proof, operator fallback, identity races, archives and transfers |
| Real isolated S3 |44/44 tests,3 files;103.64s | Attachments, privacy deletion and ZIP archive publisher |
| Runtime/operations images | Build and smoke PASS | UID1000/private disk scratch; PostgreSQL17 dump/restore and Compose tools |
| Integrated load | Full1800s gate PASS |1000 visitor +50 staff sockets,20 messages/s, one4CPU/8GiB cgroup |

All533 frozen application/test/script/configuration inputs matched after backend and browser completion; their exact hashes are in [source-manifest.json](source-manifest.json). Documentation and acceptance records are maintained separately. S3 and image results are recorded in [checks.json](checks.json). Clean release packaging passed on documentation commit `65bec0f13f6197793e2dcf3badc62ac67b8cbaa4`, with the same frozen application inputs. This evidence-only follow-up does not change application code.

## Integrated load

The [full summary](load-full-summary.json), [frozen source](load-full-source-manifest.json) and [resource limits](load-full-resources.json) record the actual accepted run. All36,000 scheduled messages were acknowledged, delivered and started by the actual pg-boss domain consumer. Staff delivery completed1800/1800 expected observations. ACKp95=82ms, visitor deliveryp95=122ms, staff deliveryp95=167ms; maximum consumer start=3511ms. No committed message was missing or duplicated. API, worker and LISTEN disruptions passed. All1050 sockets restored26,377ms after API SIGKILL, within the unchanged30,000ms bound; final sockets1000/50. Outside explicit faults, the observed minimum was999 visitors/50staff, so this report does not claim uninterrupted1000 visitor connections.

The fixture contains100 workspaces,1,000,000 historical messages and50,000 knowledge chunks. PostgreSQL17, two API processes, worker and generator share one4CPU/8GiB cgroup with network disabled and memory+swap capped. It exercises authenticated published knowledge replacements and a controlled two-second AI provider. It does not measure live inference, SMTP notification consumer, ZIP ingestion, production external services or customer quality. Readonly HTTP failover models a gateway over the same two replicas; it is not evidence of a deployed proxy. Original WebSocket targets remain pinned and independently measured.

Earlier failed180s diagnostics remain explicitly labeled in the diagnostic JSON files. Their latency/recovery criteria were not relaxed. Corrections included set-based privacy proofs (additive0051), cached admission statement plans (additive0052), unchanged-cursor early exit, per-connection periodic authorization, named queries without row-result caching, worker startup imports and operator HTTP fallback. Privacy proof lifetime850ms, SQL bound500ms, authority checks and fault injection remain enforced. A strict180s smoke passed before the full run. Raw private logs contain test connection diagnostics and remain outside release artifacts; public summaries preserve their SHA256 hashes.

## Restore, privacy and release scope

The complete backend runs a real PostgreSQL17 physical drill: `pg_basebackup`, durable WAL archival, timestamp-target recovery/promotion on an independent owned target, an included marker and excluded later marker. Current independent deletion/transfer journals replay before application traffic; deleted visitor/messages do not return and the transfer fence rejects writes. Historical small schema51-fixture timings remain identified as such in checks.json. They are not a production RPO/RTO claim, off-host durability or versioned-S3 recovery proof.

All browser fixture resources recorded for the final matrix closed and were removed. SaaS/self-hosted fixture databases are separate; synthetic admission/assignment resets occur only at scenario boundaries. Real two-API race and quota tests do not use those resets. Identity fixes were reproduced with failing regressions before correction; browser requests retain generation and credential fences.

Two clean generations were byte-identical: `opensitechat-0.1.0-65bec0f13f61.tar.gz`,4,972,304 bytes,1217 archive entries,336 NPM packages; SHA256 `e832ea92fc35d0b9c83d8ef7b80926cc9df293a71100bcea991c8e79aad78d5b`. Local deliverables are in `release/65bec0f13f61/` with `SHA256SUMS`, manifest, SPDX and third-party notices. `sha256sum -c SHA256SUMS` passed. Existing archive and SBOM were both refused without changing bytes.

Release tooling produces a deterministic source/build archive, SPDX2.3 NPM inventory and third-party notices. Existing artifacts are refused, source must be clean for distributable packages, and real environment files, data, profiles, keys, node_modules and recordings are excluded. NPM inventory is not an OS-image SBOM or legal determination. Runtime uses UID1000; new scratch uses private `/var/tmp`. The operations image is a trusted host-Docker helper and is separate from API/worker.

## Independent review and AI evidence

Actual AGY with Claude completed multiple bounded reviews. Verified material findings were fixed; unsupported hypotheses were resolved against source, actual PostgreSQL/Node behavior and regressions. See [delivery resolution](../../reviews/2026-10-14-final-delivery-resolution.md) and subsequent scoped review resolutions in docs/reviews. Review scope and pre-fix hashes remain historical in [review-scope.json](review-scope.json); they are not the final source manifest.

Actual Grok contributed engineering work and completed earlier scoped checks. Its final broad/scoped review attempts timed out without an answer and are **not approval**. This remains a review limitation; repeated empty attempts are not reported as successful reviews. A later [Grok documentation consistency review](../../reviews/2026-10-15-final-report-grok.md) completed in23.51s on2026-10-15 with no concrete contradiction; it covers the supplied report corrections only and does not approve application code. Actual local Codex and Grok each passed one supplied-source structured-answer protocol smoke (7.84s and6.38s), engineering profiles only. These are not broad code review, live app acceptance or customer-quality evidence. The100-case synthetic app harness is explicitly `harness_only` with `quality_gate_passed:false`.

## Owner-deferred production gates

Dedicated server CLI profiles/authorization, live100-question app-quality evaluation, customer pilots, public DNS/TLS/SMTP delivery, production private bucket permissions, independent off-host encrypted journal/backup retention, hosting/subprocessor/legal declarations and public publishing require actual operator configuration/evidence. Existing personal profiles were not deployed and the live-evaluation guard was not bypassed. Paid billing remains deferred until users.

GitHub Actions was disabled during acceptance and re-enabled after final delivery. Repository settings were rechecked on2026-10-15: Actions is enabled. Automatic code pushes/PRs run types/lint/build; heavy database/browser/S3/image checks require explicit manual `full=true`. Documentation-only pushes skip CI; concurrency cancels superseded runs. All acceptance commands in this report ran locally.

Operational references: [configuration/API](../../operations/configuration-api.md), [monitoring/incidents](../../operations/monitoring-incidents.md), [release](../../operations/release.md), [backup/PITR](../../operations/backup.md), [Free SaaS](../../operations/free-saas.md), [installation](../../operations/install.md), [upgrade](../../operations/upgrade.md), [privacy](../../operations/privacy.md), [transfer journal](../../operations/transfer-journal.md).
