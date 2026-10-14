# Task16 review resolution

The new scope implements free SaaS onboarding, verified-origin admission and shared abuse counters. Paid plans and billing remain deferred.

AGY/Claude completed its real source review. Its claimed session retry bypass is rejected: each new random attempt still checks the same site/HMAC-IP subject and rolling 600-second hit window. An attempt UUID is a deduplication key, not a fresh allowance. The real two-API test admits thirty sessions, rejects subsequent new attempts, ignores spoofed forwarded addresses, and retains exactly thirty session rows. Returning to normal admission after `Retry-After` is required behavior, not a bypass. Binding session attempts to an IP-only accepted key would instead risk admitting repeated new sessions through the deduplication path.

The reviewer explicitly withdrew its other current-code race, scope, gate, RLS and replay hypotheses. A suggestion concerning several simultaneous token-bucket scopes does not apply: the closed action union has only one bucket scope, `message_session`. Workspace-first locking serializes maintenance and admission. Visitor privacy cleanup intentionally removes that visitor's identifiers across the workspace, while sibling counters remain intact.

Aligned the domain route handler types and password helper with their required password schemas. Browser verification independently exposed a textarea label issue; the proof token now uses a separate explicit label and unique field ID. Conditional origin inputs also use explicit labels. Passwords remain outside React state, mutation caches and durable browser storage.

Actual Grok authored the IP resolver, admission SQL/domain service, global provisioning gate, domain challenge core, safe network adapter, API onboarding routes, and EN/RU components, followed by Root verification and corrections. Its broad source review timed out at 300.92 seconds; the one smaller rate-review attempt timed out at 120.72 seconds. Neither timeout is counted as a completed review. The final project acceptance must record any subsequently completed Grok review separately.

Verified evidence so far: domain/API provisioning and actual session revocation during proof; real two-API admission and canonical replay; owner catalog with 188 privacy functions; workspace and visitor metadata purge; six EN/RU browser cases across Chromium, Firefox and WebKit; 44 real isolated-MinIO attachment/export/purge cases. ZIP envelopes continue to use their required local private spool, while primary attachment bytes are read from actual S3. These are local integration checks, not external hosting, customer pilots or live mailbox delivery.

Final full-suite and final-source browser results are recorded in the acceptance report after completion.
