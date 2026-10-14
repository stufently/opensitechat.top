## Code Review — Concrete Defects Only

### 1. Named prepared statement used inside a transaction (`tx`) — **critical defect**

Both `tx.query({name: ..., text: ..., values: ...})` calls are issued on a **transaction client** (`tx`), not a plain pool client.

In `node-postgres`, named prepared statements are scoped to the **backend connection**. When you issue a named statement on a transaction client, the statement is prepared on that connection as normal — but the problem is: **if the same named statement name is sent with a different query text on the same connection**, Postgres raises `ERROR: prepared statement "..." already exists`. More critically here:

- `"osc.visitor.current.locked.v1"` and `"osc.visitor.current.v1"` differ only by the trailing `FOR UPDATE OF v` clause. The `lock` parameter is resolved at **call time**, so the `text` field passed with a given `name` is stable — **this part is fine**.
- `"osc.conversation.visitor-site.v1"` is also stable — **this part is fine**.

However: `node-postgres` only sends `Parse` (prepare) on the **first** use of a named statement per connection. On subsequent calls it sends `Execute` directly. **But `tx` is a checked-out transaction client.** If `assertVisitor` is called with `lock=true` on one invocation and `lock=false` on another — on the **same backend connection** — the names are different (`locked.v1` vs `.v1`), so there is no collision there.

The real defect is subtler: **`tx.query` with a named statement on a transaction client means the prepare happens mid-transaction.** If the transaction is rolled back, the prepared statement **remains on the connection** (Postgres does not roll back `PREPARE`). On pool reuse, a subsequent call that tries to re-prepare the same name will get `ERROR: prepared statement "..." already exists` and crash.

`node-postgres` does **not** track or deallocate named statements on transaction clients — it only manages them on pool clients via its internal prepared-statement cache. This is a **connection-poisoning defect** that will surface under load when connections are reused after rolled-back transactions.

---

### 2. No defect in the `process.mjs` dynamic import change

Moving `buildApp` import inside `role === "api"` is correct. Worker path no longer loads the entire API module unconditionally. No regression introduced.

---

### Summary

| # | Location | Defect |
|---|---|---|
| 1 | `identity/visitor.ts`, `conversations/service.ts` | Named prepared statements on transaction clients leak un-deallocated `PREPARE` state after rollback, causing `prepared statement already exists` errors on connection reuse under load |
| — | `tests/load/process.mjs` | No defect |

**Recommended fix:** Issue named prepared statements only on plain (non-transaction) pool connections, or use unnamed queries (`name` omitted) inside transactions and reserve named statements for pooled non-transactional reads.

## Resolution

Actual AGY/Claude review completed21.13seconds, exit0. Its claimed transaction-client prepared-statement poisoning is rejected after checking the installed pg8.23.1implementation: query.submit/hasBeenParsed/prepare use connection.parsedStatements and submittedNamedStatements on the physical connection. The same checked-out PoolClient executes both transaction and pool-issued queries; withTenant adds only workspaceId, not a new query/cache implementation. A successful parse remains registered through rollback, so later calls bind/execute the existing statement. Locked/unlocked SQL variants have distinct fixed names.

The real max:1 forced-generic regression already exercised a cross-tenant404rollback then subsequent valid requests. It now explicitly exercises a locked visitor identity-version404rollback and immediately performs a valid locked update and later reads on that same backend. It passes4.19s. All49focused identity/tenant/block/privacy/domain/abuse/realtime cases passed57.15s before those extra assertions. No authorization predicates, SQL bindings or lock order change. Moving query work outside transactions would weaken the tenant boundary and was not done.

The worker-import change has no reported defect: only the API branch dynamically imports buildApp; the actual dispatcher/consumer,500ms poll,250ms dispatch, two-second fault downtime and5000ms job-start threshold remain. Source review is not load acceptance; fresh measurements remain required.
