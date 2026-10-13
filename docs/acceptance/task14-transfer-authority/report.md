# Task14B — Project transfer authority

Production-capable transfer adapters and additive migration0046 are implemented. Operator API, dashboard, startup/restore replay composition and worker coordination remain14C. This is a tested implementation checkpoint, not a public release or complete project acceptance.

## Behavior

- Fence the exact source workspace before capture; other workspaces keep accepting writes. Gate readiness requires actual writer drain and independent mirrored durable evidence. Expired or unknown remote writers remain unresolved.
- Bind a new transfer export to its gate before snapshot. Ordinary exports cannot be relabeled. Verified source artifact/object/hash provenance survives job and temporary ZIP cleanup.
- Local authority verifies the source DB, independent gate journal and complete source deletion history, returning only its workspace records. Relevant changes require fresh replay; unrelated workspace appends do not invalidate the transfer.
- Remote authority uses an explicitly enrolled HTTPS source and credential bound to source workspace/gate/artifact/object/hash/target. Credentials expire within24h, are HMAC-protected on source and KEK-encrypted on destination. Private/mixed DNS answers and redirects are rejected; TLS and bounded NDJSON terminal digest are checked.
- Fresh authoritative Owner MFA permits finalization. Local completion checks the actual core45 target activation receipt; remote completion is explicit owner_attested_remote after observing target success, not cryptographic target read-back. Source data remains, workspace lifecycle becomes transferred, ordinary access closes. Separate freshOwner privacy cleanup is available.
- Existing target enrollment can renew credentials while an actual import is hidden. The immutable proof and URL remain fixed. Enrollment is Owner-only; target Admin import rights remain unchanged.

## Verification

Helper fresh combined regression:76/76 tests in25files,167.50s, exit0. Separate actual no-owner dump/restore and capability checks:6/6,14.75s. TLS/streams/drain/credential renewal:9/9,19.22s. Types, whole-repository Biome and build exit0. Root fresh broader portability/privacy regression:269/269 in56files,374.30s (wrapper374.75s), exit0. Root types/lint/build exit0; Biome reports29warnings and21infos. [Final checks](final-checks.json).

All38 helper-frozen source hashes matched Root inspection; the final39-file inventory includes one corrected existing publication fixture. All39 hashes remained unchanged through Root verification; released001–045 remain unchanged. The literal version-gated restore registry contains149functions, including32new entries:26SECURITY DEFINER and6SECURITY INVOKER. Three new private FORCE-RLS tables have fixed trusted owners. No archive-selected names are re-owned. [Source inventory](source-manifest.json).

Actual selfhost roundtrips use22nonempty entity families, physical ZIP/upload/validation/activation and independent journals. Remote tests exercise real TLS with an owned loopback listener, fixture CA and connector asserting the public IP pin before routing to loopback. They do not claim live DNS/deployment or real SaaS quota admission.

Root first broader run passed265/269, failing4 old publication tests. Root corrected the private table/object projection while preserving the legacy11-key ordinary proof, expected42501 on a changed unauthorized gate, and replaced manual Root privacy-job inserts with actual PrivacyService admission and independently mirrored journal. Focused7/7 then full269/269 passed. No runtime source changed after reviews.

Meaningful REDs and corrections include source-write/background admission, privacy compatibility, acknowledged journal loss, source-history replay, ordinary-export relabeling, freshMFA/factor rotation, importing credential renewal, malformed/truncated streams and restore manifest flags. Fixed SQL auth digest encoding and exact timestamp comparison preserve scope and fail-closed behavior. The first HTTPS fixture failures were Node lookup-options handling and an assertion expecting a later size rejection; production rejects oversized Content-Length earlier at headers.

Both substantive bounded independent reviews had no confirmed blockers in their stated scopes; [review disposition](../../reviews/2026-10-13-transfer-authority-resolution.md) preserves exclusions and resolves the membership assumption against actual code and tests.

## Remaining work

14C must compose the cookie/operator API, worker/coordinator and EN/RU dashboard, persist/recover enrollment selection, replay the independent gate journal before traffic after startup/restore, implement durable Owner cancellation and actual completed-import source-deletion replay recovery. Stale target receipts currently return REPLAY_REQUIRED and leave source fenced. No fake completion/replay is accepted. Issued secrets belong outside ZIP, URLs, logs and browser storage.

Free SaaS quotas/onboarding and final backend/browser/mobile/load/PITR/engineering-CLI acceptance remain subsequent tasks. Paid functionality is deferred; personal CLI profiles remain engineering-only. No public deployment, release tag or customer-pilot acceptance is implied.
