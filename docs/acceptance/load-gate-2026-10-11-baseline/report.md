Baseline smoke failed the original limits. This result is preserved and is not the full thirty-minute acceptance gate.

| Measurement | Result | Required |
| --- | ---: | ---: |
| ACK p95 | 710 ms | <500 ms |
| Authoritative delivery p95 | 1,847 ms | <1,000 ms |
| Actual domain consumer maximum start lag | 58,579 ms | <5,000 ms |
| Scheduled / ACK / delivered | 1,200 / 1,200 / 1,200 | 20/s for 60 s smoke |
| Missing committed ACK / duplicate committed | 0 / 0 | 0 / 0 |
| Measured event consumers started | 29 / 1,200 | All |

Measured 2026-10-11 16:15:21–16:16:22 UTC against source `70e875ec69f9cc2b56713d3f281314ec9a179874`, source tree digest `f52a47f7c671ec9e6e6f374cdfaa7f8e45705e255efd3e868d61561f4af22888`. The source manifest hashes the exact application, database, adapters, and harness files. All PostgreSQL, two APIs, worker, generator, fake AI, and import processes ran in one hard cgroup with 4 CPU, 8 GiB memory, no swap allowance beyond memory, and no external network. Database PostgreSQL17/pgvector, full fsync and synchronous commits enabled. Real fixture: 100 workspaces, 100 sites, 1,000,000 historical messages/events, 50,000 published chunks, 1,000 visitor and 50 staff authenticated sockets. Sign-in respected production rate limits before measurement.

Completed 56 authenticated knowledge replacements and 28 two-second local fake AI executions. An API and worker were each killed and restarted; both private PostgreSQL LISTEN connections were terminated and their replacements verified. All 1,200 ACKed messages remained durable and were read through authenticated authoritative HTTP.

The default queue consumer used batch size 1 and two-second polling; 1,171 measured jobs remained created at drain. Separately, this baseline mirrored the existing production widget with authoritative GET on WS ready/cursor plus unconditional five-second polling for all 1,000 visitors. The repeating empty-read bursts also exceeded the ACK/delivery latency limits outside restart windows. The next measurement changes production and harness protocol together to GET on ready/cursor, disconnected fallback, and retry for genuinely pending undelivered messages. It is a different request workload; do not describe it as an unchanged-traffic comparison. Socket count, message rate, datasets, resources, disruptions, and thresholds stay fixed.

Actual domain consumer start is measured here. No implemented task-08 notification/SMTP handler exists, so this does not satisfy notification end-to-end acceptance. No inference, mail, ZIP ingestion, remote service, or browser UI is exercised.

`raw-metrics.tar.gz` preserves all safe raw ACK, delivery, queue-start, resource, fixture/stage, fault, import, fake-AI, and PostgreSQL metadata. No credentials, cookies, visitor tokens, message bodies, or private configuration are included. See `resource-summary.json` for sampled CPU, RAM, I/O, connection totals and archive checksum; PostgreSQL config and Docker HostConfig record enforced runtime limits.

Methodology reanalysis: the baseline measured ACK latency from actual send. Including generator delay (each raw `ack_ms + scheduled_lag_ms`) gives scheduled-offer ACK p95 **751 ms**, still FAIL. The original summary and raw archive remain unchanged. `methodology-reanalysis.json` records exact computation, sample count and the original ACK-file SHA256. The corrected harness includes generator stalls in all ACK and visitor/staff delivery latencies, explicitly tracks subscribed-staff delivery/completeness, and requires complete WS recovery within 30 seconds plus a final full ready socket profile.
