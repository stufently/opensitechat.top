# Privacy and restore implementation checkpoint

Date: 2026-10-13. Task14 remains in progress. This checkpoint records implemented privacy and local recovery behavior; it does not certify workspace portability or public cloud release.

Implemented: immediate workspace/visitor/range payload barriers; independent mirrored deletion journals; asynchronous physical/queue cleanup; retention warning and delayed reduction; authenticated privacy administration; widget reset and pending-command cleanup; anonymous AI accounting without deleted payload; private shared portability spool; trusted local restore replay and fresh resume proof. Legacy installations preserve their original Compose file and custom environment through a managed private override. Server CLI authorization remains separately configured by the owner; existing personal profiles are used for engineering checks only.

Fresh checks on the integrated source:

| Check | Result |
| --- | --- |
| Full backend, `pnpm test` | 768/768 tests, 113/113 files; 672.29s |
| `pnpm typecheck` | Exit0 |
| `pnpm lint` | Exit0; 5 warnings, 20 informational diagnostics |
| `pnpm build` | Exit0 |

The backend run started at05:10:39UTC. Its original command included filters after a double dash; the installed CLI treated them as options and ran the full suite. The counts above describe the actual full run. The source manifest was captured during that run and verified unchanged afterward; it is not represented as a pre-run capture.

Native Grok produced two real failing WebSocket reproductions using BetterAuth and PostgreSQL, then a correction with16 focused/related passing checks and an independent scoped review with no blockers. Authentication now publishes the actor and its admission timestamp together after credential/lease checks. An already authenticated member may queue one validated conversation subscription while the preceding subscription finishes; overflow and unauthorized concurrency still close1008. The50-subscription cap and850ms proof age plus50ms sweep remain unchanged. The integrated full suite includes four new race/control tests.

An earlier browser run passed36/36 privacy/identity scenarios across Chromium, Firefox and WebKit. Its widget/dashboard fixture hashes still match this checkpoint. That run predates the final backend WebSocket correction; a fresh full browser matrix remains part of final acceptance. Earlier AGY/Claude reviews covered limited backend/widget/legacy deployment scopes. They do not amount to a review of the complete remaining feature set.

Remaining implementation: container wrappers must expose source-installation and journal paths and support trusted resume; validated ZIP export publication/download/provenance; dry-run and atomic import; project-scoped transfer authority and source disable. The prepared archive/quota drafts are not wired into the production app and are not counted as complete. Subsequent Tasks15–16 implement Free quotas and verified cloud onboarding. Task17 still requires final checks and documentation; live server authorization, deployment policy, real quality labels, external delivery/PITR and pilots need actual owner environments and evidence.

Paid subscriptions, checkout and payment integration remain deferred by the owner. No public deployment or release is certified here.
