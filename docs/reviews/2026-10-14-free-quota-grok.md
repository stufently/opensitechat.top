# Free quota completion — Grok review

Actual local Grok, exit0,287.68s,one model turn,2,466bytes. Source packet19,502bytes focused on migration49. First broader59,130byte attempt timed out180.97s without completed output. Findings require source-grounded disposition, not blind adoption.

Four defects in the migration 49 reserve, snapshot, and trigger code.

1. **Import hold is dropped for every writer during apply.** `quota_resource_guard` sets `excluded` to the lowest running `objects`/`apply` import and passes it into every snapshot on that workspace. `quota_usage_snapshot` then omits that job’s reserved sites, staff, storage, sources, chunks, and current-month dialogs. Concurrent tenant inserts are checked as if the reservation did not exist, so they can take the same cap. `ORDER BY j.id LIMIT 1` can also hide a different job than the one writing. Own-job exclusion is what avoids double charge; applying it to all statements releases the hold.

2. **Committed import reservations are not held.** The held sum is only `protocol_quota->>'state'='reserved'`. A `committed` reservation is invisible unless it is the excluded id (and exclusion itself removes it). Any committed import whose rows are not fully in the live tables is outside the cap. That contradicts “all other reservations are counted.”

3. **Dialog reopen ignores original `created_at`.** Inserts use `quota_utc_month(NEW.created_at)` and increment that month only after the current-month `< 500` check. The `resolved`/`spam` → `open`/`pending` branch checks `quota_usage_snapshot` for `quota_utc_month(now())`, does not read `created_at`, and does not change `quota_dialog_months`. A prior-month dialog is blocked when this month is at 500, and a month that is already at 500 can still be reopened when this month is under 500.

4. **Null requested-hash replay dies after archive bind on settled non-zero imports.** Stable retry returns before the capacity check, and `v_base` correctly uses `initialArchiveHash IS NOT DISTINCT FROM p_hash`. The completed-import return (cap already NULL, no objects/writers) also requires `j.archive_hash` and `import_activation_receipt->>'archiveHash'` to be not distinct from `p_hash`. After bind, those are the real digest while the original request hash is still null, so the replay raises `idempotency conflict` instead of returning `quota_reservation_id`.

Temporary-byte sums do count every `temporary_byte_cap > 0` with no completed/unknown-writer exemption. Workspace lock then budget lock then job lock matches the stated order. Dialog and staff checks run before the ledger change, on the same workspace row lock. Runtime `session_user`s cannot take the unscoped guard branch. No second charge on a matching reserve retry.