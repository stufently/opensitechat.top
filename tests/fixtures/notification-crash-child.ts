import { Pool } from "pg";
import {
  NotificationService,
  type NotificationClaim,
} from "../../packages/domain/src/notifications/service.js";
process.once(
  "message",
  async (message: {
    tenantUrl: string;
    migrationUrl: string;
    masterKey: string;
    claim: NotificationClaim;
  }) => {
    const pool = new Pool({ connectionString: message.tenantUrl }),
      root = new Pool({ connectionString: message.migrationUrl });
    const service = new NotificationService(
      pool,
      {
        capabilities: { email: true, push: false },
        allowsPushEndpoint: () => false,
        email: async (input) => {
          await root.query(
            "INSERT INTO test_notification_effects(event_id)VALUES($1)",
            [input.event_id],
          );
          process.send?.({ sent: true, event_id: input.event_id });
          return new Promise(() => {});
        },
        push: async () => ({ status: "permanent", code: "UNAVAILABLE" }),
      },
      { masterKey: message.masterKey, publicUrl: "http://localhost:4000" },
    );
    try {
      await service.process(message.claim);
    } catch {
      process.send?.({ failed: true });
      process.exitCode = 1;
    } finally {
      await service.stop();
      await Promise.all([pool.end(), root.end()]);
    }
  },
);
