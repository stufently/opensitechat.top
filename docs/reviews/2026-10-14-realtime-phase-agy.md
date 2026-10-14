## Code Review

I'll analyze the change carefully for concrete defects only.

---

### ✅ Intent is sound

Moving per-connection refresh scheduling into the existing 50 ms privacy sweep is a valid approach. The high-level logic — skip unauthenticated/closed/revoked, skip if not yet due, advance the due time before async work — is correctly structured.

---

### 🐛 Defect 1 — `conn.revoked` is checked but never set before the async completes

In the NEW code:

```js
if (!conn.actor || conn.closed || conn.revoked) continue;
```

The `.catch` handler calls `conn.socket.close(1008, ...)` but does **not** set `conn.revoked = true` (or equivalent). Depending on how the rest of the system works, the socket close event may eventually remove the connection from `clients`, but:

- If socket teardown is asynchronous and there is any lag between the `.close()` call and the connection being removed from `clients`, the **next** sweep (50 ms later) will see `conn.revoked` still `false` (or whatever its sentinel is), `conn.closed` still `false`, and `conn.nextRefreshAt` already advanced 4900 ms — so it **won't** redundantly fire. That part is fine.

However if `revoked` is intended as a guard, the catch path never marks it, making the guard on `conn.revoked` **dead code** in this path — the `.catch` fires `socket.close` and relies entirely on the connection being pruned from `clients` before the next due time. If pruning has any delay > 4900 ms (e.g., the `close` event is delayed under load), a second refresh attempt will fire on a closing connection. **Confirm `conn.revoked` is set synchronously in the catch, or that socket removal from `clients` is guaranteed within 4900 ms.**

---

### 🐛 Defect 2 — `conn.nextRefreshAt` is advanced using `now` captured *before* the loop, not at dispatch time

```js
const now = performance.now();          // captured once
for (const conn of clients) {
  ...
  conn.nextRefreshAt = now + PERIODIC_AUTH_MS;   // always same `now`
  work(conn.refresh()...);
}
```

For a single sweep this is fine. But if two connections are both due in the same sweep, they both get the same `nextRefreshAt`. The next firing for both will again be simultaneous. This is benign unless the intent was to *stagger* them — but the spec says refreshes should be ≥ 700 ms apart after the initial 1200 ms admission gap. If those connections drift into the same sweep (e.g., after a server restart where all `admittedAt` values reset together), their refreshes will collapse into the same tick forever. The test regression guards against this for the *initial* case (admitted 1200 ms apart), but not against future-sweep coalescence after the first simultaneous fire.

**This is not a bug in the initial steady state** (because 1200 ms admission gap → initial `nextRefreshAt` values are 1200 ms apart, and 4900 ms advance keeps them 1200 ms apart forever). It would only become a defect if two connections happened to be due in the same 50 ms sweep bucket from the start — which the 1200 ms admission gap prevents in normal operation. Low-confidence defect; worth a comment in the test.

---

### ✅ No defect: `now + PERIODIC_AUTH_MS` advanced before async work

The description explicitly calls this out as intentional (mirrors old overlapping independent ticks). Correct.

---

### ✅ No defect: `conn.actor` guard

`actor` is assigned once at `authenticate` time per the spec. The guard `!conn.actor` correctly skips unauthenticated connections.

---

### ✅ No defect: privacy timing unchanged

`privacyCycle()` is still gated by `PRIVACY_POLL_MS` elapsed since `privacyPlanned`. Moving the refresh loop above it doesn't affect it.

---

### Summary

| # | Severity | Finding |
|---|----------|---------|
| 1 | **Medium** | `conn.revoked` is never set in the `.catch` path; the guard is dead code for the revocation case. Correctness depends entirely on `clients` pruning happening before the next due time (4900 ms). Verify or set `conn.revoked = true` synchronously in the catch before `socket.close`. |
| 2 | **Low** | Two connections becoming simultaneously due in the same sweep will remain synchronized on every subsequent sweep. The 1200 ms admission gap prevents this in practice, but it's a latent fragility not covered beyond the initial regression. |

No other concrete defects found.

## Resolution

Actual AGY/Claude review completed31.10seconds with exit0. The change makes the existing50ms sweep dispatch due auth/lease/snapshot work per admitted connection, on a4900ms cadence inside the prior5000ms window. Privacy850ms proof,250ms polling and500ms SQL bound remain unchanged. The original global timer still handles listener reconnect, metadata catch-up and pinging.

The revocation-state observation was accepted defensively: periodic failures now use the existing revoke(conn) helper, marking revoked synchronously, failing pending waiters and closing1008. The delayed-sweep phase observation was also handled: nextRefreshAt advances from its prior deadline by the number of elapsed4900ms periods, preserving admission phase and skipping missed work rather than generating a catch-up burst. No auth result is cached.

The real RED with sockets admitted1200ms apart observed renewals14.80ms apart. The new phase test passed on the per-connection schedule. The idle test was made independent of phase: a six-second observation may contain two legitimate4900ms checks, but idle renewals must remain separated by at least4000ms. This revised assertion also fails against the released pre-optimization source, which was restored byte-for-byte after the controlled RED run. The test still requires actual renewals, an open socket and revocation closure1008within5500ms. Focused18cases passed before the final defensive guards; current guarded execution is recorded separately.
