## Concrete Defects Introduced

### 1. Stale actor used for authorization after `refresh()`

**OLD**: `conn.refresh()` ran first, then `const actor = conn.actor!` captured the post-refresh actor for both the `heads.query` and `chat.getConversation` call.

**NEW**: `const scope = conn.actor` is captured *before* `conn.refresh()`. The `heads.query` runs under `scope` (pre-refresh actor), which may carry an expired/revoked workspace identity. After `refresh()` runs, `const actor = conn.actor!` is re-read for `chat.getConversation` — but if `refresh()` rotated `conn.actor` (e.g. membership changed, workspaceId changed), then `scope.workspaceId` used in the query and the identity checks (`row.workspace_id !== scope.workspaceId`) diverges from the actor that will actually be authorized downstream. The cursor decision (`scope.kind === "visitor"`) is also made on the stale identity.

**Impact**: A member demoted to visitor (or vice versa) between connection and hint delivery could receive `member_seq` (higher privilege cursor) based on their old role, while `chat.getConversation` authorizes the new role. This is a TOCTOU on the actor kind/workspaceId.

---

### 2. Early-exit cursor check uses `scope` but send uses `actor` — they can diverge

The early-exit `BigInt(cursor) <= BigInt(subscription.lastCursor)` guard and the `cursor` value itself are derived from `scope.kind` (pre-refresh). The final `send()` uses `actor.kind` (post-refresh). If `refresh()` changes `conn.actor.kind` (visitor↔member), the cursor branch selected for the early-exit does not match the branch selected for the payload:

```
cursor  = scope.kind === "visitor" ? row.public_seq : row.member_seq  // OLD role
send(…) = actor.kind === "visitor" ? public_seq     : member_seq      // NEW role
```

A visitor promoted to member passes the early-exit on `public_seq`, but sends `member_seq`. A member demoted to visitor passes the early-exit on `member_seq` (which may be ahead), but sends `public_seq`, potentially re-sending already-delivered public events.

---

### No other defects found.

The generation/subscription/closed guard, `privacyAllows`, the second cursor guard before send, the 1008 close on catch, and the skip-refresh-when-no-data optimization itself are all structurally sound given the stated invariants.

## Resolution

Actual AGY/Claude review completed in18.87seconds with exit0. The two findings describe the same hypothesized actor-kind/workspace rotation. Current refresh cannot rotate either field: visitor assertCurrent does not assign an actor; member getMember receives the fixed connection workspace and always returns kind member, updating only current membership/permissions. Member demotion is a role change, never a conversion to visitor. The proposed cross-kind leak is therefore not reachable in this implementation. A defensive post-refresh kind/workspace comparison now makes the connection binding explicit and returns before accessing a conversation or sending a cursor if a future change violates it. Changed heads retain fresh authorization, conversation permission, generation/subscription/closed and privacy-proof checks. Unchanged heads send no data; the independent5000ms idle auth/lease timer remains intact.

The real idle RED observed two renewals versus one expected, then GREEN passed and verified session revocation closes1008within5500ms. Current cross-replica, credentials, held snapshots, privacy and admission races are checked together; final execution evidence is recorded separately.
