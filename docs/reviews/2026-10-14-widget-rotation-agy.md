## Defect Review

### 1. `finally` clears `resetGate` using stale `resetOwner.token` — missed post-rotation token (`main.tsx` ~L622–630)

**Path:** `identify` succeeds → `.then` runs → `activeToken.current` is set to `result.token` (the **new** token) → `.finally` evaluates `activeToken.current === resetOwner.token` where `resetOwner.token` was captured as the **old** token → condition is **false** → `resetGate.current` is never cleared, `setResetPending(false)` is never called.

The gate stays open indefinitely. Every subsequent non-`/identify`/`/reset` 401 will await the already-resolved `rotation.finished` promise (harmless, but instant), then hit the `activeToken.current !== requestToken` check — so the gate being present causes no functional breakage on the happy path. However, `setResetPending(false)` is never called, leaving the UI stuck in a "reset pending" spinner state after a successful identify.

**Fix:** capture the new token after the `.then` completes, or change the `finally` guard to compare against the new token, or simply drop the `activeToken` comparison from that guard (generation + `resetGate.current === resetOwner` are sufficient to confirm ownership).

---

### 2. `request()` 401-hold condition requires `rotation.token === requestToken` — blocks the wrong request when identify is self-initiated (`main.tsx` L313–314)

**Path:** User calls `identify`. `resetOwner.token = activeToken.current` (old token). The `/identify` POST itself is fired with `requestToken = activeToken.current` (same old token). The frame's `request()` checks `path !== "/identify"` — correctly excluded. But if a *second* non-identity request was in-flight concurrently (e.g. a `/contact` PATCH carrying the same old token), that request gets a 401 (server revoked old credential), enters the hold branch, awaits `rotation.finished`, then sees `activeToken.current` is now the **new** token, so `activeToken.current !== requestToken` → throws `SESSION_CHANGED`. That is the intended behaviour.

**However**, if `resetOwner.token` is `undefined` (widget initialised but first call is `identify` before any WS validation sets `activeToken`), then `rotation.token === requestToken` is `undefined === undefined` → **true**, and `rotation.generation === historyGen.current` is also true, so any concurrent non-identify 401 will be held even though no meaningful old session existed. This is a minor correctness gap rather than a crash, but it can cause a stale in-flight request to be held and then rejected as `SESSION_CHANGED` when it could have been immediately rejected or retried.

---

### 3. `adopt()` in loader does not clear `initializing` when generation is unchanged (`loader/index.ts` L128–141)

**Path:** `adopt()` is called while `init()` is in-flight (e.g. an anonymous renewal is awaiting the POST). `adopt` increments `generation` and sets `initializing = false`. Inside `init`, the `epoch !== generation` guard at L91 fires → `init` returns early from the `if (!token)` branch without reaching the `finally` block's `initializing = false` reset at L115. Wait — it does reach `finally`, which checks `epoch === generation` → false → **`initializing` is not reset by `finally`**. But `adopt` already set `initializing = false` at L135 before returning, so this is safe.

No defect here — covered.

---

### 4. `osc:renew` handler in loader does not guard against `adopt()` looping when the committed session equals current token (`loader/index.ts` L257–268)

**Path:** `osc:renew` arrives with `p.token === token`. The read-current-session check at L260–264 finds `current.token !== token` is false (they match) → falls through to `invalidate()`. This is correct. But if `p.token` is `undefined` or omitted (server sends `osc:renew` without a token field), L258 `typeof p.token === "string" && p.token !== token` evaluates to `false` (not a string) → does **not** return → falls through to the session check and then `invalidate()`. That means any frame emitting `osc:renew` with a missing `token` field unconditionally triggers a full invalidation and fresh session POST. If the intent is that an absent token means "unconditional renew", this is fine; if it means "check first", it is incorrect. The spec note says "identify/reset own 401 still handled immediately", which implies renew without token should be allowed. Likely intentional — not a defect.

---

**Summary:** One concrete defect: **`setResetPending(false)` is never reached after a successful `identify`** because the `finally` guard compares `activeToken.current` (new token) against `resetOwner.token` (old token). All other paths are sound.
