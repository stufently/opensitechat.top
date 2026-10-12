import type { Pool } from "pg";
type DeliveryService = {
  tick(
    jobs: Pick<Pool, "query">,
    blocked?: () => Promise<boolean>,
  ): Promise<void>;
  stop(): Promise<void>;
};
export function startWebhookWorker(
  jobs: Pick<Pool, "query">,
  service: DeliveryService,
  blocked: () => Promise<boolean>,
  interval = 1000,
) {
  let stopping = false,
    pending: Promise<void> | undefined;
  const timer = setInterval(() => {
    if (stopping || pending) return;
    pending = service
      .tick(jobs, async () => stopping || (await blocked()))
      .catch(() => {
        console.error("Webhook scheduling failed");
      })
      .finally(() => {
        pending = undefined;
      });
  }, interval);
  return {
    async stop() {
      stopping = true;
      clearInterval(timer);
      await service.stop();
      await pending;
    },
  };
}
