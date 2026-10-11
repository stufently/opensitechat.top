# Backup-first upgrades and failure recovery

Use immutable application and operations images from reviewed matching source. No schema downgrade or automatic restore over a live source is supported.

```bash
export TMPDIR=/var/tmp
umask 077
export OSC_OPERATIONS_IMAGE='registry.example/opensitechat-operations@sha256:REPLACE_DIGEST'
bash scripts/upgrade.sh --installation /srv/opensitechat --image registry.example/opensitechat@sha256:REPLACE_NEW_DIGEST --backup-output /srv/private-backups/before-upgrade.tar
```

The helper recognizes the installation UUID/project/bind mounts, obtains host `flock` and PG session lock710090, checks the target image’s migration files, gates traffic/effects and stops its writers. Existing migrations must remain present with identical checksums. A complete DB/files/key backup is mandatory before migration. The migration runner independently serializes on its existing advisory lock and checks immutable migration checksums.

After migration, verify the target image’s exact schema, role/RLS safety, installed Owner and ready/attached files. While state remains `verifying`, persist the target image in metadata and `.env`, start only the gated API, and check `/health/runtime`, which verifies schema and installed Owner through the API’s actual runtime tenant/auth connections while the ordinary readiness and effect gates stay blocked. Independently verified schema/Owner/RLS/files remain required. The worker and proxy stay stopped throughout that preflight. Stop the temporary API if it was not previously running. Only successful preflight permits idle state and resuming the previous service profile; operational readiness receives a separate bounded check. Each health child has a7second deadline and the overall check has a60second deadline. Healthy inference is not a readiness prerequisite. This single-installation cold workflow does not prove a two-replica expand/contract rollout or previous-supported-release compatibility; those require release-specific testing.

Any failure keeps the durable operations gate non-idle and stops API/worker/proxy. Migration commits before a later failure can leave a newer partial schema; do not run the old image or edit immutable migration checksums. The helper never resets a live/foreign lease, drops a database, runs a down migration or overwrites the source. Keep the safe operation ID/error and the mandatory private archive. Diagnose privately with the reviewed release/migration source; raw SQL errors and credentials do not belong in logs or support bundles.

Recovery is an explicitly chosen fresh-target restore of the retained archive using its matching immutable image, followed by checks and the trusted resume command. A failed source cannot be silently reopened by ordinary backup/upgrade or by deleting state. Keep it stopped until the new target is verified; moving DNS/proxy traffic is an operator deployment decision. Advanced in-place migration repair is outside these scripts and requires a reviewed procedure. Root’s restore resume contract will gain tombstone replay in Task14.

Useful safe errors include `OPERATION_BUSY`, `UNRECOGNIZED_INSTALLATION`, `TARGET_EXISTS`, `INVALID_IMAGE`, `ARCHIVE_INVALID`, `CHECKSUM_MISMATCH`, `FILE_MISSING`, `UNSUPPORTED_STORAGE`, `BACKUP_FAILED`, `MIGRATION_FAILED`, `VERIFICATION_FAILED`. Exit1 never implies automatic recovery. Only operation-owned processes, staging and labelled resources may be cleaned; never use global Docker prune or reset another installation’s roles/credentials.
