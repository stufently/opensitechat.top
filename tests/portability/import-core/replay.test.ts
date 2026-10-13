import { randomUUID } from "node:crypto";
import { mkdtemp, rm, mkdir } from "node:fs/promises";
import { expect, test } from "vitest";
import { withFullCatalog } from "./full-catalog-fixture.js";
import { claimJob, expectSqlState, withTenant, quota } from "./fixture.js";
import {
  LocalTombstoneStore,
  enrollLocalTombstoneStore,
} from "../../../packages/adapters/src/privacy/tombstones.js";
import { PrivacyService } from "../../../packages/domain/src/privacy/deletion.js";
import { commandKeyId } from "../../../packages/domain/src/privacy/tombstones.js";
import { mapRetiredTombstone } from "../../../packages/domain/src/portability/mapped-intents.js";
import type { TombstoneIntent } from "../../../packages/domain/src/ports/tombstones.js";

test.each(["visitor", "range"] as const)(
  "durable mapped %s replay prunes frozen stage and resume cannot resurrect messages",
  async (kind) => {
    await withFullCatalog(async (f) => {
      const attachment = f.rows.get("attachments")![0]!;
      const object = randomUUID(),
        writer = randomUUID(),
        origin = randomUUID();
      const r = await f.worker((tx) =>
        tx.query(
          "SELECT * FROM public.portability_import_register_attachment($1,$2,$3,$4,$5,$6,$7)",
          [f.jobId, f.fence, attachment.id, writer, object, origin, "local"],
        ),
      );
      const key = String(r.rows[0].object_key);
      await f.storage.put(key, f.blob, "text/plain");
      await f.worker((tx) =>
        tx.query("SELECT public.portability_writer_terminal($1,$2,$3,$4)", [
          f.jobId,
          f.fence,
          writer,
          origin,
        ]),
      );
      await f.worker((tx) =>
        tx.query(
          "SELECT public.portability_import_bind_attachment($1,$2,$3,$4,$5,$6)",
          [
            f.jobId,
            f.fence,
            attachment.id,
            object,
            f.blobHash,
            String(f.blob.length),
          ],
        ),
      );
      await f.worker((tx) =>
        tx.query("SELECT public.portability_import_finish_stage($1,$2,$3)", [
          f.jobId,
          f.fence,
          f.uploaded.sha256,
        ]),
      );
      const dir = await mkdtemp("/var/tmp/task14-helper-mapped-replay-");
      let privacy: PrivacyService | undefined;
      try {
        const targetOrigin = randomUUID();
        const paths = {
          directory: `${dir}/journal`,
          backupDirectory: `${dir}/mirror`,
          originId: targetOrigin,
        };
        await mkdir(paths.directory, { mode: 0o700 });
        await mkdir(paths.backupDirectory, { mode: 0o700 });
        await enrollLocalTombstoneStore({
          ...paths,
          retainedFrom: "2020-01-01T00:00:00.000Z",
        });
        const journal = new LocalTombstoneStore(paths);
        const visitor = f.rows.get("visitors")![0]!.id as string;
        const sourceIntent: TombstoneIntent = {
          version: 1,
          id: randomUUID(),
          workspace_id: f.proof.sourceWorkspaceId,
          origin_id: f.proof.sourceOriginId,
          requested_at: "2026-10-12T00:00:00.000Z",
          subject:
            kind === "visitor"
              ? { kind: "visitor", visitor_id: visitor }
              : {
                  kind: "range",
                  conversation_id: f.rows.get("conversations")![0]!
                    .id as string,
                  cutoff: "2099-01-01T00:00:00.000Z",
                  through_seq: f.rows
                    .get("messages")!
                    .reduce(
                      (max, row) =>
                        BigInt(row.seq as string) > BigInt(max)
                          ? (row.seq as string)
                          : max,
                      "0",
                    ),
                },
          command_key_id: commandKeyId(f.db.config.hashingKey),
          deleted_command_hashes: [],
        };
        const sourceRecord = {
          intent: sourceIntent,
          receipt: {
            ledger_id: f.proof.sourceLedgerId,
            cursor: "1",
            digest: "cc".repeat(32),
          },
        };
        const proof = {
          ...f.proof,
          through: { cursor: "1", digest: sourceRecord.receipt.digest },
        };
        await f.worker((tx) =>
          tx.query(
            "SELECT public.portability_import_refresh_authority($1,$2,$3)",
            [f.jobId, f.fence, JSON.stringify(proof)],
          ),
        );
        const requestedAt = (
          await f.db.root.query(
            "SELECT created_at FROM portability_jobs WHERE id=$1",
            [f.jobId],
          )
        ).rows[0].created_at.toISOString();
        const mapped = await mapRetiredTombstone(
          {
            sourceWorkspaceId: proof.sourceWorkspaceId,
            sourceOriginId: proof.sourceOriginId,
            sourceLedgerId: proof.sourceLedgerId,
            targetWorkspaceId: f.actor.workspaceId,
            targetOriginId: targetOrigin,
            targetCommandKeyId: commandKeyId(f.db.config.hashingKey),
            importJobId: f.jobId,
            requestedAt,
          },
          sourceRecord,
          {
            resolve: async (entity, id) => ({
              kind: "mapped",
              id: await f.resolve(entity, id),
            }),
          },
        );
        if (mapped.kind !== "intent")
          throw new Error("fixture expected mapped intent");
        const associate = () =>
          f.worker((tx) =>
            tx.query(
              "SELECT public.portability_import_associate_intent($1,$2,$3,$4)",
              [
                f.jobId,
                f.fence,
                JSON.stringify(sourceRecord),
                JSON.stringify(mapped.intent),
              ],
            ),
          );
        await expectSqlState(
          () =>
            f.worker((tx) =>
              tx.query(
                "SELECT public.portability_import_associate_intent($1,$2,$3,$4)",
                [
                  f.jobId,
                  f.fence,
                  JSON.stringify(sourceRecord),
                  JSON.stringify({
                    ...mapped.intent,
                    workspace_id: randomUUID(),
                  }),
                ],
              ),
            ),
          "22023",
        );
        await associate();
        await associate();
        await expectSqlState(
          () =>
            f.worker((tx) =>
              tx.query("SELECT public.portability_import_replayed($1,$2,$3)", [
                f.jobId,
                f.fence,
                mapped.intent.id,
              ]),
            ),
          "42501",
        );
        await expectSqlState(
          () =>
            f.worker((tx) =>
              tx.query("SELECT public.portability_import_seal($1,$2,$3)", [
                f.jobId,
                f.fence,
                f.uploaded.sha256,
              ]),
            ),
          "42501",
        );
        expect((await journal.coverage()).head.cursor).toBe("0"); // association precedes irreversible external ACK
        await journal.appendAndSync(mapped.intent);
        privacy = new PrivacyService(f.db.pool, f.storage, journal, {
          hashingKey: f.db.config.hashingKey,
        });
        try {
          await privacy.reconcile(f.db.jobs);
        } catch (e) {
          const diag = (
            await f.db.root.query(
              "SELECT phase,processed,state,(SELECT count(*) FROM portability_rows WHERE workspace_id=$1) AS staged,(SELECT count(*) FROM portability_objects WHERE workspace_id=$1) AS objects,(SELECT count(*) FROM portability_writers WHERE workspace_id=$1) AS writers,(SELECT count(*) FROM privacy_object_deletions WHERE workspace_id=$1 AND NOT done) AS pending FROM privacy_jobs WHERE workspace_id=$1",
              [f.actor.workspaceId],
            )
          ).rows;
          throw new Error(`SAFE_REPLAY_DIAG ${JSON.stringify(diag)}`, {
            cause: e,
          });
        }
        await f.worker((tx) =>
          tx.query("SELECT public.portability_import_replayed($1,$2,$3)", [
            f.jobId,
            f.fence,
            mapped.intent.id,
          ]),
        );
        expect(
          (
            await f.db.root.query(
              "SELECT count(*)::int n FROM portability_rows WHERE job_id=$1 AND entity IN ('messages','attachments')",
              [f.jobId],
            )
          ).rows[0].n,
        ).toBe(0);
        await expect(f.storage.open(key)).rejects.toThrow();
        if (kind === "range") {
          const c = (
            await f.db.root.query(
              "SELECT payload FROM portability_rows WHERE job_id=$1 AND entity='conversations'",
              [f.jobId],
            )
          ).rows[0].payload;
          expect(c.retention_floor).toBe(String(BigInt(c.next_seq) - 1n));
          expect(c.public_retention_floor).toBe(c.last_public_seq);
          expect(c.visibility_epoch).toBe(
            Number(f.rows.get("conversations")![0]!.visibility_epoch) + 1,
          );
          await f.worker((tx) =>
            tx.query("SELECT public.portability_import_replayed($1,$2,$3)", [
              f.jobId,
              f.fence,
              mapped.intent.id,
            ]),
          );
        }
        expect(
          (
            await f.db.root.query(
              "SELECT state,phase FROM portability_jobs WHERE id=$1",
              [f.jobId],
            )
          ).rows[0],
        ).toEqual({ state: "running", phase: "objects" });
        await f.db.root.query(
          "UPDATE portability_jobs SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1",
          [f.jobId],
        );
        const next = await claimJob(f.db);
        expect(next.id).toBe(f.jobId);
        await expectSqlState(
          () =>
            f.worker((tx) =>
              tx.query(
                "SELECT public.portability_import_stage($1,$2,$3,$4,$5)",
                [
                  f.jobId,
                  next.fence,
                  "messages",
                  "0",
                  JSON.stringify(f.rows.get("messages")![0]),
                ],
              ),
            ),
          "42501",
        );
        await f.worker((tx) =>
          tx.query(
            "SELECT public.portability_import_refresh_authority($1,$2,$3)",
            [f.jobId, next.fence, JSON.stringify(proof)],
          ),
        );
        const nonce = (
          await f.worker((tx) =>
            tx.query(
              "SELECT public.portability_import_seal($1,$2,$3) AS nonce",
              [f.jobId, next.fence, f.uploaded.sha256],
            ),
          )
        ).rows[0].nonce;
        await withTenant(f.db.pool, f.actor.workspaceId, async (tx) => {
          const a = await tx.query(
            "SELECT public.portability_import_activate($1,$2,$3,$4,$5) AS bytes",
            [f.jobId, next.fence, nonce, f.actor.membershipId, f.actor.userId],
          );
          expect(a.rows[0].bytes).toBe("0");
          await quota.commit(tx, {
            jobId: f.jobId,
            reservationId: f.reservationId,
            actualBytes: "0",
          });
        });
        expect(
          (
            await f.db.root.query(
              "SELECT count(*)::int n FROM messages WHERE workspace_id=$1",
              [f.actor.workspaceId],
            )
          ).rows[0].n,
        ).toBe(0);
      } finally {
        await privacy?.stop();
        await rm(dir, { recursive: true, force: true });
      }
    });
  },
);
