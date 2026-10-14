# Task16 — free SaaS onboarding and abuse admission

Implemented and locally verified on master, following Task15. Additive migration `0050-saas-onboarding.sql`; migrations001–049 are byte-identical to the preceding committed versions. Paid features remain deferred.

Global verified email precedes SaaS provisioning. A private pending origin gate is separate from the active workspace/privacy lifecycle. DNS/file challenges bind workspace, site, origin, issuer and thirty-minute TTL; confirmation consumes them once, rechecks real cookie/MFA authorization after network I/O and uses a fresh membership/global-email SQL check. Password schemas and handlers agree. Origin revocation closes current visitor access; bootstrap/config/conversation/realtime credentials and cached visitor assertions read database authority.

Trusted socket/proxy CIDR resolution and HMAC-only PostgreSQL counters work across API instances. Successful canonical replay precedes admission; admission precedes quotas and business changes in the same workspace-first transaction. Message attempt identifiers bind the conversation as well as the original command. Quota/domain failures roll back admission changes. Tenant-bound maintenance removes expired metadata in bounded batches; privacy deletion clears domain/admission references before existing foreign-key deletion paths. The literal ownership/restore catalog now contains188 privacy functions.

The EN/RU UI covers signup, actual verified-TLS email, workspace creation, authenticator enrollment, site/proof instructions, snippet, opening the website and revocation. Passwords do not enter component state, mutation caches or durable browser storage. Explicit unique labels cover proof/origin fields. The website test button opens the website and does not fabricate installation success. Self-hosted setup remains available without compulsory SaaS email/domain onboarding.

## Verification

- Full backend: **1104/1104**, all179files, exit0,828.26seconds. First run1102/1104 failed only two positive22-family SaaS return fixtures lacking actual verified global accounts; those fixtures were corrected without relaxing production guards. Their real roundtrip plus unverified-account/two-API regressions then passed10/10.
- After the full run, only one new expired-email/replay test was added. The entire onboarding API file passed **4/4**,6.54seconds; production inputs remained unchanged. This delta is reported separately rather than claiming a new full1105-test run.
- Final EN/RU Chromium/Firefox/WebKit matrix: **24/24**,75.8seconds (onboarding, quotas/invitations, knowledge and portability).
- Actual isolated MinIO: **44/44** across three attachment/export/privacy files,85.25seconds; digest pinned in checks. The container and its private credentials/data were removed. Primary attachment bytes use S3; archive random-access staging stays in the designed private local ZIP spool.
- Types/lint/build: exit0,1.60/0.45/1.43seconds.539 captured inputs matched the full-run snapshot before final checks; the subsequently added email test is explicitly listed in the source manifest. No runtime changes followed the full test run.

[Exact commands/results](checks.json) and [source hashes](source-manifest.json) accompany this report. Test assertions were preserved; browser selector mistakes were corrected using actual labels. A real textarea label issue and conditional-field accessibility were corrected in the product.

## Independent review and boundaries

Actual AGY/Claude source review completed exit0/131.06seconds. Its session-UUID rate bypass hypothesis is contradicted by the same IP/site rolling counter and actual two-API tests; other claimed current-code blockers were withdrawn by the reviewer. See [raw review](../../reviews/2026-10-14-saas-onboarding-agy.md) and [resolution](../../reviews/2026-10-14-saas-onboarding-resolution.md).

Actual Grok authored substantial implementation units. Its source-review attempts timed out at300.92 and120.72seconds and are not counted as completed reviews. Final project-wide Grok/AGY review remains part of Task17.

These are local checks, not live email deliverability, external hosting, customer pilots, physical iOS or configured application AI authentication. Existing personal CLI profiles were used only for engineering. [Operator setup](../../operations/free-saas.md) describes real SMTP/DNS/storage/profile prerequisites. Task17 CI/release artifacts, final browser/mobile checks, fresh30-minute load gate and measured WAL/PITR recovery continue sequentially; no public deployment/tag is inferred.
