# Free quota completion — AGY/Claude post-fix review

Actual local AGY/claude-sonnet-4-6,exit0,41.29s,5,971bytes; source packet24,124bytes. No blocking defects reported; self-withdrawn hypotheses below must be read with the source-grounded resolution.

## Review: Migration 0049 + Conditional Registry

Scope: actual remaining race, quota semantics, index/callback role, and restore registry issues only.

---

### Finding 1 — `exhausted_at` backfill uses `now()` for the deletion-depleted case, but `now()` is migration time, not first-exhaustion time (MEDIUM)

```sql
UPDATE public.quota_dialog_months q
 SET exhausted_at=COALESCE((
  SELECT c.created_at FROM public.conversations c
  WHERE c.workspace_id=q.workspace_id AND public.quota_utc_month(c.created_at)=q.month
  ORDER BY c.created_at,c.id OFFSET 499 LIMIT 1
 ),now())
 WHERE q.count>=500;
```

`count>=500` means the ledger says 500+ dialogs were created, but after deletions fewer than 500 rows survive, so the subquery returns NULL and `now()` (migration timestamp) is stamped as `exhausted_at`. That's structurally correct per the spec ("stamp now() if unknown"), **but** the 7-day grace window then runs from migration run time rather than from actual first exhaustion. For workspaces that hit 500 before the migration runs (potentially weeks/months ago), this grants a windfall ~7-day reprieve from migration day, not from when they actually exhausted. This is the intended one-time backfill behavior per the spec ("upgrade SQL now if unknown"), so it is **by design** — flag only if the business decision hasn't been confirmed: this is not a bug unless the intent was to deny grace for already-exhausted workspaces immediately.

**Status: Confirm intentional, not a defect — noting only for explicit confirmation.**

---

### Finding 2 — `quota_import_write_guard` FOR UPDATE acquires a workspace row lock but does NOT check `workspace_id` nullability before the `FOR UPDATE` scan (LOW)

```plpgsql
IF public.tenant_id() IS DISTINCT FROM NEW.workspace_id THEN
  RAISE EXCEPTION 'quota scope denied' USING ERRCODE='42501';
END IF;
PERFORM w.id FROM public.workspaces w WHERE w.id=NEW.workspace_id FOR UPDATE;
IF NOT FOUND THEN RAISE EXCEPTION 'quota scope denied' USING ERRCODE='42501'; END IF;
```

If `NEW.workspace_id` is NULL (schema permits it on any of the eight guarded tables), `tenant_id()` returns a non-null UUID, so the `IS DISTINCT FROM` check passes (`NULL IS DISTINCT FROM <uuid>` = true), raises the generic "quota scope denied" immediately — which is the correct rejection. This path is safe. **No defect.**

---

### Finding 3 — `quota_resource_guard` conversations INSERT: `quota_usage_snapshot(excluded)` is called even when `mon <> current_month` (MEDIUM)

```plpgsql
mon:=public.quota_utc_month(NEW.created_at);
IF mode='saas' AND mon=current_month THEN
  u:=public.quota_usage_snapshot(excluded);
  IF (u->>'monthlyDialogs')::bigint>=500 THEN RAISE EXCEPTION ... END IF;
END IF;
INSERT INTO public.quota_dialog_months(...) VALUES(w,mon,1,NULL)
  ON CONFLICT ... DO UPDATE SET count=quota_dialog_months.count+1, ...;
```

For off-current-month inserts (imported historical conversations), the snapshot is correctly skipped. The ledger upsert still fires and correctly increments the historic month's count with `exhausted_at` guarded by `COALESCE(..., now())`. This is fine for imported data. **No defect.**

---

### Finding 4 — Reopen guard (`OLD.status IN('resolved','spam') AND NEW.status IN('open','pending')`) only fires when `life='active'`, but the `FOR UPDATE` workspace lock is **not** held at that branch (REAL RACE)

```plpgsql
SELECT x.mode,x.lifecycle INTO mode,life FROM public.workspaces w WHERE x.id=w FOR UPDATE;
...
ELSIF mode='saas' AND life='active' AND OLD.status IN('resolved','spam') AND NEW.status IN('open','pending') AND EXISTS (
  SELECT 1 FROM public.quota_dialog_months q WHERE ...
    AND q.count>=500 AND q.exhausted_at<=now()-interval '7 days'
) THEN RAISE EXCEPTION 'quota_exceeded:monthlyDialogs' ...
```

The workspace **is** locked `FOR UPDATE` at the top of `quota_resource_guard` (before any branching). So the lifecycle and mode snapshot is serialized correctly. The `EXISTS` on `quota_dialog_months` is read-consistent within the same transaction. **No race here — retract this finding.**

---

### Finding 5 — Conditional registry: `quota_import_write_guard()` registered with `false` (SECURITY INVOKER = no owner escalation), but all other functions in the registry use SECURITY DEFINER (potential review inconsistency, not a defect)

```typescript
return completion.rowCount === 1
  ? [...withFree, fn("public.quota_import_write_guard()", false)]
  : withFree;
```

The `false` flag is correct and intentional: SECURITY INVOKER is the whole point of this guard — it captures `current_user` as the actual caller. If the registry's `fn(name, bool)` convention treats `false` as "SECURITY INVOKER" / "not privileged owner", this is correct. **Verify only that `fn()` does not unconditionally `ALTER FUNCTION ... OWNER TO osc_privacy` regardless of the flag** — if it does, the `OWNER TO osc_privacy` in the migration DDL (already executed) still sets ownership, but the registry should not re-grant ownership in a way that inadvertently changes search_path or other attributes. Based on the migration DDL having `ALTER FUNCTION ... OWNER TO osc_privacy` already present, the registry flag appears advisory for grant/revoke decisions only. Low risk, no action required unless `fn(..., false)` actively strips the owner assignment.

---

### Summary

| # | Severity | Issue | Action |
|---|----------|-------|--------|
| 1 | Design | `now()` backfill grants migration-day grace to pre-exhausted workspaces | Confirm intentional |
| 2 | None | NULL workspace_id path correctly rejected | No action |
| 3 | None | Off-month insert snapshot skip correct | No action |
| 4 | None | Reopen branch serialized by top-of-trigger FOR UPDATE | No action |
| 5 | Low | Registry `fn(..., false)` — confirm it does not reset ownership | Verify once |

**One real item requiring confirmation (Finding 1), one low-severity registry verification (Finding 5). No blocking defects found.**
