# Local verification and release artifacts

During project completion GitHub Actions is disabled at repository level. All checks run locally. At completion the owner has authorized re-enabling it. Automatic code pushes/PRs then run types, lint and build only; documentation-only changes skip CI. Full database/browser/S3/image jobs require `workflow_dispatch` with `full=true`. Per-ref concurrency cancels superseded runs. Release packaging is also manual and never deploys, tags or publishes a registry image.

```bash
export TMPDIR=/var/tmp
umask 077
pnpm install --frozen-lockfile
bash scripts/check-local.sh quick
bash scripts/check-local.sh full
docker build --target runtime -f deploy/Dockerfile -t opensitechat:local .
export LOAD_RUNTIME_IMAGE=$(docker image inspect opensitechat:local --format '{{.Id}}')
pnpm test:load full
node scripts/generate-sbom.mjs --output release/sbom.spdx.json
node scripts/package-release.mjs --output release
```

Use a clean reviewed checkout for distributable packages. `--allow-dirty` is explicit engineering use only. SBOM generation records the exact lock hash and actual installed packages, SPDX2.3 declared licenses, package metadata checksums and collected third-party license texts. It covers application, build and test NPM dependencies; it is not an operating-system/container SBOM or a legal determination. `NOASSERTION` conclusions remain explicit. The source archive includes built API/worker/dashboard/widget, source, operator scripts, configuration example, Apache license, NOTICE and third-party notices. It excludes actual environment files, data, profiles, private keys, node_modules and test recordings. Symlink entries are rejected. Verify `SHA256SUMS` before distribution.

Archive order, ownership and timestamps are normalized; use the commit timestamp or explicit `SOURCE_DATE_EPOCH`. Repeated builds from the same inputs must have identical archive/SBOM/manifest bytes. Different commits and dependency metadata are different inputs. Packaging refuses an existing artifact and never silently overwrites a release. Build immutable `runtime` and `operations` image targets from the same source. The operations image is trusted and has host Docker authority; API/worker do not.

Local S3 acceptance uses `deploy/Dockerfile.s3-test` to build a fixed MinIO source revision, avoiding dependence on unavailable historical binary registry pulls. This is an isolated test fixture, not the recommended production object-store deployment. Production uses the operator's private S3 bucket and dedicated credentials. New build/test scratch must use private `/var/tmp` paths. Browser recordings, test database connection diagnostics and local backup archives remain private and are not release artifacts.

External release gates: actual dedicated application CLI profiles, DNS/TLS and SMTP delivery, independent journal backups, off-host encrypted retention, production bucket permissions, real customer/pilot feedback, hosting/subprocessor/legal declarations, and an explicit public publishing decision. Synthetic evaluation and local acceptance do not substitute for these gates. Paid plans and payment integrations remain deferred.
