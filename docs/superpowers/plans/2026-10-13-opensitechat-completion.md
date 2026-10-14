# OpenSiteChat completion plan

> **For agentic workers:** Use superpowers:executing-plans with the established one-implementer lease and the owner's local Grok delegation preference. Maintain the existing original-plan ledger. Execute sequentially; do not redispatch completed foundations.

**Goal:** Complete the remaining free self-hosted and free cloud product implementation, operational documentation and measurable acceptance.

**Architecture:** Preserve the existing modular API/worker, role-separated PostgreSQL transactions, privacy journal, ports, React dashboard and Preact widget. Extend committed schema using new numbered migrations, never change released migration checksums.

**Tech Stack:** Existing TypeScript/Node24/Fastify/React/PostgreSQL17 stack and pinned dependencies.

**Authority:** [Implementation spec](../specs/2026-10-11-opensitechat-implementation.md), [product spec](../specs/2026-10-11-opensitechat-design.md), [original plan](2026-10-11-opensitechat-implementation.md), and subsequent owner decisions recorded in the ledger. The owner has delegated decisions and revoked the checkpoint stop. Paid billing remains deferred. Personal Codex/Grok profiles remain engineering-only; application authorization is separate owner configuration.

## Baseline and execution rules

Base3841226: full backend871/871 in126files,645.59s; types/lint/build exit0; frozen379-file runtime inventory verified unchanged. Preserve this evidence and the earlier failures/corrections. Current master delivery is explicitly authorized by AGENTS.md: verified task-owned commits and ordinary push, no force. Use private `/var/tmp` scratch and TMPDIR everywhere. Keep one source/PG/build/browser/native-CLI implementer at a time, and terminate only owned processes.

For each unit: write meaningful behavior tests, observe failure, implement, inspect output and pass focused regression checks; update ledger and docs, commit/push the verified deliverable, proceed immediately. Reserve the complete backend/browser/load runs for completed integration or new broad regressions. Keep native prompts bounded and public-source-only. Review findings must be verified; empty/timeout/turn-exhausted responses are not approval.

## 14A — Complete import core

- [x] Add0045-portability-import.sql and version-gated private capability/ownership manifest updates.
- [x] Admit only the exact validated archive into an empty authorized destination; preserve destination Owner, trusted source pins, idempotency and immutable requested-hash binding.
- [x] Persist22-family idmaps/staging; canonical projections and all FK/count/hash checks; bounded actual blob writers and rollback/cleanup receipts.
- [x] Activate atomically with quota and invitation intent publication, with fresh membership and rechecked source authority.
- [x] Verify interrupted import invisibility/resumption, cancellation, stale fences, corrupt data, actual deletion-journal replay and old-message non-resurrection.
- [x] Verify real22-family self-host roundtrip with a genuinely stopped test-owned source and independent mirrored journal. This is the core workspace/process harness; production cross-installation authority remains14B. SaaS admission remains unavailable until14D/15; never use a Noop quota to represent production acceptance.

## 14B — Production transfer authority

- [x] Add0046 transfer capabilities if required; ordinary exports and project transfers are distinct operations.
- [x] Hold a project-scoped source write fence BEFORE snapshot, through destination verification/activation; other projects continue. No automatic source erasure.
- [x] Provide production local trusted-source authority and explicit remote enrollment using HTTPS, narrow short-lived artifact-bound credentials, DNS/redirect/address restrictions and encrypted destination configuration.
- [x] Verify actual source journal origin/ledger/head and exact target/artifact binding; missing or changed authority fails closed.
- [x] Fresh source Owner MFA finalizes source disable after verified target import and fresh replay. Operator confirmation is not a fabricated cryptographic remote proof.
- [x] Verify crashes/replay/rollback, cross-project denial and independent-journal durability.

## 14C — Wire portability for operators

Delivered additive0047 for lifecycle/runtime capabilities. Free quota starts0048; the owner-requested reboot checkpoint freezes it. Remaining Task15 schema uses0049; onboarding0050. Released001–048 stay immutable after checkpoint delivery. Runtime settlement keeps original selected cap and actual physical hold distinct; Task15 must preserve exact replay/unknown-writer accounting.

- [x] Connect actual service composition and worker lifecycle with the correct pools/quota/source-authority ports; stop retains unresolved writers and owned promises.
- [x] Add authenticated streaming upload/export/download/dry-run/import/status/cancel endpoints with schemas, permission/idempotency/size/deletion/reauth rules.
- [x] Add EN/RU archive and transfer dashboard flows with progress, validation results and meaningful actions.
- [x] Provide completed-import source replay recovery before source finalization: a new source-workspace deletion intent requires actual mapped target replay and a refreshed receipt; stale activation receipts fail closed. Unrelated workspace journal growth does not invalidate finalization.
- [x] Verify actual HTTP and browser upload→dry-run→import→data visibility, streaming aborts, authorization and private-archive cleanup.

## 15 — Free cloud policy

Complete after the owner resumed work. Additive0049 delivered with trusted Free quotas, cleanup, staff hardening, real22-family transfer,179-owner cold/no-owner restore, actualGrok/AGYreviews and whole1052/1052backend plus18/18three-engine browser checks. [Evidence](../../acceptance/task15-free-quota-completion/report.md).001–048 remain immutable; onboarding follows in0050.

- [x] Integrate and renumber the existing private draft into0048 and finish remaining schema in0049 only after reviewing/fixing immutable requested-hash replay and actual import seams.
- [x] Enforce trusted server-mode policy atomically:1site,2staff including Owner/pending invites,500UTC-month conversations,500MiB live/reserved files,50retained sources,8000retained chunks,90-day retention with existing notice flow. Self-hosted has no licensing quotas.
- [x] Integrate conversation create/reopen/idempotency, site/member/invite, real staff invite/accept/reissue API/UI including expired-seat admission, attachment and KB allocation/cleanup, import reservations and activation. Client flags cannot establish authority or change mode.
- [x] Add usage API/UI and80%/100% warnings, quota fallback and14-day administrative reduction notice.
- [x] Verify boundary/concurrent501st, UTC rollover and grace, lock order, reservation replay/unknown writers/actual cleanup and real SaaS→selfhost→SaaS22-family roundtrip.

## 16 — Free cloud onboarding and abuse

Implemented and locally verified; [evidence](../../acceptance/task16-free-saas/report.md). Full1104-test run plus separately reported added email-expiry test,24browser cases and44realS3 cases. Final Grok review is still a Task17 gate; Task16 review timeouts are not counted as completed reviews.

- [x] Review/fix private draft and renumber to0050: tenant-bound maintenance, workspace-first lock order, verified global email before provisioning, pending/active gate separate from privacy lifecycle.
- [x] Implement DNS/file proof adapters through safe network primitives; exact origin, one-use30-minute challenge, fresh Admin and atomic activation/revoke.
- [x] Apply gate checks to all visitor bootstrap/config/HTTP/realtime/message paths; revocation closes access immediately.
- [x] Use validated trusted-proxy resolution and shared two-API HMAC-IP rate counters with24-hour metadata TTL; sessions30/10min/IP/site, conversations10/hour/IP/site and3/hour/visitor, site60/min, messages20/min/session burst5.
- [x] Complete signup→site→proof→snippet→test EN/RU UI and deployment configuration, including actual S3 paths. Application AI stays unavailable without its separately configured server profile.
- [x] Verify spoofed XFF, abuse before quota consumption, no raw-IP retention, owner isolation, email/proof expiry/replay, two-API concurrency and browser onboarding.

## 17 — Final project acceptance

- [x] Complete CI/release jobs, environmental schema, OpenAPI coverage, monitoring/incident response, install/upgrade/privacy/API/AI/cloud documentation, license/notice/SBOM.
- [x] Run final types/lint/build, full backend, browser/mobile matrix and source-hash verification. AI-outage readiness and real recovery must remain usable.
- [x] Rerun the30-minute4CPU/8GiB load gate after integration; preserve raw measurements, failures, crashes, socket recovery and resource values.
- [x] Rehearse installation/backup/restore and actual local PITR/WAL recovery; report measured RPO/RTO, not assumed objectives.
- [x] Run all permitted real local-CLI engineering evaluations and label dataset/provider/ground-truth limits accurately. Synthetic scores are not production quality or customer pilots.
- [x] Complete available independent AGY/Claude reviews, verify and correct material findings and rerun checks. Actual final Grok review attempts timed out; no approval is claimed. This external review limitation is retained in the final report.
- [ ] Prepare public release artifacts and explicit release gates. Existing personal profiles cannot be deployed as server credentials. Real customer pilots, legal-entity/hosting/subprocessor claims and live delivery require actual evidence; never invent them. Public publishing authorization remains separate from repository delivery.

All implementation decisions and scope rulings belong in the existing durable ledger. Any necessary refinements preserve the owner's free-first and privacy requirements. Completion means tested behavior and evidence, not checked boxes or the presence of a draft file.

Integrated functional acceptance completed on a939efd:1122 backend tests,192 browser cases,44 real S3 cases and full1800s load gate PASS. All533 frozen inputs matched. Physical PostgreSQL17 recovery and journal replay passed; local fixture timings are not production RPO/RTO. Release packaging/CI finalization are recorded in the [final report](../../acceptance/task17-final/report.md). Dedicated app authorization, live quality/pilots, public publishing and production infrastructure remain expressly owner-deferred.
