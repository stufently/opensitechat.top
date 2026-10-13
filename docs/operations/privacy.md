# Privacy journal and anonymous AI holds

This note describes what the process does today. It does not add a payment product, a platform wallet, or a provider usage-lookup port.

## Independent journal

Privacy deletion uses a local tombstone journal that is separate from PostgreSQL. The API reads it only when all five settings are present. `loadConfig` rejects a partial set. The fields are:

| Config field | Environment variable | What it is |
| --- | --- | --- |
| `directory` | `PRIVACY_JOURNAL_PATH` | Absolute directory of one ledger copy |
| `backupDirectory` | `PRIVACY_JOURNAL_MIRROR_PATH` | Absolute directory of the other copy. It must be a different directory inode, and neither copy may nest inside the other or inside the file-storage path |
| `originId` | `PRIVACY_ORIGIN_ID` | UUID stamped on the ledger. It must match `RUNTIME_ORIGIN_ID` when that variable is also set |
| `ledgerId` | `PRIVACY_LEDGER_ID` | UUID of the enrolled ledger. Startup compares it with the header on disk |
| `requiredFrom` | `PRIVACY_REQUIRED_FROM` | Timestamp that must be greater than or equal to the ledger `retained_from` |

Enrollment of a new empty pair is `enrollLocalTombstoneStore({ directory, backupDirectory, originId, retainedFrom })`. The store opened by the API is `LocalTombstoneStore({ directory, backupDirectory, originId })`. Both paths must already exist, be absolute, and be owned as a private directory pair. The store reconciles the two copies under a lock, then appends by writing the same record and head to each side with fsync. It does not invent a third replica.

`createPrivacyRuntime` uses those five fields as follows. If `privacyJournal` is absent and the database reports that a privacy replay is required, startup fails with `PRIVACY_REPLAY_REQUIRED`. If the journal is configured, startup opens the store, checks coverage (`ledger_id`, `origin_id`, `retained_from` against `requiredFrom`), starts the privacy queue cleaner, constructs `PrivacyService` with that store, and replays through the current head. A later readiness check fails closed when coverage, the pinned cursor, or the pinned digest does not match. The unavailable stand-in used when no journal is configured rejects `coverage`, `appendAndSync`, and `records` with `PRIVACY_UNAVAILABLE`. There is no other journal transport in this process.

Operational requirements that already apply:

- Set the five variables together, or set none of them.
- Keep both directories on durable storage. A missing mirror fails startup and is not created for you.
- Do not point either directory at the attachment storage tree.
- Treat the ledger bytes as private. They are the deletion record, not an analytics export.
- Cookie mutations under `/api/v1/workspaces/` still require the exact public origin. `getMember` loads the session with cookie cache and refresh disabled and reads the current membership. SaaS owners and admins still need a verified TOTP session. This route does not add a role bypass or a bearer-token scope.

## Anonymous local AI holds

After a visitor purge, priced and unpriced local holds can remain as `privacy_financial_records` without the run, visitor, or site. `GET /api/v1/workspaces/:workspace_id/ai/usage` includes `anonymous_unresolved` only for the current owner. Each item is `id`, `funding`, `state`, `amount_micros`, and `call_pending`. Agents and admins receive an empty list. The knowledge page loads this usage for the workspace even when the workspace has no sites, and the owner reconciliation section is above the empty-site message.

`POST /api/v1/workspaces/:workspace_id/ai/anonymous-records/:id/resolve` calls `AIService.reconcileAnonymous` for that member and that id. The body is one of:

- `{"kind":"settle","actual":{"input_tokens":0,"output_tokens":0,"reasoning_tokens":0,"attempts":1,"external_usage_id":"optional"}}` for a priced local hold. Token fields are integers. `attempts` is 1..1000. `external_usage_id` is optional and, when present, is 1..256 characters from `[A-Za-z0-9._:/-]`.
- `{"kind":"release","proof":"NOT_STARTED"}` or `{"kind":"release","proof":"PROVIDER_CONFIRMED_ZERO"}`. An unknown hold rejects `NOT_STARTED`.
- `{"kind":"used","acknowledge":true}` for an unpriced zero CLI hold, or for a settled row that still has `call_pending`. That acknowledgement counts the call. It is not a provider invoice and it does not post the reserved amount again.

The same body is idempotent. A different external usage id on an already settled row conflicts. A record with `funding:"platform"` returns 403 `PLATFORM_FINANCE_REQUIRED`. A missing row, including a row in another workspace, returns 404. An admin or agent receives 403. Extra JSON fields are rejected. The handler does not recreate purged visitors, messages, or `ai_runs`.

Amounts in this JSON are the decimal strings PostgreSQL returns, including `"0"`. The owner form is headed "Unconfirmed AI calls". It explains that after erasure some AI calls still await usage confirmation, and that this is existing local accounting rather than a paid product. "used" is offered for a zero-amount reserved or unknown local call, and for a settled call that is still pending. That acknowledgement does not post the reserved amount again. A released call with a pending flag offers only an explicit provider-zero release, not "used" or settle. An unknown call has the same provider-zero release limit. Settle inputs appear only for a non-zero reserved or unknown local amount. The form shows the opaque id, funding, status, amount, and pending flag. It does not store the form in the browser. After a successful post it refetches usage and clears the fields. A `released` or `settled` row stays visible while `call_pending` is true.

## Installation replay and recovery

The trusted operations process performs installation restore and resume. With privacy history it keeps the source and target application writers stopped, verifies the independent journal pair against the pinned origin, ledger and retained coverage, and replays through a freshly read head before verification or traffic. Resume repeats that verification; an earlier receipt does not authorize a newer journal head. A missing, altered or incomplete pair refuses recovery. Completed erasures still require the journal when restoring an older database.

The packaged privacy oneoff supports `enroll`, `journal` and `replay` and runs as UID1000. Reading `journal` checks the owned coverage before returning records and does not create storage or spool files. Only explicit enrollment creates a new empty ledger. Existing deletion history cannot be repaired by inventing a new ledger. Host operations and the server setup CLI share the durable operations gate and locks. Bare `node dist/setup.mjs resume` refuses a verifying restore with `HOST_REPLAY_REQUIRED`; use the trusted installation-level `resume` command with the source, target and independent journal paths accessible. An operator may clear a legacy restore only after the database authoritatively reports that no privacy replay is required.

For installations created before the portability spool, ownership checks accept the original labelled containers and bind mounts without creating a spool directory as a side effect. New installations still require the recorded private spool bind; a present foreign spool bind is refused. Upgrade prepares a private managed `portability-runtime.compose.yaml` override before migration, preserving the original installed Compose file and its custom settings. API, worker, migration and privacy oneoff share the spool and configured journal pair. The override is mode0600 and is validated before use. The trusted root operations helper provisions the spool for UID1000; a non-root probe does not substitute host ownership for application ownership.

Installation-level stop/replay is local maintenance. The SaaS→self-hosted project transfer requires a separate workspace write fence and completed-export provenance; those archive/HTTP/activation components remain under implementation. It must keep other SaaS workspaces running and retain the disabled source until the owner separately requests erasure.

## Server AI authentication

The owner will configure separate server CLI profiles (`CLI_CODEX_AUTH_FILE`, `CLI_GROK_AUTH_FILE`, and the SaaS profile file). Existing personal Codex/Grok/AGY profiles authorize engineering checks only and are not copied into the application or used for visitors. These privacy routes do not accept CLI credentials. Human chat remains available while server AI authentication is unconfigured.

No HTTP route performs provider usage lookup, platform top-up, or credential decryption.
