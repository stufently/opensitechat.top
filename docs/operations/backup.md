# Private backup and fresh-target restore

These are operational recovery archives, not sanitized workspace exports or support bundles. They contain the database, including tenant text, account password hashes and sessions, private local files, and three essential keys: `AUTH_SECRET`, `CREDENTIAL_MASTER_KEY`, `SESSION_HASH_KEY`. Protect archives as0600 in0700 directories, encrypt them with an operator-managed mechanism before off-host storage, restrict retention and rehearse recovery. A lost master key prevents decrypting existing records; a lost session hashing key breaks identity continuity.

```bash
export TMPDIR=/var/tmp
umask 077
export OSC_OPERATIONS_IMAGE='registry.example/opensitechat-operations@sha256:REPLACE_DIGEST'
bash scripts/backup.sh --installation /srv/opensitechat --output /srv/private-backups/backup-2026-10-11.tar
bash scripts/restore.sh --archive /srv/private-backups/backup-2026-10-11.tar --directory /srv/opensitechat-restored --public-url https://recovery.example.com
```

Backup requires the recognized installation directory and correctly labelled project/bind mounts. It takes a nonblocking host `flock` and PostgreSQL session advisory lock710090. It durably gates effects, stops/drains the owned proxy/API/worker, leaves PostgreSQL up, verifies required ready/attached image size+SHA256, and snapshots the DB and files while all application writers are stopped. It verifies copied images again before publication. This deliberately causes downtime. Only a complete private archive is published; existing output is refused. Success resumes exactly the previously running services, with a bounded readiness check. Failure/interruption keeps a non-idle gate and writers stopped; reboot does not clear it. SIGKILL may leave a private partial file, never a ready partial installation. Remove only an identified operation’s partial artifact after confirming its helper is gone and its locks released; do not run global temp/container cleanup.

Format1 is an uncompressed streaming USTAR containing `manifest.json`, custom `database.dump`, `installation-secrets.json` and `files/<generated-key>`. The manifest records backup/installation UUIDs, immutable image, PGmajor17, ordered migration checksums, counts and payload SHA256. It includes no text, original user filenames, destinations or secret values. Extraction rejects absolute/parent/drive paths, duplicate paths, links, PAX/GNU extensions, truncation, checksum mismatch and undeclared payloads. Default verification limits are10GiB expanded and100000 entries; the small essential-key JSON is capped at64KiB at both manifest validation and extraction header before buffering. These limits are operational scope, separate from future portability export. Checksums detect corruption; they do not authenticate an arbitrary SQL dump. Restore only operator-trusted archives.

Restore validates the full archive before creating any target. It accepts only a new directory/project/database/volumes, preserves internal IDs and required keys, generates fresh DB passwords, imports database ACLs and validates all four NOBYPASSRLS runtime roles, FORCE RLS, current Owner credential, schema checksums and required files. It refuses an occupied database, even if its contents look unrelated. It migrates only an image whose existing migration checksums match the archive. Restored files belong toUID1000. The source installation is never replaced or modified.

Source DB passwords, SMTP/VAPID environment credentials and CLI profiles are excluded. The database can contain encrypted provider records; keeping the master key does not authorize sending. Outgoing transports remain unconfigured and profiles empty until the operator explicitly enables them. Local storage is the supported backup scope. S3 mode returns `UNSUPPORTED_STORAGE`; a DB-only archive is not advertised as a complete S3 recovery. Versioned object snapshots and a staging drill remain separate work.

The restored API/proxy remain gated in `restore/verifying`; the saved Owner credential and data/schema/file checks precede explicit resume; actual HTTP Owner login is checked after resume. With privacy history, installation restore/resume also requires the stopped recognized source and the independent journal pair, checks fresh origin/ledger/coverage, replays through the current verified head and confirms all purge work has completed before traffic. Missing coverage refuses recovery. Use the trusted installation-level `node dist/operations.mjs resume --installation ABSOLUTE_TARGET` with the source, target and journal paths accessible to that process. Bare `node dist/setup.mjs resume` returns `HOST_REPLAY_REQUIRED` for restore. Resume shares the host/database operation locks and repeats the journal verification; an old receipt alone cannot clear the gate. See [privacy operations](privacy.md) for the recovery boundaries. Portable ZIP migration and its project-scoped SaaS write fence remain separate work; a complete local recovery test is not acceptance of those components.

For a container helper restoring privacy history, pass the existing source and both journal directories explicitly. The wrapper mounts those exact directories, with canonical absolute paths and no symlink components:

```bash
bash scripts/restore.sh --archive /srv/private-backups/backup.tar --directory /srv/opensitechat-restored --public-url https://recovery.example.com \
  --source-installation /srv/opensitechat \
  --privacy-journal /srv/private-privacy/journal --privacy-journal-mirror /srv/private-privacy/mirror \
  --privacy-origin-id ORIGIN_UUID --privacy-ledger-id LEDGER_UUID --privacy-required-from RETAINED_TIMESTAMP
bash scripts/resume.sh --installation /srv/opensitechat-restored \
  --source-installation /srv/opensitechat \
  --privacy-journal /srv/private-privacy/journal --privacy-journal-mirror /srv/private-privacy/mirror
```

Resume accepts either all three optional source/journal paths or none. Supplied paths must exactly match the private saved restore plan; they cannot replace its origin, ledger or coverage pins. A host Node process that already has access to the saved paths can keep using `node dist/operations.mjs resume --installation ABSOLUTE_TARGET` without these flags. A restore without a saved privacy plan rejects supplied source/journal paths. Keep the directories private and accessible to the trusted helper; no parent-of-journal or whole-host bind is added.

Daily cold dumps do not meet RPO15min. PITR/WAL, measured RTO4h, independent tombstone backup, release staging and off-host encrypted retention need separate measured acceptance. Source credentials and private fixture archives must never be committed or included in acceptance reports.

## Local physical recovery rehearsal

`pnpm test tests/restore/pitr.test.ts` creates two owned PostgreSQL17 containers with private disk directories. It takes an actual physical base backup, archives WAL, commits a target marker, selects a UTC recovery timestamp with microseconds, and commits later state that must be excluded. A fresh target restores the archived WAL to that timestamp. Before any application traffic, real privacy replay removes a visitor/messages deleted after the target and real transfer replay restores the later project write fence. The source remains stopped during recovery. Container ownership is checked before cleanup.

Set `OSC_PITR_EVIDENCE` to an operator-owned private output file for measured local basebackup, forced archival, physical recovery and recovery-plus-journal times. These are small fixture timings, not production RPO/RTO guarantees. Source `archive_timeout=60` and a forced WAL switch exercise the mechanism; they do not prove an off-host fifteen-minute loss bound. Docker Compose does not provision production WAL archival automatically. The operator must configure continuous, encrypted, durable off-host WAL/basebackup retention, monitor archive failures, preserve matching PostgreSQL major/extensions and rehearse on production-sized data. Keep the restored service gate closed until current independent deletion and transfer coverage is verified. See the [PostgreSQL17 recovery settings](https://www.postgresql.org/docs/17/runtime-config-wal.html#RUNTIME-CONFIG-WAL-RECOVERY-TARGET) for target time and action.

This drill does not snapshot/version an external S3 bucket. Restore the corresponding verified object bytes separately and run the existing file digest/size checks; do not open traffic with missing attachments or treat a database PITR as object-store recovery.
