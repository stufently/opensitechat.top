# Free quota completion — review disposition

AGY/Claude completed its bounded review. Grok's first broad review timed out after180.97s with no completed output; its one smaller SQL review completed exit0 in287.68s. Native Grok did author the operator budget integration and the chained transfer test helper; authorship is not independent approval.

- AGY P1-A: rejected. Both workspace and global budgets count physical holds, including completed artifacts and unknown writers, until actual settlement/deletion. Removing completed holds would violate the required1GiB workspace bound. The existing idempotency return precedes new-admission checks. Actual exact-cap/retry and chained transfer tests pass.
- AGY P1-B: rejected. The quoted trigger checks the quota before inserting/incrementing the counter. Ordinary conversation creation omits `created_at` and uses PostgreSQL's `DEFAULT now()` (`packages/domain/src/conversations/service.ts`). HTTP commands do not accept a client creation timestamp. Validated imports must preserve originalUTC timestamps/months; rewriting them to the target's current month would violate portability. Actual concurrent500/501, no-refund and chained original-month tests pass.
- AGY P2-A: rejected. The remedy is already implemented: `IF (u->>k)::numeric+delta>cap` after the membership branch. The workspace lock serializes admissions; the snapshot reads the old membership and the explicitdelta represents activation. Actual fresh-role/invitation/expired-seat tests cover this behavior.
- AGY P2-B: accepted as a small UI improvement. Password fields now have distinct React-generated id/name and a per-source autocomplete section. FormData uses the exact fieldname; the form resets before await. No password enters React state, mutation caches or browser storage. Browser revalidation is pending.

No quota, history, privilege, foreign-key or physical-cleanup guarantee was weakened to accommodate review hypotheses.

## Grok SQL findings

1. Confirmed by actual sealed/leased22-family import: ordinary scoped tenant INSERT was permitted while the privileged import's quota exclusion was active. Fixed with an invoker-context trigger: ordinary runtime roles cannot write resource rows in importing workspaces; fixed SECURITY DEFINER materialization remains authorized. Its workspace UPDATE lock precedes transfer SHARE locks and closes the activation/lifecycle race. No client-controlled context flag is trusted. Actual RED1/1 before code.
2. Rejected: import quota commit follows physical materialization/activation in the same transaction and is verified by `portability_import_quota_committed` plus the deferred completion guard. Forged/missing commit cases roll back business rows; adding completed dimensions to live counters would charge twice. Existing actual materializer tests pass.
3. Confirmed in part: already-counted resolved conversations were denied immediately at500. The specification says reopen does not count anew and service continues for seven days after quota exhaustion. Added authoritative monthly exhaustion timestamp, same-dialog reopening within the window, expiry enforcement for public messages, and retained private notes/canonical replay. Previous-month deadlines do not apply after UTC reset. Actual RED2/2 before code (reopen quota failure and missing exhaustion field). Original creation month is preserved for imports.
4. Rejected: a nonzero import with an original null requested hash cannot reach the hypothesized completed state through production capabilities. `portability_import_admit` and staging require initialArchiveHash to equal the already validated nonnull job archive hash. Upload/export original-null retry remains supported and covered by actual reserve/bind tests. No import authority check was weakened.

Native Grok authored these49/restore corrections (exit0,92.25s,sixturns). Root added the workspace lock/order refinement and verifies the result on real PostgreSQL. Function baseline178 is preserved;49 adds one invoker guard, so the final literal registry is179. Final combined checks and post-fix review are pending.

## Post-fix verification

Actual six-file39/39PGPASS44.91s covers the updated guard, same-project transfer, materializer, seven-day expiry/currentUTC reset, literal179function ownership and real cold/no-owner restore. Typecheck exit0. AGY/Claude post-fix review exit0/41.29s found no blocking defects.

- Post-fix finding1: intentional one-time upgrade fallback. When older anonymous counters say500+ and too few physical conversations survive to recover the original threshold timestamp,49 starts the unknown window at migration time. Future counts retain their first authoritative exhaustion timestamp; deletion never resets it. This is documented rather than requesting another owner decision.
- Post-fix finding5: registry `securityDefiner:false` is actively verified against `pg_proc.prosecdef`. Ownership remains osc_privacy while invocation context stays the caller; owner restoration does not change SECURITY INVOKER. Actual179-function/no-owner restore verifies this combination.

Full backend/browser/build/lint and final hash freeze remain pending. No whole-project acceptance or public rollout claimed.

## Whole-backend regression closure

First whole172-file run:1044/1051PASS,7FAIL,888.56s. Five obsolete blanket-SaaS refusals updated to real bounded Free admission/preview/export/import checks, with existing security/rollback negative cases preserved. Native Grok wrote allfivefiles (236.17s,24turn limit,exit1); final completion was not claimed from that exit. Root fixed one missing import. ActualfiveSaaS cases now pass across initial4/5+finalexport1/1. Membership expiry fixture now uses a fresh distinct invitee and explicitly verifies wrong-email/accepted-repeat/active-member duplicate denial; targetedPASS.

The actual webhook lifecycle failure left a prior retry queued after permanent workspace revocation. Additive49 now marks queued/expired deliveries suppressed without exposing payload; a live physical lease is retained and started journal becomesUNKNOWN/TIMEOUT only after expiry. Temporary importing lifecycle remains queued. Actual4/4PG boundary cases pass.

AGY/Claude reviewed this small prelude,exit0/24.89s. Its first race hypothesis is rejected: existing claimers and prelude serialize on the workspace UPDATE lock, and PostgreSQL UPDATE rechecks qualifying row predicates after row locking. Explicit bounded delivery `FOR UPDATE SKIP LOCKED` additionally documents and enforces the intended selection. Its third latency observation is addressed: at most16workspaces and100deliveries per workspace per call, rather than an unbounded per-workspace update. Metadata locks remain inside the short claim transaction, never across external sending. No second public function, privilege grant or function-owner count change was introduced.

The final whole regression and browser checks still follow these corrections. No hidden assertion relaxation, inactive-workspace sending, premature lease release, unknown-send claim, paid implementation or public deploy.

Final wholebackend1052/1052PASS172files1150.81s on a freshownedsharedtestDB; priorchecksum-mismatch run stoppedexit130/819.71s and doesnotcount. Finalbrowser18/18PASS3enginesENRU63.28s; types/lint/buildexit0,27warnings20infos.38sourcehashesunchanged;001–048immutable. See acceptance/task15-free-quota-completion/report.md for exactscope and sequencing.
