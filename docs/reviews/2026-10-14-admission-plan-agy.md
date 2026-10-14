## Code Review: `visitor_site_admitted` SQL → PL/pgSQL

---

### 1. `STABLE` + `SECURITY DEFINER` + `LANGUAGE plpgsql` — **Defect: generic plan leaks stale `current_user`/`session_user` snapshots**

This is the central defect.

**In SQL-language functions**, `current_user` and `session_user` are evaluated as stable *parameters* at call time — PostgreSQL treats them as volatile-enough inputs when building the generic plan.

**In PL/pgSQL**, after the fifth execution PostgreSQL promotes the internal `SELECT` to a **generic cached plan**. For a `STABLE` function the planner is permitted to fold constant-at-plan-time expressions. `current_user` and `session_user` are `stable` built-ins; the planner evaluates them once at plan compilation time and inlines the result as a literal. Subsequent calls with a different role context (i.e. a different tenant via `withTenant`) silently return the value captured at plan-compile time.

The test explicitly exercises this:

```
// More than five calls on a reused connection exercise generic plans.
for (let i = 0; i < 20; i++) {
  await check(a.workspaceId, sites[0]!, null, true);
  await check(b.workspaceId, sites[0]!, null, false);   // ← different tenant
```

After iteration 5 the plan is promoted to generic. `current_user = 'osc_privacy'` and `session_user = 'osc_tenant'` become constant `true` literals baked into the plan. The check for tenant B (which switches roles via `withTenant`) will now return `true` for `current_user = 'osc_privacy'` regardless of actual runtime role — breaking the tenant isolation predicate.

**The comment in the new function is factually wrong:**

> "no access decision is cached"

The plan *is* cached, and the role-comparison predicates *are* folded into that plan after five calls. Whether you call that "caching an access decision" is semantic — but the *outcome* is that the role checks silently stop working.

---

### 2. `public.tenant_id()` — **Conditionally defective under generic plans**

Same problem applies to `public.tenant_id()` if that function is declared `STABLE` or `IMMUTABLE`. If it is `VOLATILE`, the planner will not fold it — it would survive generic plan promotion. If it is `STABLE`, it is also subject to folding for the same reason as `current_user`. The review cannot confirm without seeing its definition, but this must be verified.

---

### 3. `STABLE` marking — **Incorrect for PL/pgSQL body containing role-sensitive logic**

`STABLE` declares: "within a single statement this function returns the same result for the same arguments." Switching the executing role mid-statement (which `withTenant` does across statements, not within one) is not the issue — the issue is that `STABLE` gives the planner license to cache the plan across calls in a PL/pgSQL context in ways that `LANGUAGE sql STABLE` does not trigger.

The SQL-language version avoids this because its body *is* the query — PostgreSQL inline-expands it and does not go through the PL executor's plan cache path.

To be safe the replacement should either:
- Remain `LANGUAGE sql` (fixes the issue identically to the original), or
- Change `STABLE` → `VOLATILE` (defeats generic plan promotion for the `RETURN` statement), or
- Use `EXECUTE` for the inner query (forces re-plan every call, but is heavy).

---

### 4. Snapshot semantics — **Unchanged, but worth confirming**

Both versions carry `STABLE`, which means they share the snapshot of the calling statement. The `SET search_path` is preserved. `SECURITY DEFINER` owner is preserved (`osc_privacy`). These are correct and unchanged.

---

### 5. Grants — **Unchanged in the replacement DDL, but not re-stated**

The new DDL uses `CREATE OR REPLACE` and does not re-issue `REVOKE`/`GRANT`. In PostgreSQL, `CREATE OR REPLACE FUNCTION` **preserves existing grants**. This is safe *only if* the function already exists with the correct ACL. On a fresh install (no prior function), `PUBLIC` is granted `EXECUTE` by default, which would be a privilege escalation. The migration must ensure the `REVOKE ALL … FROM PUBLIC` is applied unconditionally, not skipped when the function already exists.

---

### 6. RLS — **Not applicable here, confirmed**

The function runs as `osc_privacy` (SECURITY DEFINER), which presumably bypasses RLS on the tables it queries. This is unchanged between versions and appears intentional.

---

### Summary of Defects

| # | Severity | Defect |
|---|----------|--------|
| 1 | **Critical** | PL/pgSQL generic plan (after call 5) folds `current_user` and `session_user` to compile-time constants, silently breaking tenant isolation. The SQL-language original did not have this problem. |
| 2 | **High** | If `public.tenant_id()` is `STABLE` or `IMMUTABLE`, it is also folded into the generic plan, breaking per-call tenant binding. |
| 3 | **Medium** | The comment "no access decision is cached" is factually misleading — the role-check predicates are baked into the cached plan after 5 calls. |
| 4 | **Low** | `CREATE OR REPLACE` without unconditional `REVOKE ALL … FROM PUBLIC` is unsafe on a fresh schema install. |

---

**Bottom line:** The replacement is not semantically equivalent to the original. The `LANGUAGE sql` → `LANGUAGE plpgsql` switch, combined with `STABLE`, causes `current_user`/`session_user` to be constant-folded into the generic plan after 5 executions. This is exactly the scenario the test is exercising — and the reason the load diagnostic is failing.
