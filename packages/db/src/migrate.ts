import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Pool, escapeLiteral } from "pg";
const directory = resolve("packages/db/migrations");
export async function migrationFiles() {
  return (await readdir(directory))
    .filter((x) => /^\d+.*\.sql$/.test(x))
    .sort();
}
export async function migrate(url: string, runtimeUrls: string[] = []) {
  const pool = new Pool({ connectionString: url, max: 1 });
  const client = await pool.connect();
  try {
    await client.query("SELECT pg_advisory_lock(71892012)");
    await client.query(
      "CREATE TABLE IF NOT EXISTS schema_migrations(version text PRIMARY KEY, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())",
    );
    for (const filename of await migrationFiles()) {
      const sql = await readFile(resolve(directory, filename), "utf8");
      const hash = createHash("sha256").update(sql).digest("hex");
      const prior = await client.query(
        "SELECT checksum FROM schema_migrations WHERE version=$1",
        [filename],
      );
      if (prior.rows.length) {
        if (prior.rows[0].checksum !== hash)
          throw new Error(`Migration checksum mismatch: ${filename}`);
        continue;
      }
      await client.query("BEGIN");
      try {
        await client.query(sql);
        await client.query(
          "INSERT INTO schema_migrations(version,checksum) VALUES ($1,$2)",
          [filename, hash],
        );
        await client.query("COMMIT");
      } catch (e) {
        await client.query("ROLLBACK");
        throw e;
      }
    }
    for (const connection of runtimeUrls) {
      const u = new URL(connection);
      const role = decodeURIComponent(u.username);
      if (!["osc_tenant", "osc_auth", "osc_job", "osc_realtime"].includes(role))
        throw new Error("Unexpected database runtime role");
      await client.query(
        `ALTER ROLE ${role} LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION PASSWORD ${escapeLiteral(decodeURIComponent(u.password))}`,
      );
    }
  } finally {
    await client.query("SELECT pg_advisory_unlock(71892012)").catch(() => {});
    client.release();
    await pool.end();
  }
}
export async function schemaReady(pool: Pick<Pool, "query">): Promise<boolean> {
  try {
    const files = await migrationFiles();
    const applied = (
      await pool.query("SELECT version, checksum FROM schema_migrations")
    ).rows;
    const checksums = new Map(
      applied.map((row) => [row.version, row.checksum]),
    );
    if (applied.length !== files.length) return false;
    for (let i = 0; i < files.length; i++) {
      const file = files[i]!;
      const hash = createHash("sha256")
        .update(await readFile(resolve(directory, file), "utf8"))
        .digest("hex");
      if (checksums.get(file) !== hash) return false;
    }
    return true;
  } catch {
    return false;
  }
}
if (
  process.argv[1] &&
  /(?:^|\/)(?:migrate\.ts|migrate\.mjs)$/.test(process.argv[1]) &&
  resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const { loadConfig } = await import("../../contracts/src/config.js");
  const c = loadConfig();
  if (!c.migrationUrl)
    throw new Error("Migration database URL is required for migrate command");
  await migrate(c.migrationUrl, [
    c.tenantUrl,
    c.authUrl,
    c.jobUrl,
    c.realtimeUrl,
  ]);
  console.log("Database migrations applied");
}
