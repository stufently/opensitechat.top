# Task 06 read-only review

Reviewed task-06-brief.md, task-06-report.md, normative implementation spec identity/permissions/email/contact sections, identity domain, migration0009, dedicated registrar, app/frontend integration, widget loader/frame, and identity E2E. This is a snapshot review before controller fixes. No repository implementation edits, database mutations, test-fixture writes, external email, commits, or process changes were performed. Only this authorized review artifact was written.

## Findings requiring fixes

1. **P2: another already-open tab overwrites the newly identified persisted session.** `apps/widget/src/loader/index.ts:119-120` writes the rotated token then broadcasts invalidation. Receiving tabs call `invalidate()` (`:83-94`), delete the same shared session key, create an anonymous session, and persist it. Repro: open A and B with the same old token; identify on A; reload A after B handles the broadcast. A now loads anonymous identity and loses its identified history. A read-only Node VM simulation of the actual loader confirmed stored token changes from `new-identified` to `fresh-anonymous`. The E2E opens B only after identification and therefore misses this sequence. Preserve/adopt the rotated session appropriately, or make clearing conditional on the token being invalidated.

2. **P2: nonce replay protection expires before assertion acceptance ends.** `packages/domain/src/identity/assertions.ts:32,45` accepts assertions through the full second whose integer time equals `exp+30`. `packages/domain/src/identity/visitor.ts:147,151` removes nonce rows immediately after the exact timestamp `exp+30`. At `exp+30.75`, an already consumed nonce is pruned while the same assertion remains valid, permitting replay from another current visitor. Executing the actual assertion validator in a read-only Node VM confirmed acceptance at that time. Align nonce retention with every accepted instant, preferably using consistent time semantics. No new or applied migration edit is needed.

3. **P2: inconsistent site/visitor lock order can deadlock reset against identify.** `visitor.ts:130,136` acquires site FOR UPDATE before visitor. Reset acquires visitor at `:234`, then inserts a visitor at `:245`; the FK to sites (`packages/db/migrations/0004-conversations.sql:1`) requires KEY SHARE on the site. Interleaving: reset holds visitor; identify holds site and waits visitor; reset insert waits site. PostgreSQL must abort one transaction, surfaced as 500 because no deadlock retry exists. Source-established locking defect; no mutation-based reproduction was run. A consistent order or FOR NO KEY UPDATE site serialization can address it.

4. **P2: signing-key rotation ignores workspace deletion barrier.** `visitor.ts:94-102` checks current membership and active site but not workspace lifecycle. An active cached member can rotate and receive a new signing secret after its workspace becomes deleting, while contact methods and visitor operations correctly reject that state. Add the workspace barrier check and cover it with a targeted integration case.

## Full-task acceptance gaps outside backend dispatch

- A separate history policy is returned but `apps/widget/src/frame/main.tsx:230-233` silently clears/switches history. The normative spec requires UI that explains the anonymous conversation remains separate and offers beginning an identified conversation.
- Storage failure is silently caught by `loader/index.ts:30-43`; tab-memory operation works but the required honest warning about lost persistence is absent.
- Public host APIs exist for contact/email/reset; localized visitor controls/contact verification UI are not present in the frame. These were explicitly controller-owned in the report.
- WebKit with blocked storage remains unverified. Reported Chromium success cannot close that explicit brief acceptance item.

## Scope assessment

The assigned backend dispatch substantially covers hashing/rotation, assertions/site binding, explicit history policies, optional contacts/verification, single-use purpose-separated continuation, safe scanner-resistant landing, restricted auth projections, and tenant/member fences. The report accurately limits ownership. Reported evidence is 18 real PostgreSQL integration cases plus tsc and targeted Biome; this review did not rerun mutation-producing integration tests.

SMTP production wiring and durable delivery/outbox are explicitly unfinished adapter/notification work, not regressions in this injected backend dispatch. API-token actor/issuer/scopes/audit support belongs to task 13; member endpoints revalidate current membership and record membership IDs, and do not currently expose a token path. Do not claim full normative token-actor acceptance until that integration exists. Migration0009 has already been applied and must remain immutable.
