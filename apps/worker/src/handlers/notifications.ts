import type { Pool } from "pg";
import type { NotificationPort } from "../../../../packages/domain/src/ports/notifications.js";
import { NotificationService } from "../../../../packages/domain/src/notifications/service.js";
export function startNotificationWorker(
  tenant: Pool,
  jobs: Pool,
  port: NotificationPort,
  config: { masterKey: string; publicUrl: string },
) {
  const service = new NotificationService(tenant, port, config);
  const pending = new Set<Promise<void>>();
  let ticking = false;
  const timer = setInterval(() => {
    if (ticking) return;
    ticking = true;
    const task = service
      .tick(jobs)
      .catch(() => {
        console.error("Notification processing failed");
      })
      .finally(() => {
        ticking = false;
        pending.delete(task);
      });
    pending.add(task);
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
