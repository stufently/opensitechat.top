#!/usr/bin/env bash
set -euo pipefail
export TMPDIR=/var/tmp
umask 077
# This trusted-operator helper alone receives the Docker socket. No secret argv.
command_name=restore
fail() { printf '{"ok":false,"operation":"%s","code":"INVALID_ARGUMENT"}\n' "$command_name" >&2; exit 1; }
if [[ -n "${OSC_OPERATIONS_HOST_HELPER:-}" ]]; then
  exec node "$OSC_OPERATIONS_HOST_HELPER" "$command_name" "$@"
fi
[[ "${OSC_OPERATIONS_IMAGE:-}" =~ ^(sha256:[0-9a-f]{64}|[a-zA-Z0-9][a-zA-Z0-9._/:@-]*@sha256:[0-9a-f]{64})$ ]] || fail
args=("$@")
mounts=()
parents=()
for ((index=0;index<${#args[@]};index+=2)); do
  flag=${args[index]}; value=${args[index+1]:-}
  [[ -n "$value" ]] || fail
  case "$flag" in
    --directory|--output|--backup-output|--archive) parent=$(dirname -- "$value");;
    --installation) parent=$value;;
    *) continue;;
  esac
  [[ "$value" = /* && "$parent" != / && "$parent" != *$'\n'* && "$parent" != *','* && -d "$parent" && ! -L "$parent" ]] || fail
  duplicate=false
  for existing in "${parents[@]}"; do [[ "$existing" != "$parent" ]] || duplicate=true; done
  if [[ "$duplicate" = false ]]; then parents+=("$parent"); mounts+=(--mount "type=bind,src=$parent,dst=$parent"); fi
 done
[[ ${#parents[@]} -gt 0 ]] || fail
helper_name="osc-operation-$(cat /proc/sys/kernel/random/uuid)"
cleanup() { docker stop --time 35 "$helper_name" >/dev/null 2>&1 || true; }
trap cleanup INT TERM
docker run --rm --name "$helper_name" --label io.opensitechat.operation-helper=true --user 0 --network host --env TMPDIR=/var/tmp --mount type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock "${mounts[@]}" "$OSC_OPERATIONS_IMAGE" node /app/dist/operations.mjs "$command_name" "$@" &
helper_pid=$!
wait "$helper_pid"
