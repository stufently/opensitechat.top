#!/usr/bin/env bash
set -euo pipefail
export TMPDIR=/var/tmp
umask 077
# This trusted-operator helper alone receives the Docker socket. No secret argv.
command_name=unknown
fail() { printf '{"ok":false,"operation":"%s","code":"INVALID_ARGUMENT"}\n' "$command_name" >&2; exit 1; }
case "${1:-}" in
  install|backup|restore|upgrade|resume) command_name=$1 ;;
  *) fail ;;
esac
shift
if [[ -n "${OSC_OPERATIONS_HOST_HELPER:-}" ]]; then
  exec node "$OSC_OPERATIONS_HOST_HELPER" "$command_name" "$@"
fi
[[ "${OSC_OPERATIONS_IMAGE:-}" =~ ^(sha256:[0-9a-f]{64}|[a-zA-Z0-9][a-zA-Z0-9._/:@-]*@sha256:[0-9a-f]{64})$ ]] || fail

bad_text() {
  local s=$1
  [[ "$s" == *$'\n'* || "$s" == *$'\r'* || "$s" == *,* ]]
}

validate_absolute() {
  local path=$1 rest seg
  [[ "$path" == /* ]] || fail
  bad_text "$path" && fail
  [[ "$path" == *//* || "$path" == */ || "$path" == / ]] && fail
  rest=${path#/}
  while [[ -n "$rest" ]]; do
    seg=${rest%%/*}
    [[ -n "$seg" && "$seg" != . && "$seg" != .. ]] || fail
    if [[ "$rest" == */* ]]; then
      rest=${rest#*/}
    else
      break
    fi
  done
}

require_real_dir() {
  local path=$1
  [[ -L "$path" ]] && fail
  [[ -d "$path" ]] || fail
}

# mode self: mount the existing directory. mode parent: mount its parent.
# Sets mount_src. Final component of a parent path may be absent; a symlink is rejected.
mount_src=
prepare_mount() {
  local path=$1 mode=$2 rest current seg i last
  local -a segs=()
  validate_absolute "$path"
  rest=${path#/}
  while [[ -n "$rest" ]]; do
    seg=${rest%%/*}
    segs+=("$seg")
    if [[ "$rest" == */* ]]; then
      rest=${rest#*/}
    else
      break
    fi
  done
  current=
  last=$((${#segs[@]} - 1))
  for ((i = 0; i <= last; i++)); do
    current="${current}/${segs[i]}"
    if [[ "$mode" == parent && "$i" -eq "$last" ]]; then
      [[ -L "$current" ]] && fail
      continue
    fi
    require_real_dir "$current"
  done
  if [[ "$mode" == parent ]]; then
    mount_src=$(dirname -- "$path")
    [[ "$mount_src" != / ]] || fail
    require_real_dir "$mount_src"
  else
    mount_src=$path
  fi
}

args=("$@")
mounts=()
parents=()
for ((index = 0; index < ${#args[@]}; index += 2)); do
  flag=${args[index]}
  value=${args[index + 1]:-}
  [[ -n "$value" ]] || fail
  mode=
  case "$flag" in
    --installation|--source-installation|--privacy-journal|--privacy-journal-mirror) mode=self ;;
    --directory|--archive|--output|--backup-output) mode=parent ;;
    *) continue ;;
  esac
  prepare_mount "$value" "$mode"
  duplicate=false
  for existing in "${parents[@]}"; do
    [[ "$existing" != "$mount_src" ]] || duplicate=true
  done
  if [[ "$duplicate" == false ]]; then
    parents+=("$mount_src")
    mounts+=(--mount "type=bind,src=$mount_src,dst=$mount_src")
  fi
done
[[ ${#parents[@]} -gt 0 ]] || fail
helper_name="osc-operation-$(cat /proc/sys/kernel/random/uuid)"
cleanup() { docker stop --time 35 "$helper_name" >/dev/null 2>&1 || true; }
trap cleanup INT TERM
docker run --rm --name "$helper_name" --label io.opensitechat.operation-helper=true --user 0 --network host --env TMPDIR=/var/tmp --mount type=bind,src=/var/run/docker.sock,dst=/var/run/docker.sock "${mounts[@]}" "$OSC_OPERATIONS_IMAGE" node /app/dist/operations.mjs "$command_name" "$@" &
helper_pid=$!
wait "$helper_pid"
