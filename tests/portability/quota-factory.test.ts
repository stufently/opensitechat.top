import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import type { TenantTx } from "../../packages/db/src/tenant-transaction.js";
import { createPortabilityQuota } from "../../packages/adapters/src/portability/workspace-quota.js";

const dimensions = {
  kind: "import" as const,
  sites: 1,
  invitations: 1,
  temporaryBytes: "0",
  materializedBytes: "0",
  knowledgeSources: 0,
  knowledgeChunks: 0,
  dialogsByUtcMonth: [],
};

test.each([
  "sites",
  "staff",
  "storageBytes",
  "knowledgeSources",
  "knowledgeChunks",
  "monthlyDialogs",
])(
  "the trusted adapter preserves typed admission errors for %s",
  async (resource) => {
    const tx = {
      query: async () => {
        throw { code: "P0001", message: `quota_exceeded:${resource}` };
      },
    } as unknown as TenantTx;
    await expect(
      createPortabilityQuota().reserve(tx, {
        ...dimensions,
        jobId: randomUUID(),
        archiveHash: null,
      }),
    ).rejects.toMatchObject({
      status: 429,
      code: "QUOTA_EXCEEDED",
      details: { resource },
    });
  },
);

test.each([
  { code: "P0001", message: "quota_exceeded:arbitrary" },
  { code: "42501", message: "quota_exceeded:sites" },
  { code: "P0001", message: "prefix quota_exceeded:sites" },
])("unrecognized SQL failures stay closed", async (error) => {
  const tx = {
    query: async () => {
      throw error;
    },
  } as unknown as TenantTx;
  await expect(
    createPortabilityQuota().reserve(tx, {
      ...dimensions,
      jobId: randomUUID(),
      archiveHash: null,
    }),
  ).rejects.toMatchObject({
    status: error.code === "42501" ? 403 : 503,
  });
});
