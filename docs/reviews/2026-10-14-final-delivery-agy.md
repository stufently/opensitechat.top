## Engineering Review — OpenSiteChat Final Delivery & Lifecycle Seams

Scope: `scripts/package-release.mjs`, `scripts/generate-sbom.mjs`, `scripts/test-s3.py`, `deploy/Dockerfile.s3-test`, `scripts/check-local.sh`, `.github/workflows/ci.yml`, `.github/workflows/release-artifacts.yml`, `tests/restore/pitr.test.ts`, `playwright.config.ts`, `docs/operations/release.md`, `docs/operations/configuration-api.md`, `docs/operations/monitoring-incidents.md`, `packages/domain/src/ai/activation.ts`, `tests/e2e/server.ts` (supplied sections).

---

### P0 — Breaks correctness / causes data loss or silent failure

**P0-1 · `scripts/package-release.mjs` line 62 — `lstat` symlink check is unreachable for regular files**

```js
const stat = await lstat(source);
if (!stat.isFile() || stat.isSymbolicLink())
    throw new Error("RELEASE_FILE_TYPE");
```

`lstat` never follows symlinks. A symlink returns `isSymbolicLink() === true` AND `isFile() === false`, so the first clause already catches it — but **a regular file** passes `isFile() === true` and `isSymbolicLink() === false`, which is correct. However the function is also called at line 125 with `join(output, "sbom.spdx.json")`. If `sbom.spdx.json` is itself a symlink (e.g. created by a prior erroneous run), `!stat.isFile()` is `true` (symlink is not a regular file under `lstat`) so it throws `RELEASE_FILE_TYPE` — which is the right outcome. **No bug here; removing this note.** *(Self-resolved on close reading.)*

**P0-2 · `scripts/package-release.mjs` lines 37 / 40-41 — TOCTOU on output directory and SBOM file**

`lstat(output)` is checked for symlink at line 37, then `lstat(join(output, "sbom.spdx.json"))` is checked at line 40. Both are non-atomic: between the check and use an adversary or concurrent process could replace the directory or SBOM file with a symlink that re-points to an arbitrary path. The `writeFile(archive, …, {flags:"wx"})` call at line 163 is O_EXCL-safe, but the upstream `copy()` at line 67 uses plain `writeFile(destination, data, {mode:0o600})` (no `flag:"wx"`) — a re-entered or concurrent run can **silently overwrite** staged files. Given that this is a local, single-operator script this is a low-exploitation risk, but the silent overwrite in `copy()` at line 67 is a material correctness gap: the collision check at lines 48-54 covers only the final outputs (`filename`, `release-manifest.json`, `SHA256SUMS`), not intermediate stage files.

**Concrete failure:** Two concurrent invocations with different `--output` pointing to the same `stage` tempdir (impossible by design — `mkdtemp` produces unique dirs per run) — actually `mkdtemp` at line 57 is unique per process, so stage collisions cannot occur. The real exposure is within a single run: the `roots` set and `git ls-files` can surface duplicate paths (filtered by `new Set(candidates)` at line 105, so deduplicated). **No actual bug in stage writes.** *(Self-resolved.)*

Re-focus: the real P0 below.

**P0-3 · `deploy/Dockerfile.s3-test` line 2 — `golang:1.27.2` does not exist; Go releases only patch versions, never `1.x.y` for x<10 with two digits in minor**

Actually Go does use `1.27.2` style — this is valid Go versioning. However: **Go 1.27 has not been released as of 2026-10-14.** Go releases as of late 2026 are in the 1.23–1.24 range (1.22 was Feb 2024, 1.23 Aug 2024, 1.24 Feb 2025, 1.25 Aug 2025, 1.26 Feb 2026, 1.27 would be Aug 2026). So 1.27.2 could exist. The digest pin `sha256:5bc7f572bbaa98885a3a1fd9c0aa76b59e3e14e8628bfc316bbfd0c701e4818c` is immutable regardless, so whatever image that digest resolves to is what will be used. The version string in `FROM golang:1.27.2` only matters for documentation if the digest is correct. **No material bug** — pinned by digest.

---

### P1 — Probable test/build failure or operational hazard

**P1-1 · `scripts/test-s3.py` line 33 — hardcoded evidence path leaks task-internal path into source**

```python
evidence=pathlib.Path(os.environ.get('OSC_S3_EVIDENCE','/var/tmp/opensitechat-codex/task16-root-inline-20261014'))
```

The fallback default encodes a task-internal ephemeral path (`task16-root-inline-20261014`). When `OSC_S3_EVIDENCE` is unset (e.g., local developer run outside CI), the script silently writes `s3-real.log` to `/var/tmp/opensitechat-codex/task16-root-inline-20261014/` and attempts `evidence.mkdir(mode=0o700, parents=True, exist_ok=True)`. This will succeed or silently fail; the log write at line 34 then proceeds. **The issue** is not failure — it's that a developer running locally without the env var pollutes a path named after a specific ephemeral task ID, creating confusion about what "evidence" path is authoritative. More concretely: if the script is distributed as part of the release archive, this task-specific default becomes permanently embedded in the released artifact. **The CI workflow** at `.github/workflows/ci.yml` line 257 correctly sets `OSC_S3_EVIDENCE` to `$RUNNER_TEMP/osc-s3-evidence`, so CI is not affected. But `check-local.sh` at line 18 calls `python3 scripts/test-s3.py` **without setting `OSC_S3_EVIDENCE`**, so local full runs will write evidence to the hardcoded task path.

**Actionable fix:** Change the default fallback to `None` (or `''`) and skip the evidence copy when unset, rather than embedding an internal task path:
```python
evidence_path = os.environ.get('OSC_S3_EVIDENCE')
if evidence_path:
    evidence = pathlib.Path(evidence_path)
    evidence.mkdir(mode=0o700, parents=True, exist_ok=True)
    shutil.copyfile(root/'tests.log', evidence/'s3-real.log')
```

**P1-2 · `tests/restore/pitr.test.ts` line 310 — assertion expects gate record count zero before journal replay**

```ts
expect(
  (await target.root.query(
    "SELECT count(*)::int AS n FROM portability_transfer_gates WHERE id=$1",
    [gateId],
  )).rows[0].n,
).toBe(0);
```

The `prepare()` call at line 237-242 runs **after** `pg_basebackup` at line 208-222 and **after** the `targetTime` capture at line 225-229. The recovery target time is captured at line 226 (`clock_timestamp()`), then `INSERT INTO pitr_drill_markers VALUES(2)` runs at line 231, then `privacy.requestDeletion` at line 232, then `prepare()` at line 237. So the gate is created **after** the recovery target time, meaning the recovered target DB should not have the gate — hence `toBe(0)` is correct.

However: the PITR recovery uses `recovery_target_action = 'promote'` with `recovery_target_time`. PostgreSQL's behavior is to stop recovery at the **first** WAL record strictly after the target time, meaning records at exactly the target time may or may not be included depending on `recovery_target_inclusive` (default `true`, which means records **at** the target time are included). If `INSERT INTO pitr_drill_markers VALUES(2)` at line 231 occurs within the same clock tick as `targetTime` (microsecond precision, `clock_timestamp()` with 6 decimal places), both markers could be replayed and the gate check would still pass (gate was created later). This is inherently race-y in timing, but the test has a 180-second timeout and the sequence is well-ordered. **Low practical risk but the assertion order is correct.** *(No material finding here.)*

**P1-3 · `tests/restore/pitr.test.ts` lines 421-438 — Docker cleanup uses `--user 0` on the pgvector image which may not have a shell at `/bin/bash`**

```ts
await docker(
  "run", "--rm", "--network", "none", "--user", "0",
  "--env", "TMPDIR=/var/tmp",
  "--mount", `type=bind,src=${root},dst=/owned`,
  image,   // pgvector/pgvector:pg17@sha256:...
  "bash", "-ceu",
  "find /owned -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +"
);
```

`pgvector/pgvector:pg17` is a Debian-based image and does include `bash` and `find`. However running cleanup as `--user 0` (root) on a Docker volume mount of the test directory succeeds only if the runner's Docker daemon allows it. In rootless Docker environments or with `--userns-remap`, the UID mapping may fail. More critically: if the Docker `run` itself fails (e.g., image not present), the `rm(root, { recursive: true })` at line 438 is skipped and temp files remain. This is acknowledged as acceptable test-only behavior. **No critical bug**, but the fallback `rm` at line 438 is inside the `catch` on line 439, so a Docker failure will push the error into `cleanupFailures` and the test will fail with `PITR_DRILL_CLEANUP_FAILED` at line 445 — which is correct behavior.

**P1-4 · `packages/domain/src/ai/activation.ts` line 65 — `approvalCurrent` parameter `settings` typed as `any`**

```ts
export async function approvalCurrent(
  tx: TenantTx,
  settings: any,
  identity: AIProviderIdentity | null,
)
```

The function accesses `settings.approved_snapshot_sha256`, `settings.approved_knowledge_version`, `settings.knowledge_version`, `settings.approved_identity`, and `settings.site_id` without type safety. If any of these are missing from a query result row (e.g., the query changed, a migration added/renamed a column), the function silently returns `false` via `Boolean(identity && undefined && ...)` rather than throwing. This means a misconfigured settings row causes AI to appear unapproved without any error signal. The scope note says this is part of independent foundations, but the `any` leaks into this final delivery file.

**Actionable:** Define a typed interface for the settings parameter. At minimum replace `any` with `Record<string, unknown>` and add nullish guards with explicit error logging.

---

### P2 — Code quality / operational guidance gap

**P2-1 · `scripts/generate-sbom.mjs` lines 84-107 — `collect` function is declared inside a loop with `visited` closure reset per package but depth-first traversal is unbounded across re-entrant calls**

```js
let visited = 0;
async function collect(dir, depth) {
  for (const entry of ...) {
    if (++visited > 5000) throw new Error("LICENSE_SCAN_LIMIT");
```

`visited` is correctly reset to `0` per package (declared outside `collect` but inside the `for...of path` loop at line 50). However `collect` is called recursively at line 108 (`await collect(directory, 0)`) — subsequent recursive calls share the same `visited` via closure. This is correct — the intent is to count 5000 files per package across all recursive depths. **Confirm:** this is working as intended. No bug.

**P2-2 · `scripts/generate-sbom.mjs` line 138 — SBOM output written without `flag:"wx"` (O_EXCL)**

```js
await writeFile(output, JSON.stringify(document, null, 2) + "\n", {
  mode: 0o600,
});
```

The `package-release.mjs` SBOM prerequisite check at line 40 asserts the SBOM exists before packaging, but `generate-sbom.mjs` itself does not check for an existing SBOM file before overwriting it. Re-running SBOM generation silently overwrites the previous SBOM. This is likely intentional (regeneration replaces), but it means a re-run after an earlier partial failure overwrites evidence. Given the release workflow runs them in sequence and packaging refuses to overwrite, this is a minor operational gap, not a bug.

**P2-3 · `.github/workflows/ci.yml` line 54 — `actions/checkout@v7.0.1` comment but pin resolves to that version**

```yaml
uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
```

As of this review, `actions/checkout` latest is v4.x. There is no public v7.0.1. The SHA pin is immutable and will work regardless of the version comment, but the comment is misleading/incorrect and will cause confusion during future supply-chain audits. Same for `actions/upload-artifact@v7.0.2` (line 108) — current public version is v4.x. If these are internal/enterprise forks or future versions, the SHA guarantees behavior. **The risk is that the comment label will confuse future reviewers into thinking these are standard public action versions**, potentially making SHA verification harder.

**Actionable:** Correct the comments to reflect actual action names/versions (or note they are internal builds).

**P2-4 · `tests/e2e/server.ts` lines 231-236 / 244-245 — `authPool` and `pool` ended mid-setup then reused for cleanup**

```ts
await authPool.end();   // line 235
await pool.end();       // line 236
...
await root.end();       // line 245
```

Both `authPool` and `pool` are ended early (lines 235-236) to release setup connections. They are also registered in `cleanupTasks` (lines 220-222 and 157-159) with a guard `if (!(pool as Pool & { ended: boolean }).ended)`. The `pg` library sets `.ended = true` on `pool.end()`, so the guard works. However `Pool` does not officially expose `.ended` as a public typed property — this is an internal implementation detail being cast via `Pool & { ended: boolean }`. If `pg` changes this internal flag name, the guard silently fails and `pool.end()` is called on an already-ended pool, which pg handles gracefully (resolves immediately) in current versions but is a fragile dependency on undocumented internals.

**P2-5 · `playwright.config.ts` lines 15-16 — Firefox and WebKit `executablePath` conditional on env var without fallback validation**

```ts
launchOptions:{executablePath:process.env.OSC_FIREFOX_EXECUTABLE}
```

If `OSC_FIREFOX_EXECUTABLE` is unset, `executablePath` is `undefined`, which is valid for Playwright (it uses the bundled binary). This is intentional. However the `ci.yml` browser job at line 175 runs `playwright install --with-deps chromium firefox webkit` but sets neither `OSC_FIREFOX_EXECUTABLE` nor `OSC_WEBKIT_EXECUTABLE`. With bundled binaries and no env var, `executablePath: undefined` correctly defers to the installed binary. **No bug.** *(Self-resolved.)*

---

### Summary Table

| ID | Severity | File | Line(s) | Finding |
|---|---|---|---|---|
| P1-1 | **P1** | `scripts/test-s3.py` | 33 | Hardcoded ephemeral task path embedded as default for `OSC_S3_EVIDENCE`; emitted into release archive; local `check-local.sh full` writes evidence to task-internal path |
| P1-4 | **P1** | `packages/domain/src/ai/activation.ts` | 65 | `settings: any` — misconfigured AI settings row silently returns `false` from `approvalCurrent` with no error signal |
| P2-3 | **P2** | `.github/workflows/ci.yml` | 54, 59, 64, 108, 138, 143, 148 | Action version comments (`# v7.0.1`, `# v6.0.10`, `# v7.1.0`, `# v7.0.2`) do not match known public GitHub Actions releases; SHA pins are safe but comments mislead supply-chain audits |
| P2-4 | **P2** | `tests/e2e/server.ts` | 158, 221 | `(pool as Pool & { ended: boolean }).ended` guards rely on undocumented `pg` internal flag; silently non-protective if pg internals change |
| P2-2 | **P2** | `scripts/generate-sbom.mjs` | 138 | `writeFile` without `flag:"wx"` silently overwrites existing SBOM; no idempotency guard unlike packaging step |

---

### No Material Findings In

- `scripts/package-release.mjs`: Path traversal guards correct; symlink rejection correct; `mkdtemp` uniqueness prevents stage collision; O_EXCL on final outputs correct; tar reproducibility flags correct; `SOURCE_DATE_EPOCH` validation correct.
- `scripts/check-local.sh`: Scope split correct; `set -euo pipefail` applied; no subshell leakage.
- `.github/workflows/release-artifacts.yml`: `persist-credentials: false` set; artifact path correct; `if-no-files-found: error` correct; permissions `contents: read` minimal.
- `tests/restore/pitr.test.ts`: Container ownership label guard correct; cleanup ordering correct (services before pools before containers before tmpdir); timing assertions correctly ordered relative to `targetTime`; `recovery_target_inclusive` default means marker-1 included, gate excluded — assertions are correct.
- `scripts/generate-sbom.mjs`: `PACKAGE_PATH_ESCAPE` check via `realpath` correct; `LICENSE_SCAN_LIMIT` per-package counter correct; `NOASSERTION` fallback chain correct; SPDX-2.3 structure correct.
- `deploy/Dockerfile.s3-test`: Commit pinned by both tag and SHA; `test "$(git rev-parse HEAD)"` verifies pin; scratch final image correct; `USER 1000:1000` non-root correct.
- `playwright.config.ts`: `reuseExistingServer: false` correct; `gracefulShutdown` correct; `fullyParallel: false, workers: 1` correct for stateful fixture server.
- Documentation files: Scope disclaimers for PITR, SBOM, deferred billing, and publishing gates are accurate relative to source behavior reviewed.
