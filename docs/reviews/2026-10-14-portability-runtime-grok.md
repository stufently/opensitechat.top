# Portability runtime — native Grok review

Actual native review, exit0,189.43s, public source-only bounded API/UI/runtime/CLI scope. This is not whole-project approval. Findings refer to the reviewed pre-fix source. Both confirmed issues were subsequently reproduced and corrected; see [disposition](2026-10-14-portability-runtime-resolution.md).

The limited review of the API, UI, and runtime boundary finds two blockers. This is not full-project approval.

**1. Migration read credential survives a workspace change.** `PortabilityPage` in `apps/dashboard/src/portability.tsx` stores the issued credential in `secret` and renders it whenever `selected.role === "owner"`. The only clear is a mount effect with `[]` dependencies, which runs `setSecret("")` on mount and unmount. `chooseWorkspace` only updates `workspace_id`, so the page does not unmount. After Issue on owner workspace A, switching the selector to owner workspace B still shows A's credential in B's textarea. `onSecret` blocks a late response using `currentScope.version`, but it does not clear a credential already committed. `expiresAt` is ignored, so nothing removes the secret at the stated 24-hour lifetime either.

**2. The privacy operator closes pools while the stop is unfinished.** In `runPrivacyOperator` (`apps/api/src/cli/privacy-operations.ts`), the local `stop()` always runs `tenant.end()`, `jobs.end()`, and `auth.end()` after `privacy.stop()` or `cleaner.stop()` throws, including a pending stop. `closeDrainedPools` in `apps/api/src/transfer-runtime.ts` refuses `pool.end()` when `unfinishedStop` matches `STOP_TIMEOUT` or `STOP_PENDING`. The replay path never uses that guard, so unresolved privacy I/O is dropped instead of being retained until the stop is terminal.

The cookie-only rejection of `Authorization`, the same-origin checks on cookie mutations, the owner-only enroll/finalize routes, and the download re-check before each `stream.push` are intact in this layer. The lower-layer fresh-MFA, SQL, and source-auth behavior is outside this pass.
