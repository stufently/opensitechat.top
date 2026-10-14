# Webhook queue regression — AGY/Claude review

Actual local AGY/claude-sonnet-4-6,exit0,24.89s,2,769bytes;4,751byte source packet. Scope metadata-only inactive-workspace suppression added after whole-backend regression. Read source-grounded disposition before treating the hypotheses as confirmed.

## Prelude Review — 3 Findings

**1. Suppression window race: `queued`/`running` rows re-checked without locking the delivery rows first**

The outer `SELECT … FOR UPDATE OF w SKIP LOCKED` locks only the workspace row. The inner `UPDATE webhook_deliveries` then re-applies the `lease_until IS NULL OR lease_until <= clock_timestamp()` predicate without a `FOR UPDATE` on `d` first. A concurrent worker that just wrote a fresh lease between the workspace lock and the delivery update will have its delivery suppressed anyway—the predicate re-check is not atomic with the lock acquisition on `d`. The `FOR UPDATE OF w SKIP LOCKED` is correct for skipping other prelude instances on the same workspace, but provides no protection against a racing live-claim path that already holds a row lock on `d`. A live physical attempt is expected to be preserved, but the suppression UPDATE can race and win if the `lease_until` clock boundary is tight.

**2. Workspace `id`-only predicate in the `EXISTS` subquery selects any delivery state, including already-`suppressed`/`completed` rows**

```sql
WHERE w.lifecycle IN ('deleting','deleted','transferred') AND EXISTS (
  SELECT 1 FROM public.webhook_deliveries d WHERE d.workspace_id=w.id
    AND d.state IN ('queued','running')
    AND (d.lease_until IS NULL OR d.lease_until<=clock_timestamp())
)
```

This is correct as written—`state IN ('queued','running')` is present. No defect here. *(Confirming no false positive.)*

**3. Advisory lock `710037` is acquired *after* the prelude loop but the prelude itself holds workspace row locks throughout the advisory lock acquisition and the subsequent `FOR UPDATE OF w` on active workspaces**

The prelude locks up to 100 non-active workspace rows and holds those locks for the remainder of the transaction—including across `pg_advisory_xact_lock(710037)` (which can block). Any other session attempting to lock any of those same non-active workspaces (e.g., a concurrent admin soft-delete or transfer fence write) will wait behind this transaction while it is blocked on the advisory lock. Under high contention this creates a lock-escalation exposure: the advisory lock serializes all claimers, and each claimer may now hold O(100) workspace locks while waiting. This is not a correctness defect in isolation, but it is a latency/deadlock-surface regression introduced specifically by the prelude that did not exist in the original 46-line version.

---

**NONE of these are privilege, privacy, or fence-correctness defects.** The transfer fence, per-workspace one-lease, global-2-slot, and source/privacy barriers are all intact and unaffected by the prelude. The importing-workspace preservation is also correct (lifecycle `importing` is not in the suppression set).
