# Local CLI runtime images

The standard runtime leaves AI off until the operator configures a dedicated application profile and a matching binary. It contains no CLI binaries or personal profiles. A custom image can package the public Codex software and an explicitly supplied Grok executable as described below; authentication remains in a separate private application profile. The CLI providers use private working directories under `/var/tmp`; persistent app-owned profiles alone retain refresh state. SaaS does not accept a shared self-hosted CLI profile as a platform entitlement.

Build the application and separate trusted operations image from the same reviewed source:

```bash
export TMPDIR=/var/tmp
umask 077
docker build --target runtime -t opensitechat:local .
docker build --target operations -t opensitechat-operations:local .
docker image inspect opensitechat:local opensitechat-operations:local --format '{{.Id}}'
```

Local installer rehearsals accept those immutable image IDs. Published installations use registry digests. The operations image includes PostgreSQL17 tools, Docker CLI/Compose and `flock`; only this trusted local helper mounts the Docker socket. API and worker remain UID1000 without that mount.

To package pinned official Codex0.162.1, build the `codex` target with a reviewed base image digest:

```bash
docker build -f deploy/Dockerfile.cli --target codex \
  --build-arg OSC_BASE_IMAGE='registry.example/opensitechat@sha256:REPLACE_DIGEST' \
  -t opensitechat-cli:local .
```

For Grok, the operator supplies a binary in a dedicated private build-context directory containing only `grok`. The `with_grok` target requires that context and its SHA256, and verifies version1.0.50 including the observed build suffix with or without its stable channel marker. No download URL, personal authentication or redistribution permission is inferred from the host installation.

```bash
docker build -f deploy/Dockerfile.cli --target with_grok \
  --build-context grok_cli=/absolute/private/grok-binary-only \
  --build-arg OSC_BASE_IMAGE='registry.example/opensitechat@sha256:REPLACE_DIGEST' \
  --build-arg GROK_SHA256=REPLACE_EXACT_64_HEX \
  -t opensitechat-cli:local .
```

Configure `CLI_CODEX_BINARY=/usr/local/bin/codex` or `CLI_GROK_BINARY=/usr/local/bin/grok` and the corresponding `CLI_*_AUTH_FILE` under the private application `cli` bind directory. Provision each application account explicitly using the provider's supported local authentication flow. Installer backups exclude this directory; restore leaves CLI AI unconfigured. Image packaging and a successful `--version` check do not establish authenticated inference, spending limits or redistribution rights.

For explicitly provisioned SaaS tenants, bind separate application-owned profiles using the private `CLI_SAAS_PROFILES_FILE` registry. Shared self-hosted variables are ignored in SaaS mode; see [AI accounting and profile isolation](ai-accounting.md).
