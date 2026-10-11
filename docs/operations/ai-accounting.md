# AI usage and dedicated CLI profiles

Codex/Grok use call units. They do not expose a confirmed token tariff or an embedding/usage-lookup API through this application. A CLI call therefore never debits a fabricated dollar balance. AI starts disabled; server configuration and site settings must both enable it. Public history and this site's published knowledge alone enter the prompt. The local executable sends that input to its remote provider; it is not an offline model.

## Self-hosted and SaaS profiles

Self-hosted installations use the existing `CLI_CODEX_BINARY`, `CLI_CODEX_AUTH_FILE`, `CLI_CODEX_MODEL` and equivalent Grok variables. See [CLI images](local-cli-images.md) and [CLI setup](../acceptance/cli-ai-setup.md). Profiles belong to the application and are provisioned explicitly by its operator. Personal credentials are never imported into persistent application storage.

In `APP_MODE=saas`, shared self-hosted variables grant no tenant access. A trusted operator can set `CLI_SAAS_PROFILES_FILE` to an absolute path inside the private CLI bind directory, readable by application UID1000. The file must be regular, not a symlink, have no group/other permission bits, contain at most256KiB, and match this strict JSON format:

```json
[
  {
    "workspaceId": "11111111-1111-4111-8111-111111111111",
    "kind": "codex",
    "binary": "/usr/local/bin/codex",
    "authFile": "/app/.data/cli/customer-a/codex/auth.json",
    "model": "OPERATOR_REVIEWED_MODEL"
  }
]
```

`model` is optional. The UUID above is an illustrative placeholder. At most100 entries are accepted. `(workspaceId,kind)` must be unique; different workspaces cannot share an authentication parent directory or existing authentication-file inode, including directory aliases/hardlinks. Each profile uses a private directory and regular private `auth.json`; the CLI adapter rechecks them before execution and serializes refresh through `flock`. No tenant HTTP endpoint accepts this registry, executable paths, profiles, model overrides, environment or argv. Registry changes require a normal service restart by the operator. Missing authentication fails closed; listing a configured provider does not promise a successful login or inference.

Dedicated profiles still have provider subscription and account limits. Their availability is not a SaaS platform-credit entitlement. Ordinary Compose setup remains self-hosted; public SaaS admission and payment gates are separate tasks.

## Call reservations and unknown outcomes

Admission reserves one monthly call unit for its site and serializes through the workspace. The workspace permits at most five `reserved` or `unknown` calls across all sites and all calendar periods. Changing site or rolling into another UTC month does not clear unknown calls. A queued run that is proved not to have started releases its reservation. Uncertain errors and timeouts retain it; a run is never automatically generated again to discover what happened.

The knowledge page shows call accounting, pending count and unknown calls. An effective current Owner can release an unknown local CLI call after checking the provider, entering a reason and explicitly acknowledging duplicate-cost risk. This frees a call unit, does not refund the provider, and does not turn the unknown run into a successful answer. A retry of the same correction creates no second audit. Changing its reason/proof conflicts. An Admin, Agent, suspended membership or foreign workspace cannot perform that correction. Platform monetary holds are excluded.

API session routes under `/api/v1/workspaces/:workspace_id`:

| Route | Purpose |
| --- | --- |
| `GET /ai/usage` | State counts, pending cap and first20 unknown calls; no credentials/prompt |
| `GET /ai/budget?site_id=UUID&funding=selfhosted` | Current applicable monetary accounts, held/spent/limit integer micros and80%/blocked indicators; requires configured policy |
| `PUT /ai/budget` | Admin configures workspace (`site_id:null`) or extra site caps; local `byok`/`selfhosted` only, optimistic `expected_version` |
| `POST /ai/runs/:id/resolve` | Current Owner local unknown correction with proof, reason and duplicate-risk acknowledgment |
| `GET/POST /ai/credentials` | Admin lists metadata or stores an encrypted API-key envelope for a future supported adapter |
| `PUT/DELETE /ai/credentials/:id` | Versioned replacement/deletion; metadata only |

Read and write authority is revalidated from the current membership, not the role asserted by the caller. Mutations require the application origin. No route returns decrypted secrets, encrypted payloads, wrapped keys, master keys or CLI profile paths. `api_key` storage is a credential primitive; no API provider or paid call is activated by storing one. Codex/Grok use their separate application profiles. There is no HTTP platform-wallet top-up, platform-policy write, arbitrary endpoint, or credential decryption route.

## Monetary primitives and recovery

The monetary path currently has synthetic bounded-adapter tests, and no production monetary provider. All USD amounts are canonical integer-micro decimal strings, bounded to PostgreSQL signed bigint. Server-owned prices include input/output/reasoning rates and maximum token/attempt ceilings. Estimation conservatively includes all permitted attempts; actual token counts represent totals across attempts and are charged once. Unsupported or missing monetary bounds stay unavailable for platform funding. Adapters claiming usage lookup are rejected until an actual lookup/reconciliation contract is implemented. Embeddings are unavailable rather than assigned a fictional price.

A priced run locks the workspace and every applicable account in sorted order, then memberships/site/visitor/conversation/run. It reserves the same upper bound atomically against workspace daily/monthly caps, optional site caps, and provisioned platform prepaid/trial wallets. Exhausting any account rolls back the whole admission. Tenants cannot create platform money or modify its policy/limits. Prices and account links are immutable; ledger entries are append-only. UTC rollover creates calendar buckets from policy and never resets old holds or tops up the wallet.

Provider generation runs outside the transaction and receives the stored conservative usage bound. Before starting, the provider's current quote and funding must match the reservation. A changed quote or unavailable profile suppresses generation and records proved `NOT_STARTED`. Real adapters must enforce the supplied bound; advertising a metadata flag alone does not demonstrate control of a real provider bill.

The result transaction records a durable accounting intent. A separate transaction locks the ORIGINAL accounts before the run, then applies settlement/release/unknown idempotently. The jobs role receives only workspace/run references through a bounded function. API startup/ticks replay pending intents, without another generation. Confirmed expenses still settle when publication is suppressed or a workspace is closing. Missing/malformed/excess usage retains the full hold. No timeout automatically charges the upper estimate or releases it. A late usage report from the same original effect lease can settle the hold, without publishing its late answer. A process crash that loses a provider report without a supported lookup contract leaves an unknown for explicit reconciliation.

A local BYOK/self-hosted unknown can be corrected only by a current Owner with proof, reason and acknowledged risk. Platform or mixed holds require platform finance and cannot be released by that Owner endpoint. Unknown platform runs without lookup create idempotent incident/support metadata after1h/24h; external support delivery and platform-credit decisions require separate operational provisioning. They do not become customer charges merely because time elapsed. Owner risk-release followed by a late provider report is not an automatic new debit; inspect the audit and resolve outside automatic settlement.

API credentials use random per-secret AES-256-GCM data keys, wrapped by a versioned master key and authenticated workspace/credential/provider context. Service-only rotation validates old material before rewrapping; metadata carries `configured`, `last_four`, version and rotation time. Retain old master-key versions during a controlled service migration. Current HTTP wiring uses installation master version1 and exposes no master-key rotation operation. Backups containing these envelopes remain private and depend on their installation keys.

Real authenticated inference, provider tariff verification, subscription limits, AI quality evaluations, payments and public SaaS release remain independent acceptance gates. Synthetic tests, image version checks and a localhost benchmark do not pass those gates.
