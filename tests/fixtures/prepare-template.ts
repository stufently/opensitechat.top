// Only for the disposable CI cluster. It is removed with the cluster even on failure.
import { Pool } from "pg";
import { migrate } from "../../packages/db/src/migrate.js";
import { testConfig } from "../../packages/test-support/src/config.js";

const config = testConfig();
const admin = new Pool({ connectionString: config.migrationUrl });
try {
  // Refuse to reuse a database from another run.
  await admin.query("CREATE DATABASE osc_test_template");
  const target = new URL(config.migrationUrl);
  target.pathname = "/osc_test_template";
  await migrate(target.href, [
    config.tenantUrl,
    config.authUrl,
    config.jobUrl,
    config.realtimeUrl,
  ]);
  await admin.query("ALTER DATABASE osc_test_template ALLOW_CONNECTIONS false");
} finally {
  await admin.end();
}
