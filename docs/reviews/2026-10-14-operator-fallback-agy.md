## Review

### `replicaRead` — concrete defects found

**1. `UND_ERR_SOCKET` is not a standard Node.js error code; it will never match**

`UND_ERR_SOCKET` is an internal symbol name from `undici`, not a `cause.code`. When `fetch` wraps an undici socket error, the `cause` is an `UndiciError` instance; its `.code` property is `"UND_ERR_SOCKET"` only on very specific undici versions and only when the error propagates unwrapped. In practice the `cause.code` you'll see is either absent or `"ECONNRESET"`. The string literal in the allowlist will silently fail to match, meaning socket-level failures will **not** retry — contradicting the stated contract.

**Verification path:** throw an `UndiciError` from a mock and inspect `error.cause?.code` vs `error.cause?.constructor.name`.

---

**2. The failover only tries `1 - preferred`; it does not restore `preferred` after recovery**

`replicaRead` returns `{ replica: servingReplica }`, and the caller in `transport.mjs` logs that replica but **never writes it back to `state.replica`**. So after one failover the next call still passes the original (dead) `preferred`, hits `ECONNREFUSED` again, and always incurs the extra round-trip. This is a latency regression that compounds over the lifetime of a session after a transient failure.

---

**3. `instanceof` vs duck-typing mismatch for `status`**

```ts
if (failure?.status !== undefined || ...)
```

`status !== undefined` covers `0`, which is a falsy but defined value. A `fetch` network error wrapped by some middleware that sets `status: 0` would be treated as an HTTP denial and never retried. Minor but a real edge case given the "network refusal" framing.

---

### Diff-level observations (no defect, but worth noting)

| Item | Observation |
|---|---|
| `refetchInterval: false : 500` | 500 ms polling when disconnected is aggressive; at 16 concurrent staff sessions that is ≥32 GET/s to the same local API with no jitter. Not wrong given the stated cgroup budget, but worth documenting. |
| `fallback.start()` unconditional (line 322) | Previously staff skipped `start()` on socket close. The new behaviour is correct per the spec (staff also need 500 ms fallback), but the diff removes the `!state.staff` guard without a comment — reviewers will need the spec to understand why. |
| `intervalMs` param default 5000 | Default is preserved for callers that don't pass the argument; no regression there. |

---

### Tests

- The three test cases cover the three stated categories cleanly.
- There is **no test** for `UND_ERR_SOCKET` — which means defect #1 above is undetected by the suite. Adding a test case mirroring the `ECONNREFUSED` case but with `cause: { code: "UND_ERR_SOCKET" }` would immediately expose whether the string matches in practice.
- `1 - preferred` logic is tested only for `preferred = 0 → replica = 1`. A test with `preferred = 1` would confirm symmetry (currently absent).

---

### Summary

Two concrete defects: `UND_ERR_SOCKET` likely never matches in the Node.js/undici runtime (silent no-retry), and `state.replica` is never updated after a failover so each subsequent call re-pays the failed-primary cost. Everything else — query fence/auth, POST/WS exclusion, HTTP denial semantics, coalesced scheduling, threshold values — looks correct as stated.

## Resolution

Actual AGY/Claude review completed30.60seconds with exit0. The claim that UND_ERR_SOCKET never appears as fetch.cause.code is rejected against recorded actual workload errors and a new real-fetch regression: an owned loopback HTTP server destroys the socket, Node fetch produces cause.code=UND_ERR_SOCKET, and the other owned server successfully serves the read. Both0→1and1→0directions pass. No raw credentials are involved.

Healthy HTTP replica retention was accepted with a separate state.httpReplica; original state.replica remains unchanged for WebSocket recovery. Read serving replica is recorded. A wrapped status0 may fail over only with an allowlisted concrete network cause; actual HTTP401/403/404/429/503and invalidJSONremain authoritative. There is no POST, auth-ticket or WebSocket failover through this helper. The model is explicitly client-side readonly gateway simulation over two fixed same-cluster URLs, not a deployed proxy claim.

Dashboard event HTTP fallback is500ms only disconnected, with existing generation fences/auth and no polling while connected. Its query still reads current conversation before events. Conversation-only polling remains5000ms. Load operator fallback previously never started; it now runs500ms (visitor5000ms unchanged), serially after the previous read and stops when ready. This is more fallback traffic, not a threshold relaxation; cgroup, data, source freezing and all latency/recovery criteria remain unchanged.

Real browser RED failed fresh-message1200msvisibility with blocked WS1013. The first GREENattempt used old compiled dashboard and failed; after rebuilding, all Chromium/Firefox/WebKit cases pass20.63seconds. Resource journals show closed cleanup.19load-helper cases pass1.31seconds including actual socket failure, deny/no-failover and cancellation. Fresh integrated smoke/full acceptance is still required.
