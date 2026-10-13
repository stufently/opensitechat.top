import { assertSemanticRoundtrip } from "./semantic-roundtrip.js";
import { commandKeyId } from "../../../packages/domain/src/privacy/tombstones.js";
import { claimJob } from "./fixture.js";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { Temporal } from "@js-temporal/polyfill";
import { withFullCatalog } from "./full-catalog-fixture.js";
import { quota, withTenant } from "./fixture.js";
import { CompositeStoragePort } from "../../../packages/adapters/src/storage/portability-spool.js";
import { S3Storage } from "../../../packages/adapters/src/storage/s3.js";
import { PortabilityImportRunner } from "../../../packages/adapters/src/portability/import-runner.js";
import type { MigrationAuthorityPort } from "../../../packages/domain/src/ports/migration-authority.js";
import { OwnedProcessRuntime } from "../../../scripts/operations/runtime.js";
import { acquireMigrationRetirement } from "../../../scripts/operations/privacy-operations.js";
import {
  LocalTombstoneStore,
  enrollLocalTombstoneStore,
} from "../../../packages/adapters/src/privacy/tombstones.js";
import { PrivacyQueueCleaner } from "../../../packages/adapters/src/privacy/queue.js";
import { PrivacyService } from "../../../packages/domain/src/privacy/deletion.js";
import type { TombstoneRecord } from "../../../packages/domain/src/ports/tombstones.js";

test.each([
  "roundtrip",
  "held-authority-stop",
  "remote-primary",
  "wrong-target",
  "visitor-replay",
  "resume-after-prune",
  "abort-after-quota",
] as const)(
  "runner %s uses actual stopped runtime and independent artifact proof",
  async (scenario) => {
    const dir = await mkdtemp("/var/tmp/task14-helper-runner-");
    let runtime: OwnedProcessRuntime | undefined;
    try {
      const origin = randomUUID(),
        required = "2020-01-01T00:00:00.000Z";
      const paths = {
        directory: `${dir}/source-journal`,
        backupDirectory: `${dir}/source-mirror`,
        originId: origin,
      };
      await mkdir(paths.directory, { mode: 0o700 });
      await mkdir(paths.backupDirectory, { mode: 0o700 });
      const coverage = await enrollLocalTombstoneStore({
        ...paths,
        retainedFrom: required,
      });
      const sourceJournal = new LocalTombstoneStore(paths);
      runtime = await OwnedProcessRuntime.open({
        directory: `${dir}/source-runtime`,
        installation: {
          schema_version: 1,
          installation_id: randomUUID(),
          project: `core-import-${randomUUID().slice(0, 8)}`,
          image: `opensitechat@sha256:${"a".repeat(64)}`,
          public_url: "https://source.example.test",
          storage: "local",
          created_at: new Date().toISOString(),
        },
      });
      await runtime.startServices(["api", "worker"]);
      expect(await runtime.runningServices()).toEqual(
        expect.arrayContaining(["api", "worker"]),
      );
      const owned = runtime;
      await withFullCatalog(
        async (f) => {
          expect(await owned.runningServices()).toEqual([]);
          const targetOrigin = randomUUID();
          const targetPaths = {
            directory: `${dir}/target-journal`,
            backupDirectory: `${dir}/target-mirror`,
            originId: targetOrigin,
          };
          await mkdir(targetPaths.directory, { mode: 0o700 });
          await mkdir(targetPaths.backupDirectory, { mode: 0o700 });
          await enrollLocalTombstoneStore({
            ...targetPaths,
            retainedFrom: required,
          });
          const targetJournal = new LocalTombstoneStore(targetPaths);
          const queue =
            scenario === "roundtrip"
              ? new PrivacyQueueCleaner(f.db.config.jobUrl)
              : undefined;
          const privacy = new PrivacyService(
            f.db.pool,
            f.storage,
            targetJournal,
            { hashingKey: f.db.config.hashingKey, queue },
          );
          if (
            scenario === "visitor-replay" ||
            scenario === "resume-after-prune"
          )
            await sourceJournal.appendAndSync({
              version: 1,
              id: randomUUID(),
              origin_id: origin,
              workspace_id: f.seeded.workspaceId,
              requested_at: new Date().toISOString(),
              subject: {
                kind: "visitor",
                visitor_id: f.rows.get("visitors")![0]!.id as string,
              },
              command_key_id: commandKeyId(f.db.config.hashingKey),
              deleted_command_hashes: [],
            });
          const authority: MigrationAuthorityPort = {
            acquire: async (input) => {
              expect(input.targetWorkspaceId).toBe(f.actor.workspaceId);
              expect(input.archiveObjectId).toBe(f.manifest.archive_id);
              expect(input.archiveObjectId).not.toBe(f.uploaded.id);
              const verify = async () => {
                const raw = await withTenant(
                  f.db.jobs,
                  f.seeded.workspaceId,
                  (tx) =>
                    tx.query(
                      "SELECT public.portability_completed_export_proof($1,$2,$3) AS proof",
                      [f.seeded.workspaceId, f.seeded.jobId, input.archiveHash],
                    ),
                );
                const p = raw.rows[0].proof;
                expect(p.source_origin_id).toBe(origin);
                expect(p.source_ledger_id).toBe(coverage.ledger_id);
                const object = (
                  await f.db.root.query(
                    "SELECT archive_ref FROM portability_jobs WHERE id=$1",
                    [f.seeded.jobId],
                  )
                ).rows[0].archive_ref;
                expect(object).toBe(input.archiveObjectId);
                return p;
              };
              const p = await verify();
              const retirement = await acquireMigrationRetirement({
                targetWorkspaceId: input.targetWorkspaceId,
                archiveHash: input.archiveHash,
                source: owned,
                sourceWorkspaceId: f.seeded.workspaceId,
                pins: {
                  hostJournal: paths.directory,
                  hostMirror: paths.backupDirectory,
                  originId: origin,
                  ledgerId: coverage.ledger_id,
                  requiredFrom: required,
                },
                readOwned: async () => {
                  const c = await sourceJournal.coverage();
                  const records: TombstoneRecord[] = [];
                  for await (const record of sourceJournal.records({
                    through: c.head.cursor,
                  }))
                    records.push(record);
                  return { ...c, records };
                },
              });
              return {
                proof: {
                  retirementId: retirement.retirementId,
                  sourceArtifactId: f.seeded.jobId,
                  archiveObjectId: input.archiveObjectId,
                  archiveHash: input.archiveHash,
                  targetWorkspaceId: input.targetWorkspaceId,
                  sourceWorkspaceId: f.seeded.workspaceId,
                  sourceOriginId: origin,
                  sourceLedgerId: coverage.ledger_id,
                  requiredFrom: required,
                  snapshotAt: Temporal.Instant.from(p.snapshot_at).toString({
                    fractionalSecondDigits: 6,
                  }),
                  snapshotHead: {
                    cursor: p.through_cursor,
                    digest: p.through_digest,
                  },
                  through: retirement.through,
                  sourceGateId: p.source_gate_id,
                },
                records: () => retirement.records(),
                assertCurrent: async () => {
                  await retirement.assertCurrent();
                  await verify();
                },
                close: () => retirement.close(),
              };
            },
          };
          if (scenario === "remote-primary") {
            let enter!: () => void, release!: () => void;
            const entered = new Promise<void>((r) => {
                enter = r;
              }),
              gate = new Promise<void>((r) => {
                release = r;
              });
            const remote = new S3Storage({
              bucket: "test-owned",
              region: "test",
              client: {
                send: async () => {
                  enter();
                  await gate;
                  throw new Error("owned remote outcome unknown");
                },
              },
            });
            const composite = new CompositeStoragePort({
              primary: remote,
              spool: f.storage.spool,
            });
            const remoteRunner = new PortabilityImportRunner(
              f.db.pool,
              f.db.jobs,
              composite,
              quota,
              {
                hashingKey: f.db.config.hashingKey,
                originId: targetOrigin,
                journal: targetJournal,
                privacy,
                authority,
              },
            );
            const running = remoteRunner.execute({
              workspaceId: f.actor.workspaceId,
              jobId: f.jobId,
              fence: f.fence,
            });
            void running.catch(() => undefined);
            try {
              await entered;
              expect(
                (
                  await f.db.root.query(
                    "SELECT storage_kind FROM portability_writers WHERE job_id=$1",
                    [f.jobId],
                  )
                ).rows[0].storage_kind,
              ).toBe("remote");
            } finally {
              release();
              await running.catch(() => undefined);
              await remoteRunner.stop();
              await privacy.stop();
            }
            expect(
              (
                await f.db.root.query(
                  "SELECT state FROM portability_writers WHERE job_id=$1",
                  [f.jobId],
                )
              ).rows[0].state,
            ).toBe("unknown");
            expect(
              (
                await f.db.root.query(
                  "SELECT temporary_byte_cap::text cap FROM portability_jobs WHERE id=$1",
                  [f.jobId],
                )
              ).rows[0].cap,
            ).toBe("4");
            return;
          }
          if (scenario === "held-authority-stop") {
            let enter!: () => void, release!: () => void;
            const entered = new Promise<void>((r) => {
                enter = r;
              }),
              gate = new Promise<void>((r) => {
                release = r;
              });
            const held: MigrationAuthorityPort = {
              acquire: async (input) => {
                enter();
                await gate;
                return authority.acquire(input);
              },
            };
            const pendingRunner = new PortabilityImportRunner(
              f.db.pool,
              f.db.jobs,
              f.storage,
              quota,
              {
                hashingKey: f.db.config.hashingKey,
                originId: targetOrigin,
                journal: targetJournal,
                privacy,
                authority: held,
                stopTimeoutMs: 50,
              },
            );
            const running = pendingRunner.execute({
              workspaceId: f.actor.workspaceId,
              jobId: f.jobId,
              fence: f.fence,
            });
            void running.catch(() => undefined);
            try {
              await entered;
              await expect(pendingRunner.stop()).rejects.toMatchObject({
                code: "STOP_TIMEOUT",
              });
              expect(
                (
                  await f.db.root.query(
                    "SELECT lifecycle FROM workspaces WHERE id=$1",
                    [f.actor.workspaceId],
                  )
                ).rows[0].lifecycle,
              ).toBe("active");
            } finally {
              release();
              await running.catch(() => undefined);
              await pendingRunner.stop();
              await privacy.stop();
            }
            expect(
              (
                await f.db.root.query(
                  "SELECT lifecycle FROM workspaces WHERE id=$1",
                  [f.actor.workspaceId],
                )
              ).rows[0].lifecycle,
            ).toBe("active");
            return;
          }
          const usedAuthority: MigrationAuthorityPort =
            scenario === "wrong-target"
              ? {
                  acquire: async (input) => {
                    const bound = await authority.acquire(input);
                    return {
                      ...bound,
                      proof: {
                        ...bound.proof,
                        targetWorkspaceId: randomUUID(),
                      },
                    };
                  },
                }
              : authority;
          const commitAbort = new AbortController();
          const importQuota =
            scenario === "abort-after-quota"
              ? {
                  preview: quota.preview.bind(quota),
                  reserve: quota.reserve.bind(quota),
                  reserveTemporaryUpTo: quota.reserveTemporaryUpTo.bind(quota),
                  bindArchive: quota.bindArchive.bind(quota),
                  release: quota.release.bind(quota),
                  commit: async (...args: Parameters<typeof quota.commit>) => {
                    await quota.commit(...args);
                    commitAbort.abort();
                  },
                }
              : quota;
          const runner = new PortabilityImportRunner(
            f.db.pool,
            f.db.jobs,
            f.storage,
            importQuota,
            {
              hashingKey: f.db.config.hashingKey,
              originId: targetOrigin,
              journal: targetJournal,
              privacy,
              authority: usedAuthority,
            },
          );
          try {
            if (scenario === "abort-after-quota") {
              await expect(
                runner.execute(
                  {
                    workspaceId: f.actor.workspaceId,
                    jobId: f.jobId,
                    fence: f.fence,
                  },
                  { signal: commitAbort.signal },
                ),
              ).rejects.toMatchObject({ code: "ABORTED" });
              expect(
                (
                  await f.db.root.query(
                    "SELECT lifecycle FROM workspaces WHERE id=$1",
                    [f.actor.workspaceId],
                  )
                ).rows[0].lifecycle,
              ).toBe("importing");
              for (const table of [
                "sites",
                "messages",
                "attachments",
                "attachment_objects",
                "storage_reservations",
              ])
                expect(
                  (
                    await f.db.root.query(
                      `SELECT count(*)::int n FROM ${table} WHERE workspace_id=$1`,
                      [f.actor.workspaceId],
                    )
                  ).rows[0].n,
                  table,
                ).toBe(0);
              expect(
                (
                  await f.db.root.query(
                    "SELECT temporary_byte_cap::text cap,protocol_quota->>'state' AS state FROM portability_jobs WHERE id=$1",
                    [f.jobId],
                  )
                ).rows[0],
              ).toEqual({ cap: "4", state: "reserved" });
              expect(
                (
                  await f.db.root.query(
                    "SELECT count(*)::int n FROM portability_objects WHERE job_id=$1 AND state='ready'",
                    [f.jobId],
                  )
                ).rows[0].n,
              ).toBe(1);
              return;
            }
            if (scenario === "wrong-target") {
              await expect(
                runner.execute({
                  workspaceId: f.actor.workspaceId,
                  jobId: f.jobId,
                  fence: f.fence,
                }),
              ).rejects.toMatchObject({ code: "PROOF_INVALID" });
              expect(
                (
                  await f.db.root.query(
                    "SELECT lifecycle FROM workspaces WHERE id=$1",
                    [f.actor.workspaceId],
                  )
                ).rows[0].lifecycle,
              ).toBe("active");
              return;
            }
            if (scenario === "resume-after-prune") {
              const request = (
                await f.db.root.query(
                  "SELECT validation_job_id,idempotency_key,requester_hash FROM portability_jobs WHERE id=$1",
                  [f.jobId],
                )
              ).rows[0];
              const abort = new AbortController();
              const reconcile = privacy.reconcile.bind(privacy);
              privacy.reconcile = async (
                ...args: Parameters<typeof reconcile>
              ) => {
                const result = await reconcile(...args);
                abort.abort();
                return result;
              };
              await expect(
                runner.execute(
                  {
                    workspaceId: f.actor.workspaceId,
                    jobId: f.jobId,
                    fence: f.fence,
                  },
                  { signal: abort.signal },
                ),
              ).rejects.toMatchObject({ code: "ABORTED" });
              privacy.reconcile = reconcile;
              const retry = await withTenant(
                f.db.pool,
                f.actor.workspaceId,
                (tx) =>
                  tx.query(
                    "SELECT portability_prepare_import($1,$2,$3,$4,$5) AS id",
                    [
                      request.validation_job_id,
                      request.idempotency_key,
                      f.actor.membershipId,
                      f.actor.userId,
                      request.requester_hash,
                    ],
                  ),
              );
              expect(retry.rows[0].id).toBe(f.jobId);
              expect(
                (
                  await f.db.root.query(
                    "SELECT count(*)::int n FROM portability_rows WHERE job_id=$1 AND entity='messages'",
                    [f.jobId],
                  )
                ).rows[0].n,
              ).toBe(0);
              await f.db.root.query(
                "UPDATE portability_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
                [f.jobId],
              );
              const next = await claimJob(f.db);
              expect(next.id).toBe(f.jobId);
              await runner.execute({
                workspaceId: f.actor.workspaceId,
                jobId: f.jobId,
                fence: next.fence,
              });
            } else
              await runner.execute({
                workspaceId: f.actor.workspaceId,
                jobId: f.jobId,
                fence: f.fence,
              });
            expect(
              (
                await f.db.root.query(
                  "SELECT state,phase FROM portability_jobs WHERE id=$1",
                  [f.jobId],
                )
              ).rows[0],
            ).toEqual({ state: "completed", phase: "done" });
            if (
              scenario === "visitor-replay" ||
              scenario === "resume-after-prune"
            ) {
              expect(
                (
                  await f.db.root.query(
                    "SELECT count(*)::int n FROM messages WHERE workspace_id=$1",
                    [f.actor.workspaceId],
                  )
                ).rows[0].n,
              ).toBe(0);
              expect(
                (
                  await f.db.root.query(
                    "SELECT count(*)::int n FROM attachments WHERE workspace_id=$1",
                    [f.actor.workspaceId],
                  )
                ).rows[0].n,
              ).toBe(0);
              return;
            }
            await assertSemanticRoundtrip(f);
            await queue?.start();
            expect(
              (
                await f.db.root.query(
                  "SELECT count(*)::int n FROM attachments WHERE workspace_id=$1",
                  [f.actor.workspaceId],
                )
              ).rows[0].n,
            ).toBe(1);
            expect(
              (
                await f.db.root.query(
                  "SELECT used_bytes::text bytes FROM storage_accounts WHERE workspace_id=$1",
                  [f.actor.workspaceId],
                )
              ).rows[0].bytes,
            ).toBe("4");
            expect(
              (
                await f.db.root.query(
                  "SELECT count(*)::int n FROM memberships WHERE workspace_id=$1",
                  [f.actor.workspaceId],
                )
              ).rows[0].n,
            ).toBe(2);
            const attachmentKey = (
              await f.db.root.query(
                "SELECT object_key FROM attachment_objects WHERE workspace_id=$1",
                [f.actor.workspaceId],
              )
            ).rows[0].object_key as string;
            await targetJournal.appendAndSync({
              version: 1,
              id: randomUUID(),
              origin_id: targetOrigin,
              workspace_id: f.actor.workspaceId,
              requested_at: new Date().toISOString(),
              subject: { kind: "workspace" },
              command_key_id: commandKeyId(f.db.config.hashingKey),
              deleted_command_hashes: [],
            });
            await privacy.reconcile(f.db.jobs);
            expect(
              (
                await f.db.root.query(
                  "SELECT lifecycle FROM workspaces WHERE id=$1",
                  [f.actor.workspaceId],
                )
              ).rows[0].lifecycle,
            ).toBe("deleted");
            for (const table of [
              "portability_jobs",
              "portability_rows",
              "portability_idmaps",
              "portability_mapped_intents",
              "portability_objects",
              "portability_writers",
              "portable_actors",
              "invitations",
              "conversations",
              "attachments",
            ])
              expect(
                (
                  await f.db.root.query(
                    `SELECT count(*)::int n FROM ${table} WHERE workspace_id=$1`,
                    [f.actor.workspaceId],
                  )
                ).rows[0].n,
                table,
              ).toBe(0);
            await expect(f.storage.open(attachmentKey)).rejects.toThrow();
            const original = await f.storage.open(f.seeded.readyKey);
            await original.cancel();
          } finally {
            await runner.stop();
            await privacy.stop();
            await queue?.stop();
          }
        },
        {
          prepareOnly: true,
          source: {
            originId: origin,
            ledgerId: coverage.ledger_id,
            requiredFrom: required,
            head: coverage.head,
            stopBeforeCapture: () => owned.stopWriters(),
          },
        },
      );
    } finally {
      await runtime?.close();
      await rm(dir, { recursive: true, force: true });
    }
  },
);
