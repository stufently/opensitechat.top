Measured full result: PASS. Early transport/queue scope only; notification end-to-end acceptance remains pending task08.

Source commit: `a5ba2e1a68433b85c9fd497ea5d9502abae13819`; source-tree SHA256: `3346576007917113a586835820c9521cdc471c51ee9b24487fe204def844677d`. Exact manifest, pinned images, PostgreSQL config, enforced Docker HostConfig, safe raw samples and resource summary are preserved beside this report.

| Measurement | Result | Required |
| --- | ---: | ---: |
| ACK p95 | 27 ms | <500 ms |
| Authoritative delivery p95 | 37 ms | <1000 ms |
| Staff authoritative delivery p95 | 41 ms | <1000 ms |
| Worst visitor/staff p95 | 41 ms | <1000 ms |
| Actual domain consumer maximum start | 4444 ms | <5000 ms |
| Scheduled / ACK / delivered | 36000 / 36000 / 36000 | All |
| Missing committed / duplicate committed | 0 / 0 | 0 / 0 |
| Expected / delivered subscribed staff messages | 1800 / 1800 | All matching ACK IDs |
| Measured event consumers started | 36000 / 36000 | All |

Offered-load interval: 2026-10-11T17:47:40.236Z–2026-10-11T18:17:40.236Z, exactly 1800 seconds at20messages/s. Finite catch-up/drain and durability verification finish at metrics cutoff 2026-10-11T18:17:45.757Z; latency tails remain included against the original thresholds. Fixture:1000visitor+50staff sockets;100workspaces/100sites/1millionhistorical messages/50kpublished chunks;twoAPI processes. All components share one enforced4CPU8GiB cgroup with network disabled and no additional swap. Imports=1798; delayed local fakeAI starts=884; disruptions={"api":true,"worker":true,"listen":true}. Failures=[].

Protocol: coalesced authoritative GET on WS ready/cursor and HTTP ACK, five-second disconnected fallback only, 2500 ms reconnect; latency starts at scheduled offered time. All 1000+50 sockets must recover within 30 seconds and remain fully ready at finish. Socket metrics={"visitor":500,"staff":25,"outsideFaultVisitor":1000,"outsideFaultStaff":50,"recovery_ms":6794,"recovery_failed":false,"final":{"visitor":1000,"staff":50}}. Queue metrics include only starts at or before finished_at; later raw shutdown entries are excluded. This changes HTTP traffic from the baseline's unconditional polling; the runs are not an unchanged-traffic comparison. Message rate, sockets, fixtures, resource budget, delays/imports, required disruptions and original thresholds remain fixed. Domain consumer start is measured, not SMTP/notification delivery. No inference/mail/ZIP/browser UI is exercised.
