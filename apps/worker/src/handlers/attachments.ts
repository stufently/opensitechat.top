import type { Pool } from "pg";
import type { StoragePort } from "../../../../packages/domain/src/ports/storage.js";
import { AttachmentService } from "../../../../packages/domain/src/conversations/attachments.js";
export function startAttachmentWorker(
  tenant: Pool,
  jobs: Pool,
  storage: StoragePort,
  writerOptions?: { writerOriginId: string; storageKind: "local" | "remote" },
) {
  const service = writerOptions
    ? new AttachmentService(tenant, storage, writerOptions)
    : new AttachmentService(tenant, storage);
  let processing = false,
    collecting = false;
  const pending = new Set<Promise<void>>();
  const timer = setInterval(() => {
    if (!processing) {
      processing = true;
      const task = service
        .tick(jobs)
        .catch(() => {
          console.error("Attachment processing failed");
        })
        .finally(() => {
          processing = false;
          pending.delete(task);
        });
      pending.add(task);
    }
    if (!collecting) {
      collecting = true;
      const task = service
        .gc(jobs)
        .catch(() => {
          console.error("Attachment cleanup failed");
        })
        .finally(() => {
          collecting = false;
          pending.delete(task);
        });
      pending.add(task);
    }
  }, 500);
  return {
    service,
    async stop() {
      clearInterval(timer);
      await service.stop();
      await Promise.allSettled([...pending]);
    },
  };
}
