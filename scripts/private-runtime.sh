#!/usr/bin/env bash
set -euo pipefail
export TMPDIR=/var/tmp
umask 077
exec "$@"
