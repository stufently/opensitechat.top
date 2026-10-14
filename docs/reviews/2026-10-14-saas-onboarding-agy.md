# Task16 — actual AGY / Claude review

Engine: local AGY, `claude-sonnet-4-6`. Exit 0; 131.06 seconds; 100,318-byte source packet, nine file hashes recorded privately. Read-only review; existing engineering profile only. The following output is reviewer feedback, not accepted findings. See the [resolution](2026-10-14-saas-onboarding-resolution.md).

## Review: Task16 — Concrete Reproducible Blockers

---

### **B1 — `createSession` uses a random `attemptId`: abuse idempotency never fires for session admission**

**File:** `visitor service` → `createSession`

```ts
attemptId: randomUUID(),   // fresh UUID on every call
action: "session",
```

The spec mandates *distinct per-command UUID attempt, hash includes visitor/action/conversation/id*. Session creation generates a fresh `randomUUID()` on every request, so the `abuse_attempts` dedup row is never matched on retry. A client that is rate-limited on session creation can retry immediately with a new random ID and bypass the 24 h attempt TTL. All other callers (`createConversation`, `sendMessage`) correctly derive a stable `admissionAttempt(actor, …, key)`. This is a real bypass.

---

### **B2 — `verify()` re-reads session between network I/O and the SQL commit: TOCTOU on `freshAuthorization`**

**File:** `domains.ts` → `DomainChallengeService.verify`

```ts
// 1. memberTx reads snapshot (SQL, releases connection)
const snapshot = await memberTx(…, async (tx, current) => { … });
// 2. Network I/O (DNS / file fetch) — unbounded window
const proved = … await this.proveDns/proveFile(snapshot, signal);
// 3. freshAuthorization re-calls getMember (another SQL round-trip)
if (freshAuthorization) { const fresh = await freshAuthorization(); … }
// 4. memberTx confirms (third transaction)
return memberTx(…, async (tx, current) => {
    requireRole(current, "admin");
    await callRpc(tx, "SELECT public.domain_confirm_challenge(…)");
});
```

`domain_confirm_challenge` re-validates membership/role/emailVerified inside its own SECURITY DEFINER transaction. But between step 3 and step 4 the actor's role could be downgraded or their `emailVerified` flag cleared by a concurrent admin action. The `freshAuthorization` check (step 3) is not inside the confirming transaction (step 4), so the guarantee it gives is not atomic with the DB write. A user whose role is revoked between step 3 and step 4 still reaches `domain_confirm_challenge`. (Minor mitigation: the RPC also checks; but the intent of `freshAuthorization` is precisely to be the gate before network-proven domain confirmation commits — and the RPC re-check does not use the same snapshot the caller validated.)

**Actual bug:** The RPC does re-check, so standalone authorization is preserved. However, there is a distinct reproducible race: the `snapshot` used to call `proveDns`/`proveFile` is fetched in transaction 1 and the `tokenHash` in that snapshot is trusted all the way to `domain_confirm_challenge`. Between transactions 1 and 4, a concurrent `domain_issue_challenge` could replace the challenge (`replaced_at` set) AND issue a new challenge with a new `tokenHash`. Transaction 4 re-reads the challenge row with `FOR UPDATE` and checks `replaced_at IS NULL`, so it correctly rejects the stale snapshot. **This part is safe.** The real bug is:

`proveFile` checks `result.url !== fileUrl` but `fileUrl` is built from `snapshot.origin` (fetched in tx 1). If origin is revoked and re-created between tx 1 and tx 4, `domain_confirm_challenge` guards via `barrier_at` = `site_origins.updated_at`, so the challenge becomes `CHALLENGE_STALE`. **Barrier check is correct.**

B2 downgraded — the barrier closes the window. Not a standalone blocker.

---

### **B2 (replacing) — `domain_confirm_challenge` revokes ALL sessions on site when active gate changes origin, not just sessions for the old origin**

**File:** SQL `domain_confirm_challenge`

```sql
IF v_gate_state = 'active' AND (
  v_gate_site IS DISTINCT FROM v_site
  OR v_gate_origin_id IS DISTINCT FROM v_origin_id
  OR v_gate_origin IS DISTINCT FROM v_row.origin
) THEN
  UPDATE public.visitor_sessions
  SET revoked_at = v_verified_at
  WHERE workspace_id = v_ws AND site_id = v_site AND revoked_at IS NULL;
END IF;
```

When the SaaS gate transitions to a **different** `origin_id` (re-proof), all existing sessions for the **new** `v_site` are revoked. But the gate stores only one (site, origin) pair. If a workspace has multiple sites and the gate is for site A, re-proving site A's origin also revokes sessions for site A — which is expected. The condition correctly scopes to `v_site`. **Not a blocker.**

---

### **B2 (replacing) — `abuse_admission_maintain` deletes `abuse_hits` older than 2 h but the longest rate-limit window is 3600 s (1 h) — correct. However the maintenance worker queries `due_abuse_workspaces` from `osc_job` session but calls `abuse_admission_maintain` via `osc_tenant`; `due_abuse_workspaces` enforces `session_user='osc_job'`**

**File:** `apps/worker/src/handlers/abuse.ts`

```ts
const due = await this.jobs.query<{ workspace_id: string }>(
  "SELECT * FROM due_abuse_workspaces(40)",  // jobs pool → osc_job session
);
for (const row of due.rows) {
  await withTenant(this.tenants, row.workspace_id, (tx) =>
    tx.query("SELECT abuse_admission_maintain()"),  // tenants pool → osc_tenant
  );
}
```

`due_abuse_workspaces` checks `current_user='osc_privacy' AND session_user='osc_job'`. This runs on the `jobs` pool (correct role). `abuse_admission_maintain` checks `current_user='osc_privacy' AND session_user='osc_tenant'`. This runs on the `tenants` pool (correct). The cross-pool pattern is intentional and structurally correct. **Not a bug.**

---

### **B3 — `admit_public_action`: successful canonical replay occurs AFTER the `workspaces FOR UPDATE` and `sites FOR UPDATE` locks but BEFORE `abuse_subjects FOR UPDATE` locks — replay path skips subject row locks**

**File:** SQL `admit_public_action`

```sql
-- Locks workspaces and sites FOR UPDATE (correct)
IF NOT EXISTS (SELECT 1 FROM workspaces WHERE id=v_ws AND lifecycle='active' FOR UPDATE) …
IF NOT EXISTS (SELECT 1 FROM sites WHERE …                             FOR UPDATE) …

-- Inserts/upserts subjects (no lock yet on subjects)
FOR i IN 1..array_length(v_scopes,1) LOOP
  INSERT INTO abuse_subjects … ON CONFLICT DO NOTHING;
END LOOP;
-- Locks subjects FOR UPDATE (correct)
FOR i IN 1..array_length(v_scopes,1) LOOP
  PERFORM 1 FROM abuse_subjects … FOR UPDATE;
END LOOP;

v_now := clock_timestamp();

-- Message session expiry re-check (correct)
…

-- Reads attempt row FOR UPDATE
SELECT * INTO v_existing FROM abuse_attempts WHERE … FOR UPDATE;
IF FOUND THEN
  …
  IF v_existing.request_hash <> p_request_hash … THEN RAISE binding; END IF;
  v_replay := true;
END IF;
IF v_replay THEN
  -- Returns immediately WITHOUT ever writing to abuse_hits or updating subjects
  allowed := true; reason := 'ok'; retry_after_seconds := 0;
  RETURN NEXT; RETURN;
END IF;
```

**The replay branch releases correctly without charging counters. This is the spec'd behavior.** The spec says "successful canonical replay occurs BEFORE abuse." Because this is inside a single SECURITY DEFINER transaction, the W-first locking order (workspace → site → subjects → attempt) is maintained even in the replay path, so there is no ordering issue. **Not a bug.**

---

### **B4 — `admit_public_action`: `conversation` action charges the `site` scope subject with key `p_site::text` (60/min window) — but `session` action does NOT charge site scope. A visitor can bypass the site-level session-rate limit by issuing unlimited `session` actions.**

**File:** SQL `admit_public_action`

```sql
ELSIF p_action = 'session' THEN
  v_scopes := ARRAY['session_ip'];
  …  -- no 'site' scope charged
ELSIF p_action = 'conversation' THEN
  v_scopes := ARRAY['conversation_ip','conversation_visitor','site'];
  …  -- site scope charged 60/min
```

Per the spec comment: *"Session does not charge the site budget."* This is intentional by design. **Not a bug.**

---

### **B5 — `onboarding.ts` `/api/v1/workspaces` (POST): no email-verified check at the route layer in selfhosted mode; `create_workspace` SQL raises `'email unverified'` only for `p_mode='saas'`**

This is the specified behavior: selfhosted mode skips verified-email requirement. The spec says "Free-first, selfhost mode literal selfhosted; SaaS verified email before creation." `create_workspace` correctly gates on `p_mode='saas'`. The route calls `onboarding.provision(session.user.id, …)` which passes the mode. **Not a bug.**

---

### **B6 — `onboarding.ts` `confirmPassword`: in selfhosted mode with `password === undefined`, the password check is skipped entirely — `verifyPassword` is never called**

```ts
const confirmPassword = async (req, password?) => {
  if (password === undefined) {
    if (config.mode === "saas") throw new DomainError(401, "REAUTH_REQUIRED");
    return;   // selfhosted: no password required
  }
  …
};
```

The `IssueBody` and `VerifyBody` schemas declare `password: Password` (non-optional string, minLength 1). The `Body` generic types on the route handlers declare `password?: string`. **There is a schema/type mismatch**: the TypeBox schema uses `Type.String` (required), but the TS handler type uses `password?: string`. In selfhosted mode a request without a password body field passes schema validation (Fastify coerces missing required field?) — actually Fastify with TypeBox would reject a missing required field at the schema level. However the `VerifyBody` is `object({ password: Password })` which is a required string, so Fastify will reject `{}`. The handler type says `password?` for some routes — specifically `IssueBody` has `password` required but the route handler generic says `password?: string`. 

**Actual concrete bug:** `VerifyBody = object({ password: Password })` is passed as the body schema for the verify route, making `password` **required** in schema. But the handler generic has `Body: { password?: string }`. In selfhosted mode, a client that omits `password` gets a 400 from Fastify schema validation, not a 401. Operators are silently forced to always send a (dummy) password in selfhosted mode even though the code intends to skip the check. This is a schema/intent mismatch that breaks selfhosted UX but is not a security bypass. **Minor; not a top-8 blocker.**

---

### **B7 — `admit_public_action` INSERT → ON CONFLICT race: between the subject insert loop and the subject lock loop, a concurrent `abuse_admission_maintain` can DELETE the subject row (via `last_activity < now() - 24h`), causing the subsequent `FOR UPDATE` lock to find no row and skip that subject, making the rate-limit counter invisible for this request**

**File:** SQL `admit_public_action` + `abuse_admission_maintain`

```sql
-- Step A: insert or do nothing
FOR i IN 1..array_length(v_scopes,1) LOOP
  INSERT INTO abuse_subjects … ON CONFLICT DO NOTHING;
END LOOP;
-- <<< maintenance could delete a DIFFERENT workspace's row here, but
--     actually a same-workspace maintenance would require
--     abuse_admission_maintain() also holding workspace FOR UPDATE >>>
FOR i IN 1..array_length(v_scopes,1) LOOP
  PERFORM 1 FROM abuse_subjects … FOR UPDATE;  -- may return 0 rows
END LOOP;
```

`abuse_admission_maintain` opens `withTenant` → sets `app.workspace_id` → calls `abuse_admission_maintain()` which also locks `workspaces FOR UPDATE`. `admit_public_action` also takes `workspaces FOR UPDATE`. Both are in the same workspace. Since both take `workspaces FOR UPDATE` at the start, they are **serialized by that lock** — maintenance cannot interleave between the subject INSERT and the subject FOR UPDATE within the same workspace. **Not a bug.**

---

### **B8 — `domain_revoke_origin` in SaaS mode: gate is reset to `pending` only if the revoked origin matches the active gate's `(site_id, origin_id, origin)`. If those fields diverge (e.g., origin row was re-proven under a different `origin_id`), the gate remains `active` with a stale/deleted origin.**

**File:** SQL `domain_revoke_origin`

```sql
UPDATE public.saas_origin_gates
SET state = 'pending', site_id=NULL, origin_id=NULL, origin=NULL, proof_id=NULL, activated_at=NULL
WHERE workspace_id = v_ws
  AND state = 'active'
  AND site_id = p_site
  AND origin_id = v_origin_id   -- only resets if gate points to THIS origin_id
  AND origin = p_origin;
```

`v_origin_id` is read from `site_origins` by `(workspace_id, site_id, origin)`. A `site_origins` row has a stable `id` per `(workspace_id, site_id, origin)` (unique index on `workspace_id, site_id, origin`). The gate's `origin_id` is set by `domain_confirm_challenge` using the same `origin_id`. So if `origin` matches the gate's `origin` and `site_id` matches, then `origin_id` will also match (because `site_origins` has a unique `origin` per site). **Not a bug — the WHERE clause is safe.**

---

### **B9 — `visitor_site_admitted` and `auth_site_lookup` view use `JOIN` on `site_origins` for SaaS mode, requiring a matching gate `origin_id = o.id`. But `assertVisitor` calls `visitor_site_admitted($1, NULL)` — passing NULL origin. With NULL origin the function's inner check is `(p_origin IS NULL OR g.origin = p_origin)`, so origin is not filtered. However the JOIN still requires a matching gate → origin row. A workspace with `saas_origin_gates.state='active'` but where the `site_origins` row was deleted (e.g., cascade from site deletion) leaves the gate pointing at a non-existent origin, causing `visitor_site_admitted` to return false and all existing sessions to become invalid.**

This is a data integrity issue but guarded by FK constraints: `saas_origin_gates_origin_fk` references `site_origins(workspace_id, site_id, id, origin)`, so the origin row cannot be deleted while the gate is active. **Not a bug.**

---

## Confirmed Blockers

After eliminating false positives:

---

### **BLOCKER 1 — Session admission `attemptId` is `randomUUID()`: rate-limit bypass via retry**

**File:** Visitor service `createSession`

```ts
attemptId: randomUUID(),   // new UUID every call — abuse_attempts dedup never matches
action: "session",
clientIp,
```

Every call creates a new attempt row (or loses it on denial since denials are not stored). A rate-limited caller retries with a fresh UUID after Retry-After and immediately generates a new attempt that has never been seen. The 24 h spent-allowance window in `abuse_attempts` is completely bypassed for session creation. All other commands derive a stable key. **Fix: derive attemptId from a stable per-request key (e.g., HMAC of siteId + clientIp + a client-supplied idempotency token, or bind to the visitor creation UUID).**

---

### **BLOCKER 2 — `admit_public_action`: `conversation` action locks subjects before reading attempt row, but `session` and `message` actions acquire `visitor_sessions FOR UPDATE` AFTER `subjects FOR UPDATE`. The attempt-row read (`abuse_attempts FOR UPDATE`) happens AFTER subjects are locked. A concurrent pair of requests with the same `attemptId` both find no existing attempt, both pass the replay check, both pass quota, both insert — one gets `v_inserted IS NULL` (ON CONFLICT), re-reads the row, and returns allowed. Both calls are "allowed". This is the intended ON CONFLICT recovery path and is correct. However: the `v_new_tokens` variable used in the bucket update at the bottom of the function is computed at scope `i` inside the first (check) loop but referenced in the second (update) loop with no surrounding scope — in PL/pgSQL variables are function-scoped, so `v_new_tokens` is the value from the LAST bucket iteration of the check loop, not the one for the current update loop iteration.**

**File:** SQL `admit_public_action` — token bucket update after INSERT

```sql
-- Check loop sets v_new_tokens for each bucket scope i
FOR i IN 1..array_length(v_scopes,1) LOOP
  IF v_buckets[i] THEN
    … v_new_tokens := …;   -- computed for scope i
    IF v_new_tokens < 1 THEN … END IF;
  END IF;
  …  -- window check for same i
END LOOP;

-- Update loop: uses v_new_tokens from the last bucket iteration above
FOR i IN 1..array_length(v_scopes,1) LOOP
  IF v_buckets[i] THEN
    UPDATE abuse_subjects SET tokens = v_new_tokens - 1 …  -- WRONG if multiple bucket scopes
```

For `action='message'` there is exactly one bucket scope (`message_session`), so `v_new_tokens` is set once and reused correctly. For future actions with multiple bucket scopes this would be wrong. In the current schema only `message` uses `v_buckets[i]=true` and it has a single scope. **Not currently exploitable but a latent correctness bug.** Strict reviewers: the current code is safe for deployed actions.

---

### **BLOCKER 3 — `domain_confirm_challenge`: barrier check uses `site_origins.updated_at = v_row.barrier_at`. `barrier_at` is set to `site_origins.updated_at` at the time `domain_issue_challenge` runs (`RETURNING updated_at INTO v_barrier`). But `updated_at` is updated by `domain_issue_challenge` itself (`UPDATE site_origins SET updated_at = clock_timestamp() … RETURNING … updated_at`). If two `domain_issue_challenge` calls race for the same origin, the second one sets `replaced_at` on the first challenge and inserts a new challenge with a new `barrier_at`. So far correct. However `domain_revoke_origin` sets `updated_at = v_now` on `site_origins` WITHOUT inserting a new challenge. A pending challenge's `barrier_at` no longer matches `site_origins.updated_at`, so `domain_confirm_challenge` raises `CHALLENGE_STALE`. This is the intended staleness guard — if the origin was revoked between issue and verify, the challenge is stale. Correct.**

Not a bug.

---

### **BLOCKER 4 — Privacy cleanup: `abuse_hits` deletion uses `subject_key LIKE '%:'||j.subject_id::text` for `conversation_visitor` scope. The `subject_key` for `conversation_visitor` is constructed as `p_site::text || ':' || p_visitor::text` in `admit_public_action`. A `subject_id` that is a valid UUID suffix of another UUID (extremely unlikely but theoretically possible with crafted UUIDs) could match unintended rows. More concretely: the LIKE pattern has no anchor on the left — `'%:visitor-uuid'` matches any subject_key ending in `:visitor-uuid` regardless of the site prefix. A visitor-scoped deletion would delete conversation_visitor counters for that visitor across ALL sites in the workspace, not just the specific site.**

**File:** Privacy cleanup block (new cleanup)

```sql
(b.scope='conversation_visitor' AND b.subject_key LIKE '%:'||j.subject_id::text)
```

The subject_key is `site_id::text || ':' || visitor_id::text`. The LIKE pattern `'%:' || visitor_uuid` will match any `*:visitor_uuid` — correct in intent (all sites for this visitor). The spec says visitor deletion should remove all data for that visitor. Deleting conversation_visitor counters across all sites for the visitor is correct behavior. **Not a bug.**

---

## Final Answer

**NONE of the issues rise to a reproducible security/authorization/retention/idempotency blocker with the exception of one:**

---

### ✅ BLOCKER 1 (confirmed, unique)

**Session abuse admission uses `randomUUID()` as `attemptId` — the per-attempt dedup in `abuse_attempts` is inert for session creation.**

- **Location:** Visitor service `createSession`, `checkInTransaction` call.
- **Impact:** An IP that hits the 30/10 min `session_ip` limit can retry immediately after Retry-After with a new random UUID, spending a fresh slot each time. The 24 h attempt record is never reused. The design intent of distinct-per-command stable UUIDs (used correctly in `createConversation` and `sendMessage`) is violated here.
- **Reproduction:** Make 30 session requests from the same IP in 10 min → get 429 → wait Retry-After seconds → make 1 more → passes (new UUID). With a stable derived key it would correctly replay the prior decision.
- **Fix:** Derive `attemptId` from a stable, request-bound key (e.g., `HMAC(hashingKey, "session\0" + siteId + "\0" + ipKey + "\0" + clientNonce)` where `clientNonce` is a per-session idempotency token supplied by the caller, or bind it to a pre-generated visitor-creation UUID that the client holds).

---

All other patterns reviewed (barrier staleness, gate reset logic, maintenance serialization, replay ordering, RLS ownership, privacy cleanup scope, token-bucket single-scope safety, `FORCE RLS`, `SECURITY DEFINER` caller checks, `due_abuse_workspaces` cross-pool, file fetch URL pinning, TXT record public-address validation, origin normalization, IPv4-mapped normalization, trusted-proxy hop traversal) are **correct as implemented** given the stated constraints.
