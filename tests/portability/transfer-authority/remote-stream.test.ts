import { randomUUID, createHash } from "node:crypto";
import { expect, test } from "vitest";
import { withTransferTls } from "../helpers/transfer-tls.js";
import { SafeTransferHttps } from "../../../packages/adapters/src/portability/transfer/safe-https.js";
import { RemoteProjectMigrationAuthority } from "../../../packages/adapters/src/portability/transfer/remote-authority.js";
import type { MigrationSourceProof } from "../../../packages/domain/src/ports/migration-authority.js";
const credential = `${randomUUID()}.${"a".repeat(43)}`;
function data() {
  const gate = randomUUID();
  const proof: MigrationSourceProof = {
    retirementId: gate,
    sourceGateId: gate,
    sourceArtifactId: randomUUID(),
    archiveObjectId: randomUUID(),
    archiveHash: "a".repeat(64),
    targetWorkspaceId: randomUUID(),
    sourceWorkspaceId: randomUUID(),
    sourceOriginId: randomUUID(),
    sourceLedgerId: randomUUID(),
    requiredFrom: "2020-01-01T00:00:00.000Z",
    snapshotAt: "2026-01-01T00:00:00.000Z",
    snapshotHead: { cursor: "0", digest: "0".repeat(64) },
    through: { cursor: "1", digest: "1".repeat(64) },
  };
  const record = {
    intent: {
      version: 1,
      id: randomUUID(),
      origin_id: proof.sourceOriginId,
      workspace_id: proof.sourceWorkspaceId,
      requested_at: "2026-01-02T00:00:00.000Z",
      subject: { kind: "visitor", visitor_id: randomUUID() },
      command_key_id: randomUUID(),
      deleted_command_hashes: [],
    },
    receipt: {
      ledger_id: proof.sourceLedgerId,
      cursor: "1",
      digest: "1".repeat(64),
    },
  };
  return {
    proof,
    record,
    request: {
      targetWorkspaceId: proof.targetWorkspaceId,
      archiveObjectId: proof.archiveObjectId,
      archiveHash: proof.archiveHash,
    },
  };
}
test.each(["truncated", "wrong-digest", "foreign-W", "bad-utf8"])(
  "TLS record decoder rejects %s without a terminal verified stream",
  async (mode) => {
    await withTransferTls(async (f) => {
      const { proof, record, request } = data();
      if (mode === "foreign-W") record.intent.workspace_id = randomUUID();
      const line = `${JSON.stringify({ kind: "record", record })}\n`;
      const prefix = `${JSON.stringify({ kind: "proof", proof })}\n`;
      const end = `${JSON.stringify({
        kind: "end",
        count: 1,
        sha256:
          mode === "wrong-digest"
            ? "0".repeat(64)
            : createHash("sha256").update(line).digest("hex"),
      })}\n`;
      f.app.get("/api/v1/transfer-authority/proof", async () => proof);
      f.app.post("/api/v1/transfer-authority/current", async (_req, reply) =>
        reply.code(204).send(),
      );
      f.app.post("/api/v1/transfer-authority/records", async (_req, reply) =>
        reply
          .type("application/x-ndjson")
          .send(
            mode === "bad-utf8"
              ? Buffer.concat([Buffer.from(prefix), Buffer.from([0xff, 10])])
              : prefix + line + (mode === "truncated" ? "" : end),
          ),
      );
      await f.app.listen({ host: "127.0.0.1", port: 0 });
      const http = new SafeTransferHttps({
        resolve: async () => [{ address: "8.8.8.8", family: 4 }],
        request: f.request,
      });
      const authority = new RemoteProjectMigrationAuthority(http, {
        sourceUrl: f.origin,
        credential,
        proof,
      });
      const binding = await authority.acquire(request);
      try {
        await expect(
          (async () => {
            for await (const _row of binding.records()) {
              /* consume until verified terminal */
            }
          })(),
        ).rejects.toThrow();
      } finally {
        await binding.close();
      }
    });
  },
  30000,
);
test("closing a remote binding drains a held current request and is idempotent", async () => {
  await withTransferTls(async (f) => {
    const { proof, request } = data();
    let calls = 0,
      entered!: () => void;
    const held = new Promise<void>((resolve) => (entered = resolve));
    let socketClosed!: () => void;
    const closed = new Promise<void>((resolve) => (socketClosed = resolve));
    f.app.get("/api/v1/transfer-authority/proof", async () => proof);
    f.app.post("/api/v1/transfer-authority/current", async (_req, reply) => {
      if (++calls === 1) return reply.code(204).send();
      reply.hijack();
      reply.raw.on("close", socketClosed);
      entered();
    });
    await f.app.listen({ host: "127.0.0.1", port: 0 });
    const http = new SafeTransferHttps({
      resolve: async () => [{ address: "8.8.8.8", family: 4 }],
      request: f.request,
      metadataTimeoutMs: 2000,
    });
    const binding = await new RemoteProjectMigrationAuthority(http, {
      sourceUrl: f.origin,
      credential,
      proof,
    }).acquire(request);
    const pending = binding.assertCurrent();
    const rejected = pending.catch(() => undefined);
    await held;
    try {
      await expect(binding.close()).resolves.toBeUndefined();
      await closed;
      await rejected;
      await expect(binding.close()).resolves.toBeUndefined();
      await expect(binding.assertCurrent()).rejects.toThrow();
    } finally {
      await binding.close().catch(() => undefined);
      await rejected;
    }
  });
}, 30000);
