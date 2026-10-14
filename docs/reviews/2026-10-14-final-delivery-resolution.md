# Final delivery review resolution

AGY used actual local `agy --model claude-sonnet-4-6` with the supplied source packet, exited0 after108.11s and returned a completed16,333-byte review. See the [review](2026-10-14-final-delivery-agy.md) and [source scope/result metadata](../acceptance/task17-final/review-scope.json). It reviewed14 source files or explicitly selected browser-fixture sections. This is a review of delivery/lifecycle seams; earlier foundation reviews retain their recorded scopes.

Actual Grok was invoked sequentially for the same supplied85,736-byte source packet, one turn, no tools/Git/delegation. It exceeded the420second bound and was terminated; no completed result exists. This is not counted as approval. Earlier Task15 completed Grok reviews remain foundation evidence; Task16 timeouts and this timeout are explicitly separate. Grok's additional PITR authoring attempt exhausted16turns after208.54s without producing a file. Root implemented and actually ran the drill. No personal CLI credentials were installed as server authorization.

| Finding | Resolution |
| --- | --- |
| Task-specific S3 evidence fallback | Accepted. Default evidence now gets a unique private `/var/tmp/osc-s3-evidence-*` directory. Explicit caller paths remain supported. Default fixture image matches the locally source-built test image. Cleanup checks its exact owned label and retains files if removal fails. |
| Internal `pg.Pool.ended` guard | Accepted. Fixture-owned setup pools use an explicit WeakMap of close promises; normal and error cleanup share the same close operation. |
| `approvalCurrent(settings:any)` | Added an explicit settings interface. No inference/approval behavior changed: absent/stale approval continues to fail closed. Adding error logs or making malformed approval permissive would not improve that boundary. |
| SBOM overwrite | Accepted. Generation refuses existing output before copying notices and uses exclusive creation. Existing release archives/manifest/checksums already refuse overwrite. |
| Allegedly nonexistent Go/action versions | Rejected. Source-image compilation actually succeeded. Action release pages and peeled Git refs were verified before pinning. The reviewer relied on stale release recollection and also withdrew several related claims in its own text. Immutable pins remain. |
| Symlink rejection / stage collisions / PITR ordering / optional browser executable paths | The reviewer withdrew these hypotheses after reading the supplied code. Unique private staging, regular-file/symlink checks, exact target markers and actual recovered gate/deletion assertions remain. |

Post-review checks and the final source inventory are recorded in the final acceptance report. A timeout or a speculative self-withdrawn issue is never reported as a successful review or a fixed security flaw.

## Browser identity races found by the complete local matrix

The first full matrix returned179passed/4failed: three engines found the same stale privacy-copy assertion, and WebKit lost identified history after reload. Corrected the retention assertion to the complete current paragraph including its archive link, and asserted that the main-page link points to `/portability`; no product copy or warning semantics were weakened.

Real trace evidence showed an old CSAT request401after identify committed, then a peer anonymous renewal replaced the shared identified session. Added a controlled real-HTTP/BroadcastChannel regression: RED failed at peer history; loader changes passed3/3engines. Shared committed storage wins over an in-flight renewal or delayed broadcast, and repeated same-token adoption preserves the current session.

A subsequent full run exposed the initiator's related race: an old ordinary request401cleared its credential while its successful identify response was still in flight. A second controlled real-HTTP regression returned `ROTATION_DISCARDED` before the fix. The frame now waits for the exact current token/generation's bounded rotation before processing ordinary401responses, then rechecks the current token. Identify/reset own401are handled directly; external invalidation still clears identity; the rotation aborts after15seconds and releases its waiters in `finally`. Success, peer renewal, initiator401and delayed-adoption cases passed12/12in Chromium/Firefox/WebKit.

[AGY loader review](2026-10-14-widget-renewal-agy.md) completed46.64s/exit0, [AGY bounded-rotation review](2026-10-14-widget-rotation-agy.md) completed39.58s/exit0. The claimed stuck reset spinner is false: the successful `.then` calls `clearIdentity()`, which clears `resetGate` and `resetPending` before installing the new token. The subsequent contact/email actions are actually exercised. Added a defensive nonempty-request-token condition to the401hold; no missing-token request needs that hold.

A new actual Grok review of the24,475-byte widget packet used `--verbatim --tools '' --disable-web-search`, one turn. It exceeded300seconds without a result; again not approval. No further repeat loop is used. Exact full-browser failures, intentionally interrupted partial attempts and final completed results remain separately reported.
