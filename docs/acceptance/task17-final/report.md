# Final local project acceptance

Status: final verification in progress. Paid billing, public publishing and production application CLI authorization are deferred by the owner. The implementation targets free self-hosted and free SaaS.

The owner requested that GitHub Actions remain disabled until the project is complete. Repository Actions is disabled and there are no active runs. The updated workflow limits automatic code pushes/PRs to typecheck, lint and build; database, three-engine browser, S3 and image jobs require an explicit manual full run. Documentation-only pushes skip CI. All final acceptance runs occur locally; no remote workflow is dispatched for them.

The final work adds a local check runner, deterministic source/build archive and SPDX2.3 NPM inventory with336observed packages and329collected license files. Archive generation rejects private data/profiles/real environment files and symlinks. Two independent engineering generations were byte-identical; an existing archive was refused without changing its hash. This inventory does not cover image OS packages or make legal license conclusions.

Browser diagnosis reproduced the earlier `AI_CONTEXT_CHANGED` failure before generation. The self-hosted and SaaS test applications had shared a database; the empty-provider SaaS scheduler claimed the self-hosted run. Their disposable databases are now separate. A joint fixture readiness endpoint prevents tests starting before the cloud/website listeners are ready. Playwright uses SIGTERM with15seconds for cleanup. Resource IDs/paths can be recorded before creation; an injected startup failure and a normal browser run verified zero remaining owned databases and removal of recorded private directories. Shared synthetic Owner/site/IP admission state is reset only at explicit browser scenario boundaries; dedicated real two-API admission tests do not use this fixture reset.

The new physical PITR drill runs actual PostgreSQL17 `pg_basebackup`, durable segment archival, timestamp-target recovery and promotion on a separate owned target. It verifies an included marker and excluded later marker, then replays the current independent deletion and transfer journals before any application traffic. Restored visitor/message rows disappear; the post-target transfer fence rejects writes. Local initial measurements: basebackup0.359s, forced archival0.101s, physical recovery0.626s, recovery plus current journal replay1.076s. The final full-suite measurement is recorded separately. These are small local fixture measurements, not production RPO/RTO, off-host durability or S3 versioned recovery. Cold installation/restore tests retain their existing scope.

AGY/Claude completed the final source review; useful findings were fixed and unsupported findings rejected with evidence. Final Grok review exceeded420seconds without a result and is not approval. See the [resolution](../../reviews/2026-10-14-final-delivery-resolution.md). Actual Grok authoring and earlier completed foundation reviews are separately attributed; no model's response substitutes for executed tests.

Final backend/browser/S3/load results and frozen source checks are pending here until the actual commands complete. Application AI readiness/outage/unknown-outcome behavior is covered by the real service and browser tests with synthetic controlled providers. Dedicated live application authorization is intentionally absent. The guarded100-question live app evaluation must not be run with personal profiles; synthetic fixtures do not establish production answer quality or customer pilots.

Operational references: [configuration/API](../../operations/configuration-api.md), [monitoring/incidents](../../operations/monitoring-incidents.md), [release packaging](../../operations/release.md), [backup/PITR](../../operations/backup.md), [free SaaS](../../operations/free-saas.md), [install](../../operations/install.md), [upgrade](../../operations/upgrade.md), [privacy](../../operations/privacy.md), [transfer journal](../../operations/transfer-journal.md).

## Completed server run and browser diagnosis

Full local backend: exit0,1106/1106tests in180files,1181.44seconds. Its524captured input files were unchanged through completion. Its final physical drill measured basebackup0.323s, forced archive0.092s, physical recovery0.583s and recovery plus current independent journals1.041s. Changes after that server run are limited to widget loader/frame and two E2E specification files; no server/domain/adapter/SQL/worker implementation changed. Browser regressions and typecheck/lint/build cover those frontend changes.

The initial full browser run returned179passed/4failed in753.71seconds. The stale text assertion and two real identity races are documented in the [review resolution](../../reviews/2026-10-14-final-delivery-resolution.md). Later partial runs were deliberately stopped with SIGINT on the exact owned Playwright runner:67passed/1failed in260.84s and173passed/1failed in719.79s. They are not accepted full runs. Their recorded fixture cleanup completed; no foreign process/database was stopped. Targeted positive checks after corrections passed12cases per recorded scope. The fresh final189-case matrix remains in progress.

## Completed functional acceptance

The final full browser run exited0:189/189 scenarios in783.71seconds across Chromium, Firefox and WebKit, including mobile, actual TLS-mail/signup/proof, archives/transfers/privacy and both controlled identity races. All524 final captured code/assets/configuration/fixture inputs matched through completion. Fixture cleanup closed and removed every recorded private directory.

The exact final source-built S3 image passed44/44 tests in3files,102.07seconds, including primary-file ZIP publication and real storage deletion. Runtime and operations images built. Network-disabled runtime smoke verified UID1000, TMPDIR=/var/tmp and private0700/0600scratch; operations smoke verified PG17dump/restore and Compose tools. No production services started.

Post-fix types/lint/build passed. Two independent source/build/SPDX engineering archives matched byte-for-byte. Existing SBOM and archive were refused without changing hashes. The archive was4,882,360bytes with1,191entries and336NPM packages. A clean-commit package follows delivery; engineering allow-dirty artifacts are not publication.

Actual Codex CLI0.162.1 completed a one-question supplied-source JSON protocol smoke in7.84seconds. Actual Grok CLI completed the same protocol/source check in6.38seconds/end_turn with a separate private leader. Existing profiles were engineering-only. The100-case synthetic app harness completed with harness_only/quality_gate_passed:false. It does not establish customer quality. Live app evaluation remains unavailable until the owner configures the expressly deferred dedicated profile; no guard was bypassed.

Fresh broad Grok review of17source files/sections exceeded240seconds; structured widget-excerpt review exceeded120seconds. Neither is approval. Completed protocol smokes are not mislabeled as code review. AGY review and real regressions have their separate scopes. Broad final review through Grok remains an explicit review limitation.

The full backend snapshot differs from the final snapshot only in widget loader/frame and the two E2E specs; server/domain/adapter/SQL/worker inputs remain identical. Final browser, focused regressions, types/lint/build and images cover those frontend changes. No second backend full run is claimed.

The fresh30-minute integrated load run remains pending. The checked source must be committed before the runner freezes Git input. This source deliverable is committed/pushed with that remaining acceptance step explicit; CI stays disabled through it.
