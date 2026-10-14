#!/usr/bin/env bash
set -euo pipefail
export TMPDIR=/var/tmp
umask 077
mkdir -p /var/tmp/osc-load-private /reports /var/lib/postgresql/osc-load
chmod 700 /var/tmp/osc-load-private /var/lib/postgresql/osc-load /reports
chown postgres:postgres /var/lib/postgresql/osc-load
chown postgres:postgres /var/tmp/osc-load-private
node -e "require('node:fs').writeFileSync('/var/tmp/osc-load-private/postgres-password',require('node:crypto').randomBytes(32).toString('hex'),{mode:0o600})"
chown postgres:postgres /var/tmp/osc-load-private/postgres-password
gosu postgres initdb -D /var/lib/postgresql/osc-load --auth-local=trust --auth-host=scram-sha-256 --pwfile=/var/tmp/osc-load-private/postgres-password >/reports/postgres-init.log 2>&1
profile_options=()
if [[ "${LOAD_DIAGNOSTICS:-0}" == 1 ]]; then
  profile_options=(-c shared_preload_libraries=pg_stat_statements -c pg_stat_statements.track_planning=on -c pg_stat_statements.track=all)
fi
gosu postgres postgres -D /var/lib/postgresql/osc-load -c config_file=/app/deploy/load/postgresql.conf "${profile_options[@]}" >/reports/postgres-runtime.log 2>&1 &
postgres_pid=$!
trap 'kill -TERM "$postgres_pid" 2>/dev/null || true; wait "$postgres_pid" 2>/dev/null || true' EXIT
for attempt in $(seq 1 60); do if ! kill -0 "$postgres_pid" 2>/dev/null; then echo 'Private PostgreSQL failed to start' >&2; exit 3; fi; if gosu postgres pg_isready -h 127.0.0.1 -p 5432 >/dev/null 2>&1; then break; fi; sleep 1; done
gosu postgres createdb -h /var/run/postgresql osc_load
node --import tsx /app/tests/load/transport.mjs
