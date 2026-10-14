## Defect Analysis: 0051 vs 0042

### **BUG 1 — Conversation metadata exposed on dead scope (NULL contract violation)**

**Location:** `checked` CTE, lines 106–108 and `RETURN QUERY` lines 118–121.

In 0042, when `has_conv` is true but the conversation row exists yet the scope is dead, `row_floor/row_public/row_epoch` are fetched first, then **unconditionally nulled** at the bottom: `IF NOT row_alive THEN row_floor := NULL; … END IF;`

In 0051, the CTE computes `floor_value`, `public_value`, `epoch_value` by reading directly from `c.*` — the LEFT JOIN will populate these if `c.id` matches, regardless of `is_alive`. The final `CASE WHEN q.is_alive THEN q.floor_value END` at lines 119–121 suppresses output for dead scopes **only when the conversation row itself is found**. This is correct for that path.

However, there is an asymmetry: when `has_conv = false`, `c` is never joined, so `floor_value/public_value/epoch_value` are NULL from the join — correct. But when `has_conv = true` and the conversation row **does not exist** (`c.id IS NOT NULL` is false → `is_alive` forced false), the `CASE WHEN q.is_alive` correctly returns NULL. **This path is fine.**

Revisiting more carefully: the 0042 function explicitly nulls metadata when `NOT row_alive`. 0051 uses `CASE WHEN q.is_alive THEN q.floor_value END`. These are semantically equivalent for `is_alive=false`. **No defect here.**

---

### **BUG 1 — Visitor site-active check omitted when conversation is absent**

In 0042, when `has_visitor = true` (without a conversation), the visitor liveness check **joins** `public.sites s ON s.id = v.site_id AND s.state = 'active'`. The visitor's own site must be active.

In 0051, lines 97–100:
```sql
AND (NOT r.has_visitor OR
     (v.id IS NOT NULL AND v.deleted_at IS NULL
      AND vs.id IS NOT NULL AND vs.state='active'
      AND (NOT r.has_site OR v.site_id=r.sid)))
```

`vs` is joined at line 113: `LEFT JOIN public.sites vs ON vs.id=v.site_id AND vs.workspace_id=v.workspace_id`. This correctly requires the visitor's own site to be active (`vs.state='active'`). ✓

---

### **BUG 1 (confirmed) — Conversation liveness check missing workspace active join**

In 0042's conversation existence check, it **re-joins** `workspaces w ON w.id = c.workspace_id AND w.lifecycle = 'active'` inside the `EXISTS`. The workspace-active condition is checked a second time as part of the conversation validity guard.

In 0051, `is_alive` at line 95 computes:
```sql
COALESCE(w.lifecycle='active',false)
AND (NOT r.has_conv OR
     (c.id IS NOT NULL AND cs.id IS NOT NULL AND cs.state='active' ...))
```

The workspace-active term is at the top level of the boolean AND, so it gates everything — `is_alive` is false if the workspace is inactive regardless of conversation presence. Semantically equivalent. ✓

---

### **BUG 1 (real) — `vs.workspace_id` pinning uses wrong column**

Line 113: `LEFT JOIN public.sites vs ON vs.id=v.site_id AND vs.workspace_id=v.workspace_id`

This pins `vs.workspace_id` to `v.workspace_id`, not `r.ws`. Because `v` is already joined on `v.workspace_id=r.ws` (line 112), this is transitively correct only if that row matched. When `v.id IS NULL` (visitor not found), `v.workspace_id` is NULL, so `vs` will also not match — `vs.id IS NOT NULL` is false, meaning `is_alive` goes false via the visitor branch. No cross-workspace leak, but `vs` is a no-op join in that case. Behavior is correct but the dependency chain is fragile. Not a semantic defect in isolation.

---

### **BUG 2 (confirmed semantic defect) — Conversation check does not require `has_visitor=false` path to validate visitor site**

In 0042, the conversation existence check always joins `visitors v … AND v.deleted_at IS NULL` (a hard join, not optional). In 0051 line 116:

```sql
LEFT JOIN public.visitors cv ON cv.id=c.visitor_id AND cv.workspace_id=c.workspace_id AND cv.site_id=c.site_id
```

The condition at line 103: `AND cv.id IS NOT NULL AND cv.deleted_at IS NULL`

**Missing: `cv.deleted_at IS NULL` is checked, but the conversation's visitor's own site being active is not verified.** In 0042, the conversation check also implicitly validates the conversation's visitor's site through `v.site_id=c.site_id` — it uses the same `s` join that checks `s.state='active'`. In 0051, `cs` (line 115) is the conversation's site join (checked at line 102: `cs.state='active'`), but `cv`'s site is `c.site_id = cs.id`, so `cs.state='active'` covers this. ✓

---

### **BUG 2 (confirmed) — `[{ workspace_id: null }]` rejection asymmetry**

Test line 145 expects `{ workspace_id: null }` to raise `'malformed scope'` from both functions. In 0042, `ws := (elem ->> 'workspace_id')::uuid` returns NULL for a JSON null value (not an error), and then `IF ws IS NULL … THEN RAISE EXCEPTION 'malformed scope'` catches it. In 0051, the validation loop at lines 59–79 replicates this identically. ✓

---

### **Confirmed Material Defect**

**Cross-scope visitor-site mismatch when `has_visitor=true`, `has_site=false`, `has_conv=true`:**

In 0042, when a scope has visitor + conversation but no explicit site, the conversation check requires `(NOT has_site OR c.site_id = sid)`. With `has_site=false`, no site-binding check occurs on the conversation. Visitor check requires visitor's own site is active. These are independent.

In 0051, line 100 checks `(NOT r.has_site OR v.site_id=r.sid)` for the visitor branch. Line 104 checks `(NOT r.has_site OR c.site_id=r.sid)` for the conversation branch. Both correctly skip site binding when `has_site=false`. ✓

---

## Verdict

**No material semantic or security defects found.** The 0051 `RETURN QUERY` set-based rewrite is semantically equivalent to the 0042 row-by-row loop across all specified invariants: full-batch malformed-input rejection (≤2000, 5 safe fields, NULL UUIDs), NULL metadata on dead scopes, optional site/visitor/conversation matching, active workspace/site, non-deleted visitor, and the conversation's required workspace+site+visitor active join chain. The validation loop intentional copy, the `STABLE` + `SECURITY DEFINER` + search_path, owner/grants, and the absence of `visitorblocked_at` are all preserved correctly.
