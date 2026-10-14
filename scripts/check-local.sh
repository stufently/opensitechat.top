#!/usr/bin/env bash
set -euo pipefail
export TMPDIR=/var/tmp
umask 077
cd "$(dirname "$0")/.."
case "${1:-quick}" in
  quick|full) scope="${1:-quick}" ;;
  *) echo 'Usage: bash scripts/check-local.sh [quick|full]' >&2; exit 2 ;;
esac
pnpm typecheck
pnpm lint
pnpm build
if [[ "$scope" == full ]]; then
  pnpm test:db
  pnpm test
  pnpm test:e2e
  docker build -f deploy/Dockerfile.s3-test -t opensitechat-s3-test:local .
  OSC_TEST_S3_IMAGE=opensitechat-s3-test:local python3 scripts/test-s3.py \
    tests/integration/attachments.test.ts \
    tests/integration/privacy-purge.test.ts \
    tests/portability/export-publisher.integration.test.ts
fi
