#!/usr/bin/env bash
set -euo pipefail
source=${BASH_SOURCE[0]}
while [[ -L "$source" ]]; do
  origin=$(cd -P -- "$(dirname -- "$source")" && pwd)
  link=$(readlink -- "$source")
  case "$link" in
    /*) source=$link ;;
    *) source=$origin/$link ;;
  esac
done
dir=$(cd -P -- "$(dirname -- "$source")" && pwd)
exec bash -- "$dir/operations-wrapper.sh" restore "$@"
