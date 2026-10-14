# Configuration and API reference

The authoritative environment reader/schema is `packages/contracts/src/config.ts`; the Docker example is `deploy/compose/.env.example`. Keep actual values in private0600 operator files, never paste them into reports. Compose generates container connection strings from separate role passwords. Direct processes require `DATABASE_URL`, `AUTH_DATABASE_URL`, `JOB_DATABASE_URL`, `REALTIME_DATABASE_URL`; only the trusted migrator/helper gets `MIGRATION_DATABASE_URL`. They must point at the same installation database with distinct, unprivileged role identities. SaaS and self-hosted installations need separate databases and coherent scheduler/profile configuration.

| Group | Settings / behavior |
| --- | --- |
| Mode and URLs | `APP_MODE=selfhosted` or `saas`, `PUBLIC_URL`, optional `WIDGET_URL`, `PORT` default4000. Public signup is SaaS-only. Exact widget origins are required. |
| Essential secrets | `AUTH_SECRET`, `CREDENTIAL_MASTER_KEY`, `SESSION_HASH_KEY`, `SETUP_TOKEN`. The installer generates these; preserve matching keys through backups/restores. |
| Operations and local storage | `OPERATIONS_STATE_PATH`, `STORAGE_PATH`, `PORTABILITY_SPOOL_PATH`, `PORTABILITY_TEMPORARY_BUDGET_BYTES`. Share the spool and durable gate between API/worker; use private disk paths. |
| S3 | `S3_BUCKET` selects private remote primary storage; `S3_REGION`, optional endpoint/credentials/path-style. ZIP random-access staging stays local. |
| SMTP | `SMTP_URL`, `FROM_EMAIL`; verified TLS is required. Missing SMTP leaves actual email delivery unavailable. |
| Proxies | `TRUSTED_PROXY_CIDRS` is comma-separated socket-side CIDRs. Default ignores forwarded IPs. Invalid CIDRs reject startup. |
| Privacy | Complete `PRIVACY_JOURNAL_PATH`, `PRIVACY_JOURNAL_MIRROR_PATH`, `PRIVACY_ORIGIN_ID`, `PRIVACY_LEDGER_ID`, `PRIVACY_REQUIRED_FROM`; independent private journal mounts are required. `RUNTIME_ORIGIN_ID` binds runtime writer ownership. Missing enrollment leaves deletion unavailable. |
| Transfers | Complete corresponding `TRANSFER_JOURNAL_*`, `TRANSFER_ORIGIN_ID`, `TRANSFER_LEDGER_ID`, `TRANSFER_REQUIRED_FROM`; preserve the independent journal through recovery. |
| Self-hosted CLI | `CLI_CODEX_AUTH_FILE`/`CLI_GROK_AUTH_FILE`, matching `CLI_*_BINARY`, optional pinned `CLI_*_MODEL`. Dedicated application profiles only. |
| SaaS CLI | `CLI_SAAS_PROFILES_FILE`: private bounded JSON registry with explicit workspace IDs. Shared profiles grant no SaaS workspace access. |
| Optional notifications | All `VAPID_SUBJECT`/public/private key values together; all Telegram bot token/username/webhook-secret values together. Follow account-integrations and notifications runbooks. |
| Logs | `LOG_LEVEL=silent` disables runtime logging. Never add request bodies, raw query strings or tokens to logs. |

Read-only OpenAPI is available at `GET /api/v1/openapi`. Fastify generates it from the registered TypeBox route schemas; auth-library callbacks are handled by Better Auth separately. Typed API-token scopes and bearer boundaries have a dedicated real HTTP contract test. The registration/domain/portability/quotas APIs use the same route registration, not a second hand-written router. The OpenAPI document is route/validation metadata; runtime role, MFA, Origin, privacy and idempotency rules remain authoritative even when a generic response schema is present.

Account/administration uses current session cookies and canonical Origin, with actual MFA/password confirmation where required. API tokens cover only the explicit allowlisted integration routes/scopes; sending a token with a cookie cannot borrow that cookie's privileges. Widget requests use their visitor credential and exact site origin. Do not put credentials in URL parameters or store fresh reauthentication passwords in browser caches.

Commands that create/update messages and workflows carry UUID idempotency keys and/or expected versions. Repeat the same logical command with its original key after a disconnect; changing its payload is a conflict. Read canonical HTTP history after realtime cursors rather than assuming that a WebSocket event alone is durable message content. Errors use safe `error.code` and request ID;429 admission responses include `Retry-After`. Quota exhaustion, domain revocation, provider uncertainty and operational maintenance are distinct states, not successful sends.

The workspace archive/transfer API and state machine are documented in workspace-archives.md and transfer-journal.md. The source project remains fenced/disabled after a completed transfer, retaining history until a separate authorized deletion. No paid billing endpoints or public automatic checkout are provided.
