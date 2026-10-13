# Self-hosted installation

Use a Linux Docker Engine host with the Compose plugin. The application image and a separate `operations` image must be supplied as immutable image IDs or registry digests. Build both from the same reviewed source; the regular API/worker image does not receive the Docker socket. The trusted operations helper runs as root with the socket, so use only an operator-trusted image. Node24, PostgreSQL17 tools and `flock` run inside that helper; host Node is unnecessary.

The proposed minimum is 2vCPU,4GiB RAM and20GiB disk without local inference. This remains a hypothesis until a measured smoke. Docker rehearsals do not establish the clean-VPS installation≤15min release criterion. Allow disk for the database, private files and an additional full backup staging copy.

```bash
export TMPDIR=/var/tmp
umask 077
export OSC_OPERATIONS_IMAGE='registry.example/opensitechat-operations@sha256:REPLACE_DIGEST'
bash scripts/install.sh --directory /srv/opensitechat --image registry.example/opensitechat@sha256:REPLACE_DIGEST --public-url https://chat.example.com
```

To enroll a fresh independent privacy journal during installation, create two separate private directories outside the installation and add `--privacy-journal ABSOLUTE_DIRECTORY --privacy-journal-mirror ABSOLUTE_DIRECTORY --privacy-required-from ISO_TIMESTAMP`. These three flags are required together; `--privacy-origin-id UUID` is optional with the complete group. Both directories are mounted exactly by the helper and must have canonical absolute paths with no symlink components. Existing deletion history requires its original journal; fresh enrollment does not recover missing records.

The target directory must be absent and its parent must already exist. Existing directories, Compose projects, containers, volumes or networks are refused. There is no overwrite/force mode. `--project` optionally sets a lowercase project name. `--http-port` and `--https-port` set explicit host ports for an isolated rehearsal; defaults are80/443. DNS and TLS prerequisites remain the operator’s responsibility. Do not point a rehearsal at a live domain or reuse another installation’s ports.

The installer generates256bit random application keys, database passwords and initial setup token into a0600 `.env`; it never sources that file as shell code. Installation metadata is0600, the root is0700, and private `files`, `operations` and `cli` bind directories belong toUID1000. API, worker and helper use the same durable operations state. Every project resource has an installation UUID label. API readiness requires compatible schema, completed setup and idle operations state; liveness and initial setup stay accessible while awaiting setup.

Complete the Owner wizard within30minutes. The initial token remains only in private `.env`; no secret is printed. Alternatively run the packaged setup CLI in the owned API container with a private input file or stdin containing `{setup_token,name,email,password,workspace_name}`; passwords/tokens are never argv. Use `node dist/setup.mjs setup --input-file PRIVATE_FILE` or `node dist/setup.mjs setup` with stdin. After successful setup, the same token cannot initialize another Owner. Restarting does not renew expiry. A trusted local operator can run `node dist/setup.mjs renew --token-file ABSENT_PRIVATE_FILE` only before installation; renewed DB hash is authoritative and the stale `.env` token does not replace it. Follow the packaged CLI validation for the exact JSON fields.

Without SMTP, account invitation/reset and notification mail stay unavailable; supply dedicated credentials explicitly when ready to enable them. Restored provider configuration is also disabled by default. No test script sends external mail/push/inference.

Local CLI AI requires root’s reviewed custom image: pinned official Codex and, optionally, an operator-supplied Grok binary with explicit version/hash. Use dedicated app-owned private profiles. Never copy personal `.codex`/`.grok` profiles or assume a host symlink works in a container. Missing binary or authentication leaves AI off; remote providers require their own availability and do not imply offline inference.

Each command exits0 and prints one metadata-only JSON success, or exits1 with a safe error code. Raw tool stderr, connection URLs, database contents and secrets are not forwarded. `OSC_OPERATIONS_HOST_HELPER=/absolute/dist/operations.mjs` is an explicit development fallback requiring host Node24, PG17 tools, Docker and `flock`; production uses the separate operations container.
