Measured smoke result: FAIL. Smoke is not the thirty-minute acceptance gate.

Source commit: `cfe63f6c6e168a50b0dbe46fcfb7b623de8784a2`; source-tree SHA256: `4d62bce61bd243629bcf183ea1f7fd26ae4d10495bd3775db2a68dc9a476dbbc`. Exact manifest, pinned images, PostgreSQL config, enforced Docker HostConfig, safe raw samples and resource summary are preserved beside this report.

| Measurement | Result | Required |
| --- | ---: | ---: |
| ACK p95 | 30 ms | <500 ms |
| Authoritative delivery p95 | 132 ms | <1000 ms |
| Staff authoritative delivery p95 | 862 ms | <1000 ms |
| Worst visitor/staff p95 | 862 ms | <1000 ms |
| Actual domain consumer maximum start | 30524 ms | <5000 ms |
| Scheduled / ACK / delivered | 3600 / 3600 / 3600 | All |
| Missing committed / duplicate committed | 0 / 0 | 0 / 0 |
| Expected / delivered subscribed staff messages | 200 / 200 | All matching ACK IDs |
| Measured event consumers started | 3600 / 3600 | All |

Offered-load interval: 2026-10-11T16:53:19.040Z–2026-10-11T16:56:19.040Z, exactly180 seconds at20messages/s. Finite catch-up/drain and durability verification finish at metrics cutoff 2026-10-11T16:56:24.208Z; latency tails remain included against the original thresholds. Fixture:1000visitor+50staff sockets;100workspaces/100sites/1millionhistorical messages/50kpublished chunks;twoAPI processes. All components share one enforced4CPU8GiB cgroup with network disabled and no additional swap. Imports=179; delayed local fakeAI starts=86; disruptions={"api":true,"worker":true,"listen":true}. Failures=["queue_start_threshold"].

Protocol: coalesced authoritative GET on WS ready/cursor and HTTP ACK, five-second disconnected fallback only, 2500 ms reconnect; latency starts at scheduled offered time. All 1000+50 sockets must recover within 30 seconds and remain fully ready at finish. Socket metrics={"visitor":500,"staff":25,"outsideFaultVisitor":1000,"outsideFaultStaff":50,"recovery_ms":7523,"recovery_failed":false,"final":{"visitor":1000,"staff":50}}. Queue metrics include only starts at or before finished_at; later raw shutdown entries are excluded. This changes HTTP traffic from the baseline's unconditional polling; the runs are not an unchanged-traffic comparison. Message rate, sockets, fixtures, resource budget, delays/imports, required disruptions and original thresholds remain fixed. Domain consumer start is measured, not SMTP/notification delivery. No inference/mail/ZIP/browser UI is exercised.


The only strict failure is queue start. Three measured events (message indices1797/1798/1799) were created165/115/63ms before the worker SIGKILL and started30524/30475/30425ms later,26.5seconds after the restarted worker was ready. The original30-second dispatch lease is a strong candidate; see exact event IDs and timestamps in diagnosis.json. Fix and retest crash reclaim in production; do not waive late rows. The full thirty-minute profile has not been started.

All restart/LISTEN staff tails are included:200/200 expected staff deliveries, staffp95=862ms, worst visitor/staffp95=862ms. Planned API outage minimum500visitor/25staff; complete1000/50 restoration7523ms; outside-fault minimum and final profile1000/50. No missing or duplicate committed ACK messages.
