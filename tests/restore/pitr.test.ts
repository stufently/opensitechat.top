import { test, expect } from "vitest";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { Pool } from "pg";
import { migrate } from "../../packages/db/src/migrate.js";
import { withTenant } from "../../packages/db/src/tenant-transaction.js";
import { testConfig } from "../../packages/test-support/src/config.js";
import { memberFixture } from "../../packages/test-support/src/fixtures.js";
import { PrivacyService } from "../../packages/domain/src/privacy/deletion.js";
import { LocalStorage } from "../../packages/adapters/src/storage/local.js";
import {
  enrollLocalTombstoneStore,
  LocalTombstoneStore,
} from "../../packages/adapters/src/privacy/tombstones.js";
import {
  enrollLocalTransferGateLedger,
  LocalTransferGateLedger,
} from "../../packages/adapters/src/portability/transfer/gate-ledger.js";
import { ProjectTransferGateService } from "../../packages/adapters/src/portability/transfer/gate-service.js";

const image =
  "pgvector/pgvector:pg17@sha256:ac08538c6f8b9904c33c8224c5e5706dbe760aca29db1d096972b4052c22a75d";
const exec = promisify(execFile);
const docker = (...args: string[]) =>
  exec("docker", args, { timeout: 30000, maxBuffer: 1024 * 1024 });
async function until(check: () => Promise<boolean>, timeout = 30000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("PITR_DRILL_DEADLINE");
}

test("physical WAL recovery replays current deletion and transfer journals before traffic", async () => {
  process.env.TMPDIR = "/var/tmp";
  process.umask(0o077);
  const root = await mkdtemp("/var/tmp/osc-pitr-");
  const sourceName = `osc-pitr-source-${randomUUID()}`;
  const targetName = `osc-pitr-target-${randomUUID()}`;
  const password = randomUUID().replaceAll("-", "");
  const owned: string[] = [],
    pools: Pool[] = [],
    services: PrivacyService[] = [];
  const timings: Record<string, number> = {};
  let failure: unknown;
  const cleanupFailures: unknown[] = [];
  const start = Date.now();
  const originId = randomUUID(),
    requiredFrom = "2020-01-01T00:00:00.000Z";
  try {
    for (const directory of [
      "source",
      "target",
      "archive",
      "base",
      "files",
      "privacy",
      "privacy-mirror",
      "gates",
      "gates-mirror",
    ])
      await mkdir(join(root, directory), { mode: 0o700 });
    await writeFile(
      join(root, "postgres.env"),
      `POSTGRES_PASSWORD=${password}\nTMPDIR=/var/tmp\nPGDATA=/data/pg\n`,
      { mode: 0o600 },
    );
    const run = async (name: string, directory: string, command: string) => {
      // Record the generated owned name before Docker can create a resource.
      owned.push(name);
      await docker(
        "run",
        "--detach",
        "--name",
        name,
        "--label",
        `io.opensitechat.test=${name}`,
        "--publish",
        "127.0.0.1::5432",
        "--env-file",
        join(root, "postgres.env"),
        "--mount",
        `type=bind,src=${join(root, directory)},dst=/data`,
        "--mount",
        `type=bind,src=${join(root, "archive")},dst=/archive${directory === "target" ? ",readonly" : ""}`,
        "--mount",
        `type=bind,src=${join(root, "base")},dst=/base${directory === "target" ? ",readonly" : ""}`,
        image,
        "bash",
        "-ceu",
        `chown postgres:postgres /data; ${command}`,
      );
      const port = (await docker("port", name, "5432/tcp")).stdout
        .trim()
        .split(":")
        .at(-1)!;
      const config = testConfig();
      const dsn = (role: string) =>
        `postgresql://${role}:${password}@127.0.0.1:${port}/postgres`;
      Object.assign(config, {
        migrationUrl: dsn("postgres"),
        tenantUrl: dsn("osc_tenant"),
        authUrl: dsn("osc_auth"),
        jobUrl: dsn("osc_job"),
        realtimeUrl: dsn("osc_realtime"),
        storagePath: join(root, "files"),
      });
      const pool = new Pool({ connectionString: config.migrationUrl });
      pools.push(pool);
      await until(async () => {
        try {
          return (await pool.query("SELECT NOT pg_is_in_recovery() AS ready"))
            .rows[0].ready;
        } catch {
          return false;
        }
      }).catch(async (error) => {
        if (process.env.OSC_PITR_DEBUG) {
          const logs = await docker("logs", name);
          await writeFile(
            join(process.env.OSC_PITR_DEBUG, `${directory}-postgres.log`),
            logs.stdout + logs.stderr,
            { mode: 0o600 },
          );
        }
        throw error;
      });
      return { config, root: pool };
    };
    const source = await run(
      sourceName,
      "source",
      `mkdir -p /archive /base; chown postgres:postgres /archive /base; exec docker-entrypoint.sh postgres -c archive_mode=on -c archive_timeout=60 -c wal_level=replica -c "archive_command=test -f /archive/%f || (cp %p /archive/%f.partial && sync -f /archive/%f.partial && mv /archive/%f.partial /archive/%f && sync -f /archive)"`,
    );
    await migrate(source.config.migrationUrl, [
      source.config.tenantUrl,
      source.config.authUrl,
      source.config.jobUrl,
      source.config.realtimeUrl,
    ]);
    const open = (url: string) => {
      const pool = new Pool({ connectionString: url });
      pools.push(pool);
      return pool;
    };
    const sourceTenant = open(source.config.tenantUrl),
      sourceJobs = open(source.config.jobUrl);
    const owner = await memberFixture("owner", undefined, source.config);
    const workspaceId = owner.actor.workspaceId;
    const siteId = (
      await source.root.query(
        "INSERT INTO sites(workspace_id,name) VALUES($1,'PITR') RETURNING id",
        [workspaceId],
      )
    ).rows[0].id;
    const visitorId = (
      await source.root.query(
        "INSERT INTO visitors(workspace_id,site_id) VALUES($1,$2) RETURNING id",
        [workspaceId, siteId],
      )
    ).rows[0].id;
    const conversationId = randomUUID();
    await withTenant(source.root, workspaceId, async (tx) => {
      await tx.query(
        "INSERT INTO conversations(id,workspace_id,site_id,visitor_id) VALUES($1,$2,$3,$4)",
        [conversationId, workspaceId, siteId, visitorId],
      );
      await tx.query(
        "INSERT INTO messages(workspace_id,site_id,conversation_id,seq,public_seq,sender_kind,body,client_message_id) VALUES($1,$2,$3,1,1,'visitor','Synthetic PITR deletion fixture',$4)",
        [workspaceId, siteId, conversationId, randomUUID()],
      );
    });
    await source.root.query(
      "CREATE TABLE pitr_drill_markers(id integer PRIMARY KEY)",
    );
    const privacyOptions = {
      directory: join(root, "privacy"),
      backupDirectory: join(root, "privacy-mirror"),
      originId,
    };
    const privacyPins = await enrollLocalTombstoneStore({
      ...privacyOptions,
      retainedFrom: requiredFrom,
    });
    const journal = new LocalTombstoneStore(privacyOptions);
    const gateOptions = {
      directory: join(root, "gates"),
      backupDirectory: join(root, "gates-mirror"),
      originId,
    };
    const gatePins = await enrollLocalTransferGateLedger({
      ...gateOptions,
      retainedFrom: requiredFrom,
    });
    const gates = new LocalTransferGateLedger(gateOptions);
    const gateConfig = { originId, ledgerId: gatePins.ledger_id, requiredFrom };
    const storage = new LocalStorage(join(root, "files"));
    const privacy = new PrivacyService(sourceTenant, storage, journal, {
      queue: { async deleteEvent() {} },
      hashingKey: source.config.hashingKey,
    });
    services.push(privacy);
    const baseStarted = Date.now();
    await docker(
      "exec",
      "--user",
      "postgres",
      sourceName,
      "pg_basebackup",
      "-U",
      "postgres",
      "-D",
      "/base",
      "-Fp",
      "-X",
      "stream",
      "--checkpoint=fast",
    );
    timings.basebackup_seconds = (Date.now() - baseStarted) / 1000;
    await source.root.query("INSERT INTO pitr_drill_markers VALUES(1)");
    const targetTime = (
      await source.root.query(
        `SELECT to_char(clock_timestamp() AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS t`,
      )
    ).rows[0].t as string;
    expect(targetTime).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/);
    await source.root.query("INSERT INTO pitr_drill_markers VALUES(2)");
    await privacy.requestDeletion(owner.actor, {
      kind: "visitor",
      id: visitorId,
    });
    const gateId = randomUUID();
    await new ProjectTransferGateService(
      sourceTenant,
      sourceJobs,
      gates,
      gateConfig,
    ).prepare(owner.actor, { gateId, targetWorkspaceId: randomUUID() });
    const segment = (
      await source.root.query(
        "SELECT pg_walfile_name(pg_current_wal_lsn()) AS segment",
      )
    ).rows[0].segment as string;
    expect(segment).toMatch(/^[A-F0-9]{24}$/);
    const archiveStarted = Date.now();
    await source.root.query("SELECT pg_switch_wal()");
    await until(async () => {
      try {
        await docker(
          "exec",
          "--user",
          "postgres",
          sourceName,
          "test",
          "-f",
          `/archive/${segment}`,
        );
        return true;
      } catch {
        return false;
      }
    });
    timings.forced_archive_seconds = (Date.now() - archiveStarted) / 1000;
    await privacy.stop();
    for (const pool of pools.splice(0)) await pool.end();
    await docker("stop", "--time", "15", sourceName);
    const recoveryStarted = Date.now();
    const target = await run(
      targetName,
      "target",
      `mkdir -p /data/pg; cp -a /base/. /data/pg/; printf '%s\\n' "restore_command = 'cp /archive/%f %p'" "recovery_target_time = '${targetTime.replace("T", " ").replace("Z", "+00:00")}'" "recovery_target_action = 'promote'" >> /data/pg/postgresql.auto.conf; touch /data/pg/recovery.signal; chown -R postgres:postgres /data/pg; exec docker-entrypoint.sh postgres`,
    );
    timings.physical_recovery_seconds = (Date.now() - recoveryStarted) / 1000;
    expect(
      (await target.root.query("SELECT id FROM pitr_drill_markers ORDER BY id"))
        .rows,
    ).toEqual([{ id: 1 }]);
    expect(
      (
        await target.root.query(
          "SELECT count(*)::int AS n FROM schema_migrations",
        )
      ).rows[0].n,
    ).toBeGreaterThanOrEqual(50);
    expect(
      (
        await target.root.query(
          "SELECT count(*)::int AS n FROM memberships WHERE id=$1 AND role='owner'",
          [owner.actor.membershipId],
        )
      ).rows[0].n,
    ).toBe(1);
    expect(
      (
        await target.root.query(
          "SELECT count(*)::int AS n FROM visitors WHERE id=$1",
          [visitorId],
        )
      ).rows[0].n,
    ).toBe(1);
    expect(
      (
        await target.root.query(
          "SELECT count(*)::int AS n FROM portability_transfer_gates WHERE id=$1",
          [gateId],
        )
      ).rows[0].n,
    ).toBe(0);
    const targetTenant = open(target.config.tenantUrl),
      targetJobs = open(target.config.jobUrl);
    const recoveredPrivacy = new PrivacyService(
      targetTenant,
      storage,
      journal,
      {
        queue: { async deleteEvent() {} },
        hashingKey: target.config.hashingKey,
      },
    );
    services.push(recoveredPrivacy);
    const coverage = await journal.coverage();
    const receipt = await recoveredPrivacy.replay(targetJobs, {
      expectedOriginId: originId,
      expectedLedgerId: privacyPins.ledger_id,
      requiredFrom,
      through: coverage.head,
    });
    expect(receipt.pending_jobs).toBe(0);
    expect(
      (
        await target.root.query(
          "SELECT count(*)::int AS n FROM visitors WHERE id=$1",
          [visitorId],
        )
      ).rows[0].n,
    ).toBe(0);
    expect(
      (
        await target.root.query(
          "SELECT count(*)::int AS n FROM messages WHERE conversation_id=$1",
          [conversationId],
        )
      ).rows[0].n,
    ).toBe(0);
    expect(
      await new ProjectTransferGateService(
        targetTenant,
        targetJobs,
        gates,
        gateConfig,
      ).replay(),
    ).toMatchObject({ records: 1 });
    await expect(
      withTenant(targetTenant, workspaceId, (tx) =>
        tx.query("UPDATE sites SET name='must refuse' WHERE id=$1", [siteId]),
      ),
    ).rejects.toMatchObject({ code: "55000" });
    timings.recovery_and_current_journal_replay_seconds =
      (Date.now() - recoveryStarted) / 1000;
    timings.complete_drill_seconds = (Date.now() - start) / 1000;
    if (process.env.OSC_PITR_EVIDENCE)
      await writeFile(
        process.env.OSC_PITR_EVIDENCE,
        JSON.stringify(
          {
            schema: 1,
            pass: true,
            measured_local_only: true,
            target_marker_included: true,
            later_marker_excluded: true,
            deletion_replayed: true,
            transfer_fence_replayed: true,
            pending_privacy_jobs: 0,
            timings,
          },
          null,
          2,
        ),
        { mode: 0o600 },
      );
  } catch (error) {
    failure = error;
  } finally {
    const failures = cleanupFailures;
    for (const close of [
      ...services.map((service) => () => service.stop()),
      ...pools.map((pool) => () => pool.end()),
    ]) {
      try {
        await close();
      } catch (error) {
        failures.push(error);
      }
    }
    let containersRemoved = true;
    for (const name of owned) {
      try {
        const inspection = await docker(
          "inspect",
          "--format",
          '{{index .Config.Labels "io.opensitechat.test"}}',
          name,
        ).catch(() => undefined);
        if (inspection?.stdout.trim() === name)
          await docker("rm", "--force", name);
        else if (inspection) {
          containersRemoved = false;
          failures.push(new Error("PITR_CONTAINER_OWNERSHIP_MISMATCH"));
        }
      } catch (error) {
        containersRemoved = false;
        failures.push(error);
      }
    }
    // Retain files if an owned container could still be using them.
    if (containersRemoved) {
      try {
        await docker(
          "run",
          "--rm",
          "--network",
          "none",
          "--user",
          "0",
          "--env",
          "TMPDIR=/var/tmp",
          "--mount",
          `type=bind,src=${root},dst=/owned`,
          image,
          "bash",
          "-ceu",
          "find /owned -mindepth 1 -maxdepth 1 -exec rm -rf -- {} +",
        );
        await rm(root, { recursive: true, force: true });
      } catch (error) {
        failures.push(error);
      }
    }
  }
  if (failure) throw failure;
  expect(cleanupFailures.length, "PITR_DRILL_CLEANUP_FAILED").toBe(0);
}, 180000);
