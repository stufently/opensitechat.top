# Free quota completion — AGY/Claude review

Actual local AGY with claude-sonnet-4-6, exit0,69.79s,10,214bytes. Bounded seven-file source packet (59,130bytes), no requested tool use. Claims below are reviewer hypotheses; source-grounded disposition follows in the resolution document. No whole-project or production approval.

## Task 15 Review — P0/P1/P2 Findings

---

### P0 — None

---

### P1 — Two confirmed defects

---

#### P1-A · `portability_selfhost_quota_reserve` — workspace-1 GiB check excludes own job's held bytes

**Source:** `0049-free-quota-completion.sql`, `portability_selfhost_quota_reserve`, lines:

```sql
SELECT coalesce(sum(q.temporary_byte_cap), 0) INTO v_workspace_held
FROM public.portability_jobs q
WHERE q.workspace_id = v_ws AND q.kind IN ('upload', 'export')
  AND q.temporary_byte_cap > 0;
IF v_needed::numeric > 1073741824::numeric - v_workspace_held THEN
```

**Trigger:** A `saas` workspace re-calls reserve for an upload/export job that already holds a `temporary_byte_cap` (e.g. after a crash retry that legitimately hits the idempotency `v_same` path). The `v_same` path returns early **before** this check is reached, so this is only exposed when a job is queued/admit and the sum scan runs on brand-new reserve. However the scan at that point includes **all** other jobs for the workspace — including any job that is in a committed/completed state and still has its cap set (caps are only cleared on release, which happens on archive in migration 47). A workspace with a prior completed-but-not-yet-archived job retains its `temporary_byte_cap`, inflating `v_workspace_held` and falsely denying headroom to a new job.

**Evidence:** The global `v_held` sum (line just above) correctly includes `temporary_byte_cap > 0` on all jobs without a state filter — this is intentional to ensure global budget is accurate. But the workspace sub-check does the same, and completed jobs that haven't been archived yet (e.g. waiting GC) still have their cap set per migration 47 (cap is preserved until physical archive settlement). So a completed upload can block a new upload on the same workspace.

**Minimal remedy:** Add a state filter to the workspace-held scan to exclude jobs that are completed+committed (i.e. where the cap is logically released but physically retained pending archive):

```sql
WHERE q.workspace_id = v_ws AND q.kind IN ('upload', 'export')
  AND q.temporary_byte_cap > 0
  AND NOT (q.state = 'completed' AND q.phase = 'done'
           AND q.protocol_quota->>'state' = 'committed')
```

*(The global budget scan must remain unfiltered — that is the existing 44–48 behaviour and correctly counts committed-not-yet-archived caps against the global pool.)*

---

#### P1-B · `quota_resource_guard` — `conversations` INSERT increments ledger before quota snapshot, creating a phantom over-count on the month boundary

**Source:** `0049-free-quota-completion.sql`, `quota_resource_guard`, trigger `TG_TABLE_NAME='conversations'`, `TG_OP='INSERT'` branch:

```sql
mon := public.quota_utc_month(NEW.created_at);
IF mode='saas' AND mon=current_month THEN
  u := public.quota_usage_snapshot(excluded);
  IF (u->>'monthlyDialogs')::bigint >= 500 THEN RAISE EXCEPTION ...; END IF;
END IF;
INSERT INTO public.quota_dialog_months(...) VALUES(w, mon, 1)
  ON CONFLICT ... DO UPDATE SET count = quota_dialog_months.count + 1;
```

**Trigger:** `NEW.created_at` is supplied by application code (not `now()`). If the application passes a timestamp in the **current month** but the DB `now()` is within a few milliseconds of a UTC month boundary (e.g. the row's `created_at` is `2026-10-31T23:59:59.999Z` submitted just before midnight, but the trigger fires after midnight), then `mon ≠ current_month`. The guard is skipped, but the ledger still increments under `mon` (last month). That increment is correct for historical accounting. However: the snapshot function reads `quota_dialog_months` for `v_month` (current DB month). If the application sends a future-month `created_at` (even by a small clock skew), `mon` will be the **next** month; the guard is again bypassed (because `mon ≠ current_month`), but the ledger is incremented for next month. A burst of future-timestamped inserts can pre-consume next month's quota silently without any guard firing.

**Evidence:** The snapshot reads `WHERE quota_dialog_months.month = v_month` (i.e., authoritative SQL `now()` month). The guard fires only when `mon = current_month`. If `NEW.created_at` drifts forward (even to next UTC month), the path is: guard skipped → ledger written to future month → next month's quota pre-consumed without enforcement.

**Minimal remedy:** Use `public.quota_utc_month(now())` (i.e., `current_month`) for both the guard comparison **and** the ledger insert on INSERT, discarding `NEW.created_at` for quota purposes. The ledger already uses SQL `now()` as the authoritative clock per stated design. The `created_at` value is only relevant for historical read-only reporting, not for the quota enforcement month:

```sql
-- replace mon := public.quota_utc_month(NEW.created_at);
mon := current_month;  -- already computed as quota_utc_month(now())
```

---

### P2 — Two observations

---

#### P2-A · `quota_resource_guard` — `memberships` branch: resurrection via conflict update not guarded

**Source:** `quota_resource_guard`, `WHEN 'memberships'` branch:

```sql
IF NEW.state='active' AND (TG_OP='INSERT' OR OLD.state<>'active') THEN
  SELECT EXISTS(...active membership for same user...)
    OR EXISTS(...pending invitation for same email...) INTO existing;
  IF NOT existing THEN delta:=1; END IF;
END IF;
```

**Trigger:** `acceptInvite` in `service.ts` does:
```sql
INSERT INTO memberships(...) ON CONFLICT(workspace_id,user_id)
  DO UPDATE SET state='active', role=CASE WHEN ... THEN 'owner' ELSE EXCLUDED.role END
```

On conflict update, `TG_OP = 'UPDATE'` and `OLD.state` may be `'suspended'`. The guard correctly evaluates `delta:=1` when `OLD.state <> 'active'`. The `existing` check then looks for an **active** membership for the same user. Since the row being updated is itself `'suspended'`, the `EXISTS` on active memberships won't find it (it's not active yet) and `existing` may come back false. This is correct — `delta:=1` fires and the quota snapshot is checked.

However, the `invitations` sub-check inside `existing`:
```sql
EXISTS(SELECT 1 FROM invitations i JOIN "user" v ON ... WHERE m.workspace_id=w AND m.state='active' AND lower(v.email)=lower(i.email))
```
This checks active memberships joined with pending invitations. For the invitation being accepted (`accepted_at` is set to `now()` by `acceptInvite` **before** the membership upsert), the invitation is already marked `accepted_at IS NOT NULL` at the point the trigger fires, so it no longer appears in the `existing` check (pending invitation filter requires `accepted_at IS NULL`). Correct.

**Actual gap:** When `staff` cap is exactly 2 and both slots are occupied by active members, and one member is suspended (staff count drops to 1), and that suspended member's invitation is re-sent and accepted — the quota guard will count `delta:=1` and check the snapshot. The snapshot's `staff` count uses the live `memberships` table query (`WHERE state='active'`). Since the row is being updated from suspended→active, the snapshot fires **inside the trigger** after `FOR UPDATE` on the workspace but the membership row itself is not yet committed to `active`. The snapshot count will therefore read the pre-update value (still suspended) and may under-count by 1, allowing the cap to be exceeded by 1 if the snapshot is used concurrently. This is a subtle MVCC issue under `read committed` (the default isolation for this trigger path): the trigger's own `SELECT` in `quota_usage_snapshot` sees the pre-image of the row being updated.

**Minimal remedy:** Low risk in practice (requires exact boundary conditions). Document or add a `+delta` explicit check rather than re-reading the membership table inside the snapshot for the membership trigger case. Not a production emergency but worth a hardening ticket.

---

#### P2-B · `knowledge-archive.tsx` — password field `name` attribute collision risk across concurrent `ArchivedSource` forms

**Source:** `apps/dashboard/src/knowledge-archive.tsx`, `ArchivedSource` component:

```tsx
<input type="password" name="password" autoComplete="current-password" ... />
```

**Trigger:** When multiple `ArchivedSource` cards are rendered simultaneously (which is the normal case — `archived.data?.items.map(...)` renders all), each form has `name="password"`. A browser's password manager with `autoComplete="current-password"` may auto-fill **all** visible password fields simultaneously. If a user submits one card's form, the `FormData` read is scoped to `event.currentTarget` so the value is correct. However, some password managers and accessibility tools treat identically-named fields across a page as related; in certain browser implementations, autofill for `current-password` can fill all matching fields on the page at once, leaving credentials transiently in multiple DOM inputs.

The stated design principle is "UI password never mutation/state/storage" — this is honoured (no React state, `form.reset()` called immediately after read). However, having N simultaneous `<input type="password" name="password">` fields on one page weakens the stated isolation intent.

**Minimal remedy:** Add a unique `id`/`name` per source (e.g. `name={`password-${source.id}`}`) and match `autoComplete` to `"current-password"` still but scoped. Alternatively render only one expanded card at a time. Low severity but contradicts the password-isolation design goal.

---

### Summary table

| ID | Severity | Location | Issue |
|----|----------|----------|-------|
| P1-A | **P1** | `portability_selfhost_quota_reserve` | Workspace-1GiB held-bytes scan includes completed-not-yet-archived jobs; falsely blocks new reserves at boundary |
| P1-B | **P1** | `quota_resource_guard` (conversations INSERT) | `NEW.created_at` used as quota month; future-timestamp skew bypasses 500-dialog guard and pre-consumes next month |
| P2-A | P2 | `quota_resource_guard` (memberships UPDATE) | MVCC read-committed snapshot may under-count by 1 during suspended→active upsert at exact staff cap |
| P2-B | P2 | `knowledge-archive.tsx` `ArchivedSource` | Multiple concurrent `name="password"` fields weaken password-isolation intent via browser autofill |
