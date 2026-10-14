#!/usr/bin/env bash
set -euo pipefail
export TMPDIR=/var/tmp
umask 077
load_runtime_image=${LOAD_RUNTIME_IMAGE:?Build the current runtime and set LOAD_RUNTIME_IMAGE to its immutable local sha256 ID}
[[ "$load_runtime_image" =~ ^sha256:[a-f0-9]{64}$ ]] || { echo 'LOAD_RUNTIME_IMAGE must be an immutable local image ID' >&2; exit 64; }
if [[ "${OSC_LOAD_RUNNER_FROZEN:-0}" != 1 ]]; then
  launch_dir=$(mktemp -d /var/tmp/osc-load-launch.XXXXXX)
  cp -- "${BASH_SOURCE[0]}" "$launch_dir/runner.sh"
  export OSC_LOAD_RUNNER_FROZEN=1
  exec bash "$launch_dir/runner.sh" "$@"
fi
profile=${1:-smoke}
case "$profile" in smoke) seconds=${LOAD_SMOKE_SECONDS:-60};; full) seconds=1800;; *) echo 'Usage: bash scripts/test-load.sh smoke|full' >&2; exit 64;; esac
source_commit=$(git rev-parse "${LOAD_SOURCE_COMMIT:-HEAD}")
load_root=$(mktemp -d /var/tmp/osc-load-gate.XXXXXX)
chmod 700 "$load_root"
context="$load_root/context"
mkdir -p "$context" "$load_root/artifacts"
git archive "$source_commit" apps/api apps/widget packages/adapters packages/contracts packages/db packages/domain | tar --no-same-owner --no-same-permissions -x -C "$context"
mkdir -p "$context/tests" "$context/deploy"
cp -R tests/load "$context/tests/load"
cp -R deploy/load "$context/deploy/load"
cp "${BASH_SOURCE[0]}" "$context/deploy/load/test-load-runner.sh"
# No secrets or unrelated tests enter the Docker build context.
export OSC_LOAD_MANIFEST_CONTEXT="$context" OSC_LOAD_SOURCE_COMMIT="$source_commit" OSC_LOAD_RUNTIME_IMAGE="$load_runtime_image" OSC_LOAD_DIAGNOSTICS="${LOAD_DIAGNOSTICS:-0}"
python3 - <<'PY'
import hashlib,json,os,pathlib
root=pathlib.Path(os.environ['OSC_LOAD_MANIFEST_CONTEXT'])
files={str(p.relative_to(root)):hashlib.sha256(p.read_bytes()).hexdigest() for p in sorted(root.rglob('*')) if p.is_file() and p.name!='source-manifest.json'}
manifest={'workload':{'protocol':'coalesced authoritative GET on WS ready/cursor and HTTP ACK; visitor fallback5000ms/operator fallback500ms after disconnect/read completion only; no close GET; same-cluster readonly network failover; reconnect2500ms; offered-time latency; staff completeness/p95','visitor_sockets':1000,'staff_sockets':50,'messages_per_second':20,'message_characters':256,'fallback_milliseconds':5000,'operator_fallback_milliseconds':500,'readonly_gateway_failover':True,'reconnect_milliseconds':2500,'socket_recovery_bound_milliseconds':30000,'latency_start':'scheduled offer started+index*50ms','imports_per_second':1,'ai_request_interval_seconds':2,'fake_ai_delay_seconds':2,'all_components_cgroup_cpu':4,'all_components_cgroup_memory_bytes':8589934592},'commit':os.environ['OSC_LOAD_SOURCE_COMMIT'],'source_tree_sha256':hashlib.sha256(json.dumps(files,sort_keys=True).encode()).hexdigest(),'files':files,'runtime_image':os.environ['OSC_LOAD_RUNTIME_IMAGE'],'postgres_image':'sha256:ac08538c6f8b9904c33c8224c5e5706dbe760aca29db1d096972b4052c22a75d'}
manifest['sql_profiling'] = os.environ['OSC_LOAD_DIAGNOSTICS']=='1'
(root/'deploy/load/source-manifest.json').write_text(json.dumps(manifest,indent=2))
print(json.dumps({'frozen_commit':manifest['commit'],'source_tree_sha256':manifest['source_tree_sha256']}))
PY
name="osc-load-gate-20261011-$(basename "$load_root")"
image="opensitechat-load:$(basename "$load_root")"
echo "Artifacts: $load_root/artifacts"
container_id=''
cleanup(){ if [[ -n "$container_id" ]]; then docker stop --time 15 "$container_id" >/dev/null 2>&1 || true; fi; }
trap cleanup EXIT INT TERM
[[ "$(docker image inspect "$load_runtime_image" --format '{{.Id}}')" == "$load_runtime_image" ]] || { echo 'Pinned runtime image unavailable' >&2; exit 65; }
load_runtime_tag="opensitechat-load-runtime:$(basename "$load_root")"
docker tag "$load_runtime_image" "$load_runtime_tag"
docker build --network=none --build-arg LOAD_RUNTIME_IMAGE="$load_runtime_tag" -f "$context/deploy/load/Dockerfile" -t "$image" "$context" >"$load_root/build.log" 2>&1
container_id=$(docker create --name "$name" --network none --cpus 4 --memory 8g --memory-swap 8g --shm-size 256m --ulimit nofile=8192:8192 -e LOAD_PROFILE="$profile" -e LOAD_SECONDS="$seconds" -e LOAD_DIAGNOSTICS="${LOAD_DIAGNOSTICS:-0}" "$image")
docker inspect --format '{{json .HostConfig}}' "$container_id" >"$load_root/artifacts/docker-hostconfig.json"
docker start "$container_id" >/dev/null
echo "Own container: $name"
# docker wait yields the container's exit code; it does not fail when the benchmark fails.
exit_code=$(docker wait "$container_id")
docker logs "$container_id" >"$load_root/artifacts/console.ndjson" 2>&1
docker cp "$container_id:/reports/." "$load_root/artifacts/"
cp "$context/deploy/load/source-manifest.json" "$load_root/artifacts/source-manifest.json"
chmod -R go-rwx "$load_root"
echo "Benchmark exit: $exit_code; artifacts: $load_root/artifacts"
if [[ -f "$load_root/artifacts/summary.json" ]]; then python3 -c 'import json,sys; x=json.load(open(sys.argv[1])); print(json.dumps({k:x[k] for k in ["pass","failures","ackP95","deliveryP95","staffDeliveryP95","jobStartMax","scheduled","acknowledged","delivered","queue_jobs_started"]}))' "$load_root/artifacts/summary.json"; fi
exit "$exit_code"
