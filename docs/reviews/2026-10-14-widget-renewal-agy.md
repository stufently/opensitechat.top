## Concrete Defects Found

---

### 1. `adopt()` reads storage to override the broadcast payload, but then uses the overridden `session` object's `.token` for the idempotency guard — correct. However, when storage is **blocked** (`storageAvailable = false`), `read("session")` at line 131 returns `null` (the `try/catch` in `read()` catches the storage exception and returns `null`), so the guard at line 132 fails to match, and `adopt()` always falls through to a full rotation even for same-token re-notifications.

**Evidence:** `read()` lines 30–36 catches all exceptions and returns `null`. When storage throws (quota, ITP private mode), `current` is `null`; the regex at line 132 does not match; `session` is not overridden by storage. This is benign only if the broadcast token equals the in-memory `token` (idempotency guard at line 133 still fires). But in the identified-renewal race path, the BC payload carries the *identified* token while in-memory `token` is still the *anonymous* token (renewal hasn't committed yet). Storage is blocked ⇒ `current` is null ⇒ `session` stays as BC payload ⇒ `adopt()` proceeds correctly. **Verdict: no defect in this path**, but the comment "Broadcasts can arrive out-of-order; the committed shared record wins" is misleading when storage is blocked — it silently degrades to trusting the broadcast payload without any guard. Acceptable trade-off but worth noting as a documentation gap, not a code defect.

---

### 2. **`adopt()` does not write the adopted session to storage** (lines 128–141).

When `adopt()` rotates to the identified session received via BC, it calls `send({ type: "osc:init", token, ... })` but never calls `write("session", session)`. The `read("session")` guard on line 131 is only useful for *subsequent* `adopt()` calls in the same tab. If `storageAvailable` is true and the tab that committed the identify wrote the session (it does — line 210 in the `osc:result` handler), the storage record is already there. **But** the `osc:renew`-triggered `invalidate()` path at line 122 calls `write("session", null)`, wiping storage. If `invalidate()` fires on this tab *after* `adopt()` has already rotated the token but before the tab's own `init()` completes, `write("session", data)` at line 103 would write the fresh anonymous session over the identified one.

**However:** `invalidate()` increments `generation` (line 119) and `init()` checks `epoch !== generation` at line 91, which aborts the anonymous renewal before writing. This guard is sound **only if** `invalidate()` is not called *between* the `response.json()` resolution and the `epoch !== generation` check at line 91. Since `invalidate()` is synchronous and `epoch !== generation` is checked synchronously after `await response.json()`, there is no interleaving gap in a single-threaded JS event loop. **No defect.**

---

### 3. **`osc:renew` handler guard (line 258) is inverted for the stale-401 adoption path.**

```
if (typeof p.token === "string" && p.token !== token) return;
```

This early-returns when the renewal request's originating token *differs* from the current in-memory `token`. The intent per the fix description is "adopt new stored session on stale 401." If `clearIdentity()` in `main.tsx` line 307 fires on a 401 and immediately sends `osc:renew` with the *request*-time token (`requestToken`, line 308), but by the time the postMessage arrives the loader's `token` has already been rotated (e.g., BC `adopt()` fired first), then `p.token !== token` is true and `osc:renew` returns early — correctly discarding the stale renewal signal. That is the intended behavior.

But the `read("session")` guard at lines 260–265 runs only when this early-return is *not* triggered, meaning storage is checked only when `p.token === token` (same token, not yet rotated). If a newer session is in storage (e.g., from a peer that committed identify before this tab's renewal 401 fired), `adopt(current)` fires and keeps the identified session. **This path is correct.**

---

### 4. **`finally` block in `init()` clears `initializing` when `epoch === generation` (line 115), but `adopt()` increments `generation` (line 134) and resets `initializing = false` (line 135) before returning.**

If `init()` is awaiting `response.json()` and `adopt()` fires synchronously (BC message in the microtask gap is impossible — BC handlers are macrotasks), there is no actual interleave. No defect.

---

### 5. **`invalidate()` writes `null` to `"pending"` and `"draft"` (lines 123–124) unconditionally, including when triggered by `osc:renew` on a stale 401 that should be superseded by `adopt()` in the `osc:renew` handler.**

At lines 260–265, if a newer storage session exists, `adopt()` is called and `invalidate()` is **not** called (early `return`). So pending/draft are cleared only by `adopt()` (lines 137–138), not by `invalidate()`. This is correct — `adopt()` clears pending/draft as required.

---

### Summary

**One genuine defect:**

**Line 132 — `adopt()` overwrites `session` with `current` but never persists `current` (or `session`) back to storage.** This is not harmful when the committing peer's `write("session", data)` (loader line 210) is the authoritative writer. But in the `osc:renew` adoption branch (lines 260–265), `adopt(current)` is called where `current = read("session")`. `adopt()` then re-reads storage at line 131 and gets the same `current` again (no mutation), confirms it's valid, uses it — correct. But if between the two `read("session")` calls (line 259 and line 131) storage is cleared by a concurrent `invalidate()` in another tab writing `null`, the second `read` returns `null`, `session` is not overridden, and `adopt()` proceeds with the original `current` from line 259. This is a narrow TOCTOU but benign: `write("session", null)` is an atomic localStorage operation and the loader is single-threaded; the storage event for the null-write would arrive as a separate macrotask after `adopt()` completes.

**No material defects** in the race-fix logic itself. The generation/epoch guards, the storage-read interposition in `init()`, the `osc:renew` stale-token guard, and the `adopt()` idempotency check correctly implement the described fix across all three browsers.
