import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { withEnrolledTransfer } from "./helpers/enrolled-transfer-fixture.js";
import {
  targetJournal,
  uploadArchive,
  validateArchive,
  portability,
} from "./helpers/operator-import-fixture.js";
import { PrivacyService } from "../../packages/domain/src/privacy/deletion.js";

test("cancel admitted import restores empty active target only after terminal cleanup", async () => {
  await withEnrolledTransfer(async (f) => {
    const enrolled = await f.service.enroll(f.targetOwner, {
      workspaceId: f.target.workspaceId,
      sourceUrl: f.tls.origin,
      credential: f.issued.credential,
    });
    const { originId, journal } = await targetJournal(f);
    const privacy = new PrivacyService(f.db.pool, f.storage, journal, {
      hashingKey: f.db.config.hashingKey,
    });
    const { upload, uploaded } = await uploadArchive(f, originId);
    const service = portability(f, originId, journal, privacy, f.service);
    try {
      const validation = await validateArchive(service, f, uploaded.id);
      const imported = await service.requestImport(
        f.target,
        { validationId: validation.id },
        randomUUID(),
      );
      const claimed = (
        await f.db.jobs.query("SELECT * FROM claim_portability_job()")
      ).rows[0];
      expect(claimed.id).toBe(imported.id);
      const binding = await (
        await f.service.authorityFor(f.target.workspaceId, enrolled.id)
      ).acquire({
        targetWorkspaceId: f.target.workspaceId,
        archiveHash: f.hash,
        archiveObjectId: f.objectId,
      });
      try {
        await binding.assertCurrent();
        await withTenant(f.db.jobs, f.target.workspaceId, (tx) =>
          tx.query("SELECT portability_import_admit($1,$2,$3::jsonb)", [
            imported.id,
            claimed.fence,
            JSON.stringify(binding.proof),
          ]),
        );
      } finally {
        await binding.close();
      }
      expect(
        (
          await f.db.root.query(
            "SELECT lifecycle FROM workspaces WHERE id=$1",
            [f.target.workspaceId],
          )
        ).rows[0].lifecycle,
      ).toBe("importing");
      const cancelled = await service.cancel(f.target, imported.id);
      expect(cancelled.state).toBe("revoked");
      await service.tick();
      expect(
        (
          await f.db.root.query(
            "SELECT lifecycle FROM workspaces WHERE id=$1",
            [f.target.workspaceId],
          )
        ).rows[0].lifecycle,
      ).toBe("active");
      expect(
        (
          await f.db.root.query("SELECT id FROM portability_jobs WHERE id=$1", [
            imported.id,
          ])
        ).rowCount,
      ).toBe(0);
      expect(
        (
          await f.db.root.query("SELECT id FROM sites WHERE workspace_id=$1", [
            f.target.workspaceId,
          ])
        ).rowCount,
      ).toBe(0);
      expect(
        (
          await f.db.root.query(
            "SELECT id FROM memberships WHERE id=$1 AND state='active'",
            [f.target.membershipId],
          )
        ).rowCount,
      ).toBe(1);
    } finally {
      await service.stop();
      await upload.stop();
      await privacy.stop();
    }
  });
}, 120000);

test.each(["settled", "unknown", "unverified"])(
  "expired upload physical cleanup preserves %s writer boundary",
  async (state) => {
    await withEnrolledTransfer(async (f) => {
      const { originId, journal } = await targetJournal(f);
      const privacy = new PrivacyService(f.db.pool, f.storage, journal, {
        hashingKey: f.db.config.hashingKey,
      });
      const { upload, uploaded } = await uploadArchive(f, originId);
      const storage =
        state === "unverified"
          ? new Proxy(f.storage, {
              get(target, key) {
                if (key === "open")
                  return async () => {
                    throw new Error("SPOOL_IO_FAILED");
                  };
                const v = Reflect.get(target, key);
                return typeof v === "function" ? v.bind(target) : v;
              },
            })
          : f.storage;
      const service = portability(
        { ...f, storage },
        originId,
        journal,
        privacy,
        f.service,
      );
      try {
        const obj = (
          await f.db.root.query(
            "SELECT job_id,object_key FROM portability_objects WHERE object_id=$1",
            [uploaded.id],
          )
        ).rows[0];
        if (state === "unknown")
          await f.db.root.query(
            "UPDATE portability_writers SET state='unknown' WHERE job_id=$1",
            [obj.job_id],
          );
        await f.db.root.query(
          "UPDATE portability_jobs SET expires_at=now()-interval '1 second' WHERE id=$1",
          [obj.job_id],
        );
        if (state === "unverified")
          await expect(service.tick()).rejects.toMatchObject({
            code: "PORTABILITY_UNAVAILABLE",
          });
        else await service.tick();
        const held = await f.db.root.query(
          "SELECT temporary_byte_cap FROM portability_jobs WHERE id=$1",
          [obj.job_id],
        );
        if (state !== "settled") {
          expect(held.rowCount).toBe(1);
          expect(BigInt(held.rows[0].temporary_byte_cap)).toBeGreaterThan(0n);
          if (state === "unknown") {
            const stream = await f.storage.open(obj.object_key);
            await stream.cancel();
          } else
            expect(
              (
                await f.db.root.query(
                  "SELECT state FROM portability_objects WHERE job_id=$1",
                  [obj.job_id],
                )
              ).rows[0].state,
            ).toBe("deleting");
        } else {
          expect(held.rowCount).toBe(0);
          await expect(f.storage.open(obj.object_key)).rejects.toBeDefined();
        }
      } finally {
        await service.stop();
        await upload.stop();
        await privacy.stop();
      }
    });
  },
  120000,
);

test("sealed but unactivated import remains cancellable and cleans real staged blobs", async () => {
  await withEnrolledTransfer(async (f) => {
    await f.service.enroll(f.targetOwner, {
      workspaceId: f.target.workspaceId,
      sourceUrl: f.tls.origin,
      credential: f.issued.credential,
    });
    const { originId, journal } = await targetJournal(f);
    const privacy = new PrivacyService(f.db.pool, f.storage, journal, {
      hashingKey: f.db.config.hashingKey,
    });
    const { upload, uploaded } = await uploadArchive(f, originId);
    let intercepted = false;
    const pool = new Proxy(f.db.pool, {
      get(target, key) {
        if (key === "connect")
          return async () => {
            const client = await target.connect();
            return new Proxy(client, {
              get(c, k) {
                if (k === "query")
                  return (...args: any[]) => {
                    const q =
                      typeof args[0] === "string" ? args[0] : args[0]?.text;
                    if (
                      q?.includes("SELECT public.portability_import_activate(")
                    ) {
                      intercepted = true;
                      throw new Error("CONTROLLED_PRE_ACTIVATION_FAILURE");
                    }
                    return c.query(...args);
                  };
                const v = Reflect.get(c, k);
                return typeof v === "function" ? v.bind(c) : v;
              },
            });
          };
        const v = Reflect.get(target, key);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const service = portability(
      { ...f, db: { ...f.db, pool } },
      originId,
      journal,
      privacy,
      f.service,
    );
    try {
      const validation = await validateArchive(service, f, uploaded.id);
      const imported = await service.requestImport(
        f.target,
        { validationId: validation.id },
        randomUUID(),
      );
      await expect(service.tick()).rejects.toBeDefined();
      expect(intercepted).toBe(true);
      const sealed = (
        await f.db.root.query(
          "SELECT import_activation_receipt,state FROM portability_jobs WHERE id=$1",
          [imported.id],
        )
      ).rows[0];
      expect(sealed.import_activation_receipt).not.toBeNull();
      expect(sealed.state).not.toBe("completed");
      const objects = (
        await f.db.root.query(
          "SELECT object_key FROM portability_objects WHERE job_id=$1 AND kind='attachment'",
          [imported.id],
        )
      ).rows;
      expect(objects.length).toBeGreaterThan(0);
      for (const o of objects) {
        const stream = await f.storage.open(o.object_key);
        await stream.cancel();
      }
      expect(
        (
          await f.db.root.query("SELECT id FROM sites WHERE workspace_id=$1", [
            f.target.workspaceId,
          ])
        ).rowCount,
      ).toBe(0);
      await service.cancel(f.target, imported.id);
      await service.tick();
      expect(
        (
          await f.db.root.query(
            "SELECT lifecycle FROM workspaces WHERE id=$1",
            [f.target.workspaceId],
          )
        ).rows[0].lifecycle,
      ).toBe("active");
      expect(
        (
          await f.db.root.query("SELECT id FROM portability_jobs WHERE id=$1", [
            imported.id,
          ])
        ).rowCount,
      ).toBe(0);
      for (const o of objects)
        await expect(f.storage.open(o.object_key)).rejects.toBeDefined();
    } finally {
      await service.stop();
      await upload.stop();
      await privacy.stop();
    }
  });
}, 120000);
