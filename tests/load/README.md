Run from the repository root:

```bash
export TMPDIR=/var/tmp
umask 077
docker build --target runtime --tag opensitechat-load-base:local .
export LOAD_RUNTIME_IMAGE="$(docker image inspect opensitechat-load-base:local --format '{{.Id}}')"
LOAD_SOURCE_COMMIT=<verified-commit> LOAD_SMOKE_SECONDS=180 bash scripts/test-load.sh smoke
LOAD_SOURCE_COMMIT=<same-verified-commit> bash scripts/test-load.sh full
```

Run the full profile only after the smoke passes its original thresholds. Full measurement lasts exactly 1,800 seconds; seeding, production-authenticated fixture sign-in, warm-up, finite final catch-up and queue drain are outside that interval. The runner freezes itself and archives committed application sources plus the exact local harness before building. Every source is hashed in the manifest. It does not consume mutable app sources during measurement.

The runner requires a current locally built runtime supplied as an immutable sha256 image ID, and the pinned PostgreSQL/pgvector image recorded in `test-load.sh`/`Dockerfile`. One dedicated container contains PostgreSQL17, two API processes, a real pg-boss worker, the load generator, authenticated concurrent knowledge replacements, and a two-second local fake AI provider. Its aggregate cgroup enforces four CPU and eight GiB, with no additional swap and no external network. It does not promise exclusive physical host cores. It does not access the shared integration-test database. Only its own child API/worker and private LISTEN connections are disrupted. Completed containers remain stopped for inspection; the EXIT trap stops only its own container.

The dataset includes 100 workspaces/sites, one million historical messages and durable events, 50,000 published chunks, and 1,000 actual visitor plus 50 cookie-authenticated staff sockets. Twenty HTTP message submissions per second alternate opposite WS replicas. Authenticated authoritative HTTP event reads prove delivery; ACK contents and delivered message IDs are checked against PostgreSQL, including duplicate commits. The visitor protocol matches the corrected product: coalesced GET on WS ready/cursor and immediately after HTTP ACK (busy snapshots drain pending hints from the advanced cursor), fallback first five seconds after disconnect and subsequently five seconds after each completed read, and 2500 ms WS reconnect. Healthy WS does not trigger pending-delivery polling. Latency begins at the scheduled offer time, with actual-send delay recorded separately. Every ACKed message in a conversation subscribed by the 50 staff sockets also requires a matching authoritative staff delivery and separate p95 below one second. All sockets must recover within 30 seconds after the API restart and remain fully ready at finish; permanent HTTP-only fallback fails. All simulated visitors are foreground and open throughout measurement; background and closed-widget behavior require browser tests.

An API and worker are each killed/restarted, and both private PostgreSQL LISTEN backends are terminated/reconnection verified. The handler logs actual pg-boss domain-consumer start, and all measured committed events must start before finite drain. Original strict limits remain ACK p95 below 500 ms, authoritative delivery p95 below 1,000 ms, consumer start below 5,000 ms, zero lost ACKed messages. Missing deliveries, latency samples, fixtures, disruptions, or workloads fail assessment.

This is an early transport and queue assessment. The benchmark domain consumer does not run the notification adapter, so consumer start does not satisfy notification end-to-end acceptance. No SMTP, external inference, CLI, ZIP ingestion, or browser UI runs here. Imports use the implemented authenticated published-knowledge replacement endpoint. Fake AI invokes the real copilot admission/retrieval/persistence API with a delayed local provider.

Raw safe reports land in a private `/var/tmp/osc-load-gate.*/artifacts` directory. They include ACK/delivery/queue-start samples, resource and PostgreSQL I/O/connection snapshots, import/AI timestamps, faults, configuration, source/image hashes, and enforced Docker HostConfig. Fixture secrets and process stderr stay private inside the stopped container and are excluded from acceptance artifacts. Never publish `config.json`, session tokens, cookies, fixture credentials, or private stderr.
