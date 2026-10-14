# Free SaaS installation

The same codebase supports `APP_MODE=selfhosted` and `APP_MODE=saas`. Paid plans, checkout and billing are intentionally deferred. Self-hosted workspaces retain their existing installation workflow and have no SaaS licensing caps. Free SaaS caps are described in [free quota acceptance](../acceptance/task15-free-quota-completion/report.md).

Configure the public and widget URLs, database role connections, independent privacy/transfer journals and private storage using the existing installation instructions. Use disk-backed private directories; temporary CLI and test work uses `/var/tmp`. The application keeps ZIP staging in the configured private portability spool even when primary attachment storage is S3.

Public SaaS signup requires a configured SMTP endpoint. The transport requires TLS and validates its certificate; use `smtps://` or a server that supports verified STARTTLS. Set `FROM_EMAIL` to the operator's actual sender. Set the existing `S3_BUCKET`, `S3_REGION`, optional `S3_ENDPOINT`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` and `S3_FORCE_PATH_STYLE` settings for private S3 storage. Keep operator environment files private. The application sends authenticated SDK requests and does not give visitors object-store URLs.

A registrant verifies their global account email, signs in and creates a workspace. SQL refuses SaaS workspace creation until the stored email is verified. The new workspace and Owner membership are active; a separate private visitor gate remains pending. Owner/Admin access requires proof from the current session's actual two-factor configuration. Enable the authenticator before creating the site and confirming its domain.

In Sites, enter the exact public HTTPS origin. Issue a DNS TXT or file challenge using the current password. Publish the displayed token at `_opensitechat.<hostname>` or the exact `/.well-known/opensitechat-verification.txt` URL. A challenge expires after thirty minutes, is bound to its workspace/site/origin and can be consumed once. Issue a new challenge when the old one expires. Confirmation uses public DNS addresses or a pinned, certificate-verified HTTPS request and rechecks authorization after the network operation. No private-address HTTP requests are allowed.

After confirmation, copy the widget installation snippet and open the website to check the widget. The test button opens the website; it does not certify that the snippet was installed. Revoking a SaaS origin closes the gate and revokes existing visitor sessions. New bootstrap requests, authenticated config reads, conversation operations and realtime credential checks read current database admission. Domain proof tokens are displayed only in component memory, not durable browser storage or URLs.

## Trusted reverse proxies

`TRUSTED_PROXY_CIDRS` is a comma-separated list of the operator's actual trusted IPv4/IPv6 proxy networks. An empty value trusts only the TCP socket peer and ignores `X-Forwarded-For`. Invalid CIDRs fail startup before database pools are created. Set this explicitly when a reverse proxy forwards all visitors from its own socket address; otherwise those visitors correctly share that peer's admission budget. The resolver walks the forwarded chain from the trusted side, bounds its length, stops at the first untrusted hop and canonicalizes mapped IPv4/IPv6 addresses.

Public admission is shared through PostgreSQL across API instances: thirty sessions per ten minutes per IP/site; ten new conversations per hour per IP/site, three per visitor/hour, sixty new conversations per site/minute; messages have a burst of five and a rolling twenty/minute/session limit. A 429 response includes `Retry-After`. Raw IPs are neither stored nor logged by admission. The worker clears expired HMAC metadata in bounded, tenant-scoped batches. Canonical successful command replay precedes admission and quota debits; conflicting replay and rejected new commands preserve business state.

AI stays unavailable until the operator separately configures application-owned provider profiles. Existing personal engineering profiles are not application deployment credentials. Configure these later using [local CLI images](local-cli-images.md).

## Local evidence and production prerequisites

The implementation has been exercised with real PostgreSQL roles, two API instances, EN/RU Chromium/Firefox/WebKit signup and domain workflows, a local certificate-verified SMTP mailbox and isolated real MinIO storage. The S3 checks cover attachments, actual primary-file reads during ZIP publication, multipart/cleanup behavior and privacy deletion. This evidence does not replace validation of the operator's actual DNS, sender delivery, external hosting, bucket permissions, durable journal mounts and application AI profile. No customer pilots or external deployment are claimed.
