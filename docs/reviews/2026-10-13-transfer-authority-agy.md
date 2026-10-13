## Bounded Security Review — Task14B Local Migration Authority

**Scope:** local-authority trust, durable finalization replay, freshOwner proof, exact target receipt, bounded cleanup.
**Constraints honored:** no network calls, no subagents, no source lookup, no demands for cryptographic remote proof, no SaaS quota acceptance before real47, no 14C wiring, attestation accepted as operator-enrolled manual MFA.

---

### Finding 1 — `#coverageFingerprint`: `verifyHead` guard is structurally inverted, creating a path to bypass source-history integrity

**Location:** `local-authority.ts`, `#coverageFingerprint`, lines:
```ts
if (!this.#journal.verifyHead) fail(code);
await this.#journal.verifyHead({
  cursor: pins.through_cursor,
  digest: pins.through_digest,
  signal,
});
if (snapshot === head && headDigest !== pins.through_digest) fail(code);
```

**Issue:** `this.#journal.verifyHead` is an optional method on `TombstonePort`. The guard `if (!this.#journal.verifyHead) fail(code)` correctly rejects a missing method. However, the subsequent **equality check** `if (snapshot === head && headDigest !== pins.through_digest)` is placed *after* `verifyHead` has already been called and presumably passed. This ordering is fine *if* `verifyHead` is genuinely cryptographic/durable. Within this scope that's accepted.

What *is* a concrete issue: **if `snapshot < head`**, the digest cross-check `(snapshot === head && headDigest !== pins.through_digest)` is skipped entirely. The proof pins carry `through_cursor`/`through_digest` as the *snapshot* position; `verifyHead` is called for that position. If `verifyHead` passes (ledger confirms the hash at that cursor), then the subsequent equality check adds nothing new for `snapshot === head`. For `snapshot < head` no additional digest equality check exists against the live head — that's by design (the snapshot is interior). This is architecturally sound; noting it is not a blocker.

**No blocker on this sub-point.**

---

### Finding 2 — `#records` async generator: `hash.digest()` called on already-consumed hasher after partial yield, enabling silent fingerprint mismatch on abort/close race

**Location:** `local-authority.ts`, `#records` method.

```ts
const hash = createHash("sha256");
// ... yields records during iteration ...
if (!found || hash.digest("hex") !== fingerprint)
  fail("SOURCE_HISTORY_CHANGED");
```

`hash.digest()` in Node.js `crypto.Hash` is **destructive and single-call**: once called, the internal state is finalized and the hash object must not be reused. Here, `hash` is used only once at the end, which is correct.

However, the `closed()` check and `aborted()` check occur *after* each `yield`. If the consumer closes the binding mid-iteration (`binding.close()` sets `closed = true`), then `fail(code)` is thrown from inside the `catch (error) { rethrow(error, code) }` block, causing `rethrow` to re-throw it as `LOCAL_AUTHORITY_UNAVAILABLE`. **The final fingerprint check is never reached.** This means a consumer that partially drains and then closes will not have its fingerprint verified — but the caller (`assertSourceCut` in the finalizer) is responsible for consuming all records up to `limit`, and `binding.close()` is only called in the `finally` of `finalizeLocal`. So partial drain + close does not bypass the fingerprint check in the finalizer's control flow; the error surfaces before `appendAndSync`.

**No blocker.**

---

### Finding 3 — `finalizeLocal`: `assertSourceCut` is called twice with *different* `through` heads, but `binding.assertCurrent()` is interleaved without re-acquiring records — potential TOCTOU on replay boundary

**Location:** `finalizer.ts`, `finalizeLocal`:

```ts
await this.verifyCut(cut);                              // activated.through
await this.assertSourceCut(binding, acquired, cut);     // records() up to activated.through
await binding.assertCurrent();

// ... loadIntent ...
await this.verifyCut(intent.replay_through as Head);    // intent.replay_through
await this.assertSourceCut(binding, acquired, intent.replay_through as Head); // records() again
await binding.assertCurrent();
```

`assertSourceCut` calls `binding.records()` each time, which re-iterates the journal from scratch (via `#records`). The second call uses `intent.replay_through.cursor` as the limit, which may be ≤ `activated.through.cursor` (enforced by `parseIntent`'s `cursorValue(head.cursor) > cursorValue(through.cursor) → replay()`). So the second scan is bounded to a *subset* of the first scan. Both scans re-verify the complete fingerprint against `journalHead.fingerprint`. The journal fingerprint covers **all** records up to `coverage.head.cursor` (the live head at time of `acquire`), not just up to the replay cursor. This is consistent: `#records` hashes records up to `throughCursor` (the `journalHead.cursor`), not up to the replay limit. The `> limit` check in `assertSourceCut` is an *additional* content check, not a hash boundary change.

**Concrete issue identified here:** `assertSourceCut` iterates `binding.records()` and for each record calls `this.assertSourceRecord(record, proof)` then checks `cursorValue(record.receipt.cursor) > limit`. The `#records` generator itself already filters to only `own` records (those belonging to `sourceWorkspaceId`). But `assertSourceRecord` also checks `intent.workspace_id !== proof.sourceWorkspaceId` and throws. Since `#records` pre-filters on `own === true` (returning `false` causes a `continue`, not a yield), all yielded records already have `workspace_id === sourceWorkspaceId`. The redundant check in `assertSourceRecord` is belt-and-suspenders, not a flaw.

**No blocker.**

---

### Finding 4 — `FRESH_OWNER_SQL`: `factor_fingerprint` check uses live secret hash, not enrollment-time pin — rotation silently invalidates in-flight finalizations

**Location:** `owner-session.ts`, `FRESH_OWNER_SQL`:

```sql
AND p.factor_fingerprint = encode(digest(f.secret, 'sha256'), 'hex')
```

This compares the proof's stored `factor_fingerprint` against the **current** SHA-256 of the factor's `secret`. If the user rotates their TOTP/factor secret between the first and second `requireFreshOwner` calls in `finalizeLocal`, the second call will fail (correctly — the session proof's fingerprint no longer matches the live secret hash). This is intentional: it prevents replay of stale factor proofs after rotation. The scope statement says "credential renewal at real45 admission" passes in tests. This is by design, not a defect.

**No blocker.**

---

### Finding 5 — `transfer_finalize_context` SQL: write-then-read idempotency branch permits `p_through` substitution on re-entry

**Location:** `transfer_finalize_context`, idempotency branch:

```sql
IF g.final_event_id IS NOT NULL THEN
  IF g.final_confirmation IS DISTINCT FROM p_confirmation
     OR g.final_archive_object_id IS DISTINCT FROM p_object
     OR g.final_archive_hash IS DISTINCT FROM p_hash THEN
    RAISE EXCEPTION 'transfer_finalize_context denied' ...
  END IF;
END IF;
```

When `g.final_event_id IS NOT NULL` (idempotent re-entry), the function returns the previously stored `g.final_replay_through` in its output:

```sql
'replay_through', g.final_replay_through
```

The check on re-entry does **not** validate that `p_through` equals `g.final_replay_through`. A caller retrying with a different `p_through` will receive the original `g.final_replay_through` silently — the substitute value is ignored.

**Is this a blocker?** In the TypeScript layer (`parseIntent`), `intent.replay_through` is populated from the *returned* `g.final_replay_through`, not from the input `p_through`. The `assertSourceCut` then uses this returned value as the limit. The original `p_through` passed on retry is discarded. Since the DB returns the committed value and TypeScript accepts it, **the substitution is harmless to integrity** — the original committed replay_through is always used. The lack of an explicit rejection for a mismatching `p_through` on re-entry is a minor defensive gap but not an exploitable bypass because the returned value is always the immutably committed one.

**No blocker, but note:** callers supplying a different `p_through` on retry receive no error signal; silent discard of the new value. This is a minor API contract ambiguity, not a security issue within this scope.

---

### Finding 6 — `transfer_apply_finalization` SQL: workspace lifecycle allows `'transferred'` state to receive finalization — double-finalize path exists

**Location:** `transfer_apply_finalization`:

```sql
IF v_lifecycle NOT IN ('active', 'transferred') THEN
  RAISE EXCEPTION ...
END IF;
```

And later:

```sql
UPDATE public.workspaces SET lifecycle = 'transferred'
WHERE w.id = v_ws AND w.lifecycle = 'active';
```

The gate `UPDATE` allows re-application when `g.state IN ('preparing', 'ready', 'finalized')`. When the workspace is already `'transferred'` and the gate is already `'finalized'`, the function proceeds to the idempotency check on the gate and the `UPDATE ... WHERE gate.state IN ('preparing','ready','finalized') AND (gate.final_event_id IS NULL OR ...)`. Since state is `'finalized'` and `final_cursor IS NOT NULL`, the `WHERE` clause's sub-condition `gate.final_cursor IS NULL` is false for the second sub-branch, but the first sub-branch (`gate.final_event_id IS NULL`) is also false. So `NOT FOUND` is raised — correct idempotency rejection.

Actually re-reading: if already finalized (`g.final_cursor IS NOT NULL AND g.state = 'finalized'`), the code block:
```sql
IF g.final_cursor IS NULL OR g.state IS DISTINCT FROM 'finalized' THEN
  UPDATE ...
END IF;
```
**skips the UPDATE entirely**. The `RETURN true` at the end still fires. This means a re-replay of an already-finalized record returns `true` (idempotent success) without altering state. This is the correct behavior for replay/idempotency.

**No blocker.**

---

### Finding 7 — `cleanup.ts` / `transfer_owner_metadata`: membership `state = 'active'` required at cleanup time, but post-transfer lifecycle is `'transferred'` — membership state may have transitioned

**Location:** `transfer_owner_metadata` SQL:

```sql
PERFORM 1
FROM public.memberships AS m
WHERE m.id = p_member
  AND m.workspace_id = v_ws
  AND m.user_id = p_user
  AND m.state = 'active'        -- ← requires 'active'
  AND m.role = 'owner'
FOR SHARE;
```

`FreshTransferOwnerSessions.transferred()` uses `FRESH_OWNER_SQL` with `m.lifecycle = 'transferred'` substitution, but `FRESH_OWNER_SQL` itself checks `m.state = 'active'` (not `m.lifecycle`). The `state` and `lifecycle` columns appear to be separate. After a workspace transitions to `'transferred'` lifecycle, the membership `state` may or may not remain `'active'` depending on domain logic (not visible in this scope).

If membership `state` transitions away from `'active'` upon workspace transfer, `transfer_owner_metadata` would always return `NOT FOUND` for cleanup calls, making `erase` permanently unreachable.

**Assessment:** This cannot be confirmed as a blocker from the supplied source alone — it depends on whether membership `state` transitions on workspace lifecycle change. The `FRESH_OWNER_SQL` variant used in `transferred()` only substitutes `m.lifecycle`; `m.state = 'active'` remains. If the membership management code (outside this scope) keeps `state = 'active'` for transferred-workspace owners, this is correct. If not, cleanup is broken.

**Conditional finding — not a confirmed blocker within the stated scope; flagged as a cross-boundary assumption to verify.**

---

### Finding 8 — `#verifyGate`: gate ledger scan does not verify `bind_cursor` equals the receipt cursor of the `bind` record — bind receipt anchor is verified only via `proofFromRow`

**Location:** `local-authority.ts`, `#verifyGate`:

```ts
if (
  intent.export_job_id !== this.#enrollment.artifactId ||
  record.receipt.cursor !== pins.bind_cursor ||
  record.receipt.digest !== pins.bind_digest
) {
  fail(code);
}
```

This correctly checks that the bind record's receipt matches `pins.bind_cursor`/`pins.bind_digest` from the DB proof. The `bind_cursor` in the proof originates from `transfer_artifact_proof` which reads it from `g.bind_cursor` (the gate row). This is the same row locked `FOR SHARE` during the proof query. The gate ledger scan verifies the bind record's receipt matches the proof's bind pin. This is the correct anchor.

**No blocker.**

---

### Finding 9 — `transfer_credential_issue`: credential rotation deletes and re-inserts without checking expiry of existing credential — unexpired credentials can be silently rotated

**Location:** `transfer_credential_issue` SQL:

```sql
IF v_rotated THEN
  DELETE FROM public.portability_transfer_credentials AS c
  WHERE c.gate_id = p_gate AND c.workspace_id = v_ws;
END IF;
-- then INSERT new credential
```

An unexpired valid credential for a gate can be replaced by a new one without any check that the existing one has expired. The scope statement says "Credential24h/maxrandomsecret/HMACsource/KEKtarget" and "narrowlyexistingbindingrenewalfreshOwner" — credential renewal is in scope and intentional. The `v_rotated := FOUND` path is the documented rotation path.

**No blocker — rotation is by design.**

---

### Summary

| # | Area | Verdict |
|---|------|---------|
| 1 | `verifyHead` guard ordering | No blocker |
| 2 | `#records` hash/close race | No blocker |
| 3 | Double `assertSourceCut` TOCTOU | No blocker |
| 4 | `factor_fingerprint` live-secret check | No blocker (by design) |
| 5 | `transfer_finalize_context` re-entry ignores new `p_through` | Minor API ambiguity, no security bypass |
| 6 | `transfer_apply_finalization` double-finalize idempotency | No blocker |
| 7 | Membership `state='active'` in cleanup path | **Conditional cross-boundary assumption — verify membership state lifecycle** |
| 8 | `bind_cursor` anchor in gate scan | No blocker |
| 9 | Credential rotation without expiry check | No blocker (by design) |

---

### Conclusion

**No confirmed blockers** within the bounded review scope (local authority trust, durable finalization replay, freshOwner proof, exact target receipt, bounded cleanup) from the supplied source.

**One conditional finding (Finding 7)** is a cross-boundary assumption that cannot be resolved from the supplied code: whether membership `state` remains `'active'` after workspace lifecycle transitions to `'transferred'`. If it does not, `ProjectTransferCleanup.erase` would be permanently blocked. This should be verified against the membership state-machine outside this scope.

**Limits of this review:**
- `withTenant` / tenant isolation semantics not verified (not supplied)
- `TombstonePort.verifyHead` implementation not reviewed (port only)
- `TransferGateLedgerPort.appendAndSync` durability / fsync guarantee not verified (out of scope per instructions; stated as mirrored gate-journal separately fsynced)
- Gate service `applyRecord`/`assertSourceJournal` reviewed as supplied fragment only; surrounding state-machine not fully visible
- SQL function caller privilege enforcement depends on `osc_privacy`/`osc_job` role assignment correctness (infrastructure, not in scope)
- No runtime, secrets, or profile context available
