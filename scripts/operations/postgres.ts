import { Pool } from "pg";
import { spawn } from "node:child_process";
import { createWriteStream, constants } from "node:fs";
import { pipeline } from "node:stream/promises";
import { mkdtemp, writeFile, rm, lstat, readdir, open } from "node:fs/promises";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { validateStorageKey } from "../../packages/domain/src/ports/storage.js";
import {
  OperationError,
  type BackupManifest,
  type ArchiveEntry,
} from "./archive.js";
import {
  ensurePrivacyRestoreRole,
  restorePrivacyFunctionOwners,
  restoreQueueSchemaOwner,
  verifyPrivacyFunctionOwners,
} from "./privacy-ownership.js";

export type JournalRecord = {
  intent: unknown;
  receipt: { ledger_id: string; cursor: string; digest: string };
};
export type AuthoritativeJournal = {
  pending_jobs: 0;
  cursor: string;
  digest: string;
  required_from: string;
  read: () => Promise<{
    ledger_id: string;
    origin_id: string;
    retained_from: string;
    head: { cursor: string; digest: string };
    records: JournalRecord[];
  }>;
};

function stable(value: unknown): string {
  if (Array.isArray(value))
    return `[${value.map((item) => stable(item)).join(",")}]`;
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stable(record[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}
export type CommandOptions = {
  output?: string;
  input?: string;
  signal?: AbortSignal;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  maxOutputBytes?: number;
};
export type ToolRunner = (
  tool: string,
  args: string[],
  options: CommandOptions,
) => Promise<string>;
export async function runPrivateCommand(
  executable: string,
  args: string[],
  options: CommandOptions = {},
): Promise<string> {
  options.signal?.throwIfAborted();
  const temporary = await mkdtemp("/var/tmp/osc-command-");
  let output: ReturnType<typeof createWriteStream> | undefined;
  const diagnostic = await open(join(temporary, "stderr"), "wx", 0o600);
  const child = spawn(executable, args, {
    env: { ...process.env, ...options.env, TMPDIR: "/var/tmp" },
    stdio: ["pipe", "pipe", diagnostic.fd],
    detached: true,
  });
  let failed = false,
    stdout = "",
    bytes = 0;
  let force: ReturnType<typeof setTimeout> | undefined;
  const terminate = () => {
    failed = true;
    if (child.pid) {
      try {
        process.kill(-child.pid, "SIGTERM");
      } catch {}
    }
    force ??= setTimeout(() => {
      if (child.pid)
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {}
    }, 1000);
  };
  const timeout = setTimeout(terminate, options.timeoutMs ?? 600000);
  options.signal?.addEventListener("abort", terminate, { once: true });
  const tasks: Promise<unknown>[] = [];
  let sourceFile: Awaited<ReturnType<typeof open>> | undefined;
  const exited = new Promise<number | null>((resolve) => {
    child.once("error", () => {
      failed = true;
      resolve(null);
    });
    child.once("close", resolve);
  });
  try {
    if (options.output) {
      output = createWriteStream(options.output, { flags: "wx", mode: 0o600 });
      tasks.push(
        pipeline(child.stdout!, output).catch(() => {
          terminate();
        }),
      );
    } else {
      child.stdout!.on("data", (part: Buffer) => {
        bytes += part.length;
        if (bytes > (options.maxOutputBytes ?? 1024 * 1024)) terminate();
        else stdout += part.toString("utf8");
      });
    }
    if (options.input) {
      sourceFile = await open(
        options.input,
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      tasks.push(
        pipeline(
          sourceFile.createReadStream({ autoClose: false }),
          child.stdin!,
        ).catch(() => {
          terminate();
        }),
      );
    } else child.stdin!.end();
    const exit = await exited;
    await Promise.allSettled(tasks);
    if (failed || exit !== 0) throw new OperationError("COMMAND_FAILED");
    return stdout;
  } catch (error) {
    terminate();
    await exited;
    await Promise.allSettled(tasks);
    throw error instanceof OperationError
      ? error
      : new OperationError("COMMAND_FAILED");
  } finally {
    clearTimeout(timeout);
    if (force) clearTimeout(force);
    options.signal?.removeEventListener("abort", terminate);
    await sourceFile?.close();
    await diagnostic.close();
    await rm(temporary, { recursive: true, force: true });
  }
}
export async function fileEntry(
  root: string,
  path: string,
): Promise<ArchiveEntry> {
  validateStorageKey(path);
  let directory = root;
  for (const part of path.split("/").slice(0, -1)) {
    directory = join(directory, part);
    const info = await lstat(directory).catch(() => {
      throw new OperationError("FILE_MISSING");
    });
    if (info.isSymbolicLink() || !info.isDirectory())
      throw new OperationError("FILE_MISSING");
  }
  const f = await open(
    join(root, path),
    constants.O_RDONLY | constants.O_NOFOLLOW,
  ).catch(() => {
    throw new OperationError("FILE_MISSING");
  });
  try {
    const stat = await f.stat();
    if (!stat.isFile()) throw new OperationError("FILE_MISSING");
    const digest = createHash("sha256"),
      b = Buffer.alloc(65536);
    while (true) {
      const n = await f.read(b, 0, b.length);
      if (!n.bytesRead) break;
      digest.update(b.subarray(0, n.bytesRead));
    }
    return { path, byte_size: stat.size, sha256: digest.digest("hex") };
  } finally {
    await f.close();
  }
}
export class PostgresOperations {
  private pool: Pool;
  constructor(
    private url: string,
    private runner: ToolRunner = runPrivateCommandTool,
  ) {
    this.pool = new Pool({
      connectionString: url,
      max: 3,
      connectionTimeoutMillis: 5000,
      query_timeout: 10000,
    });
    this.pool.on("error", () => {});
  }
  async close() {
    await this.pool.end();
  }
  connect() {
    return this.pool.connect();
  }
  async lock() {
    const client = await this.pool.connect(),
      abort = new AbortController();
    let broken = false;
    const error = () => {
      broken = true;
      abort.abort();
    };
    client.on("error", error);
    try {
      const result = await client.query(
        "SELECT pg_try_advisory_lock(710090) AS locked",
      );
      if (!result.rows[0].locked) throw new OperationError("OPERATION_BUSY");
      return {
        signal: abort.signal,
        release: async () => {
          await client.query("SELECT pg_advisory_unlock(710090)").catch(() => {
            broken = true;
          });
          client.release(broken);
          client.removeListener("error", error);
        },
      };
    } catch (e) {
      client.release(broken);
      client.removeListener("error", error);
      throw e;
    }
  }
  private async tool(tool: string, args: string[], options: CommandOptions) {
    const privateRoot = await mkdtemp("/var/tmp/osc-pg-service-");
    try {
      const u = new URL(this.url),
        decode = decodeURIComponent;
      await writeFile(
        join(privateRoot, "service"),
        `[osc_operations]\nhost=${u.hostname}\nport=${u.port || 5432}\nuser=${decode(u.username)}\ndbname=${decode(u.pathname.slice(1))}\nconnect_timeout=5\n`,
        { mode: 0o600 },
      );
      const passEscape = (x: string) =>
        x.replaceAll("\\", "\\\\").replaceAll(":", "\\:");
      await writeFile(
        join(privateRoot, "pass"),
        `${[
          u.hostname,
          u.port || "5432",
          decode(u.pathname.slice(1)),
          decode(u.username),
          decode(u.password),
        ]
          .map(passEscape)
          .join(":")}\n`,
        { mode: 0o600 },
      );
      return await this.runner(tool, args, {
        ...options,
        env: {
          ...options.env,
          PGSERVICEFILE: join(privateRoot, "service"),
          PGPASSFILE: join(privateRoot, "pass"),
        },
      });
    } finally {
      await rm(privateRoot, { recursive: true, force: true });
    }
  }
  async dump(output: string, signal?: AbortSignal) {
    await this.tool(
      "pg_dump",
      ["--dbname", "service=osc_operations", "--format=custom", "--no-owner"],
      { output, signal },
    );
  }
  async restore(input: string, signal?: AbortSignal) {
    const existing = await this.pool.query(
      "SELECT count(*)::integer n FROM pg_tables WHERE schemaname NOT IN('pg_catalog','information_schema')",
    );
    if (existing.rows[0].n !== 0) throw new OperationError("TARGET_EXISTS");
    for (const role of ["osc_tenant", "osc_auth", "osc_job", "osc_realtime"])
      await this.pool.query(
        `DO $$BEGIN IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='${role}')THEN CREATE ROLE ${role} NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;END IF;END$$`,
      );
    await ensurePrivacyRestoreRole(this.pool);
    await this.tool(
      "pg_restore",
      [
        "--dbname",
        "service=osc_operations",
        "--no-owner",
        "--exit-on-error",
        "--single-transaction",
      ],
      { input, signal },
    );
    await restorePrivacyFunctionOwners(this.pool);
    await restoreQueueSchemaOwner(this.pool);
  }
  async migrations() {
    return (
      await this.pool.query(
        "SELECT version AS filename,checksum FROM schema_migrations ORDER BY version",
      )
    ).rows as BackupManifest["migrations"];
  }
  async verify(
    migrations: BackupManifest["migrations"],
    installed = true,
    journal?: AuthoritativeJournal,
  ) {
    if (
      (
        await this.pool.query(
          "SELECT current_setting('server_version_num')::integer BETWEEN 170000 AND 179999 AS valid",
        )
      ).rows[0].valid !== true
    )
      throw new OperationError("VERIFICATION_FAILED");
    if (JSON.stringify(await this.migrations()) !== JSON.stringify(migrations))
      throw new OperationError("VERIFICATION_FAILED");
    const roles = (
      await this.pool.query(
        "SELECT rolname,rolsuper,rolbypassrls,rolcreatedb,rolcreaterole,rolreplication FROM pg_roles WHERE rolname=ANY($1)",
        [["osc_tenant", "osc_auth", "osc_job", "osc_realtime"]],
      )
    ).rows;
    if (
      roles.length !== 4 ||
      roles.some(
        (r) =>
          r.rolsuper ||
          r.rolbypassrls ||
          r.rolcreatedb ||
          r.rolcreaterole ||
          r.rolreplication,
      )
    )
      throw new OperationError("VERIFICATION_FAILED");
    await verifyPrivacyFunctionOwners(this.pool);
    const unsafe = await this.pool.query(
      "SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' AND EXISTS(SELECT 1 FROM pg_attribute a WHERE a.attrelid=c.oid AND a.attname='workspace_id' AND NOT a.attisdropped) AND c.relname NOT IN('installation','outbox_index','realtime_heads','attachment_jobs','attachment_workspace_turns','notification_jobs','notification_workspace_turns','ai_execution_slots','ai_execution_turns') AND NOT(c.relrowsecurity AND c.relforcerowsecurity)",
    );
    if (unsafe.rowCount) throw new OperationError("VERIFICATION_FAILED");
    // AI execution metadata is accessible only through scoped definer functions.
    // Effective privilege checks also cover PUBLIC, inherited and column grants.
    const exposedExecutionMetadata = await this.pool.query(
      "SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace WHERE n.nspname='public' AND c.relkind='r' AND c.relname=ANY($1) AND EXISTS(SELECT 1 FROM pg_roles r WHERE r.rolname=ANY($2) AND (has_table_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN') OR has_any_column_privilege(r.oid,c.oid,'SELECT,INSERT,UPDATE,REFERENCES')))",
      [
        ["ai_execution_slots", "ai_execution_turns"],
        roles.map((role) => role.rolname),
      ],
    );
    if (exposedExecutionMetadata.rowCount)
      throw new OperationError("VERIFICATION_FAILED");
    if (!installed) return;
    const installation = await this.pool.query(
      "SELECT id, owner_id, workspace_id, created_at FROM installation WHERE id=1",
    );
    const row = installation.rows[0];
    if (
      installation.rowCount !== 1 ||
      row.owner_id == null ||
      row.workspace_id == null ||
      row.created_at == null
    )
      throw new OperationError("VERIFICATION_FAILED");
    const originalCredential = await this.pool.query(
      'SELECT 1 FROM installation i JOIN account a ON a."userId"=i.owner_id::text AND a."providerId"=\'credential\' WHERE i.id=1 AND i.owner_id IS NOT NULL AND a.password IS NOT NULL',
    );
    if (!originalCredential.rowCount)
      throw new OperationError("VERIFICATION_FAILED");
    const activeOwner = await this.pool.query(
      "SELECT 1 FROM installation i JOIN memberships m ON m.workspace_id=i.workspace_id AND m.role='owner' AND m.state='active' JOIN account a ON a.\"userId\"=m.user_id AND a.\"providerId\"='credential' WHERE i.id=1 AND i.owner_id IS NOT NULL AND a.password IS NOT NULL",
    );
    if (activeOwner.rowCount) return;
    if (
      !journal ||
      journal.pending_jobs !== 0 ||
      !/^[0-9a-f]{64}$/i.test(journal.digest)
    )
      throw new OperationError("VERIFICATION_FAILED");
    const proof = await journal.read();
    const retained = Date.parse(proof.retained_from);
    const required = Date.parse(journal.required_from);
    if (
      !proof.head ||
      proof.head.cursor !== journal.cursor ||
      proof.head.digest !== journal.digest ||
      !Number.isFinite(retained) ||
      !Number.isFinite(required) ||
      retained > required
    )
      throw new OperationError("VERIFICATION_FAILED");
    const pending = await this.pool.query(
      "SELECT privacy_pending_count() AS pending",
    );
    if (Number(pending.rows[0]?.pending) !== 0)
      throw new OperationError("VERIFICATION_FAILED");
    const jobs = await this.pool.query(
      "SELECT j.intent, j.receipt, j.subject_id, j.subject_kind, j.workspace_id, w.lifecycle, i.workspace_id AS installation_workspace_id FROM installation i JOIN privacy_jobs j ON j.subject_id::text=i.workspace_id::text AND j.workspace_id::text=i.workspace_id::text JOIN workspaces w ON w.id::text=i.workspace_id::text WHERE i.id=1 AND j.subject_kind='workspace' AND w.lifecycle='deleted' AND j.state='completed' AND j.phase='done' AND j.completed_at IS NOT NULL",
    );
    if (jobs.rowCount !== 1) throw new OperationError("VERIFICATION_FAILED");
    const job = jobs.rows[0];
    const intent =
      typeof job.intent === "string" ? JSON.parse(job.intent) : job.intent;
    const receipt =
      typeof job.receipt === "string" ? JSON.parse(job.receipt) : job.receipt;
    const workspaceId = String(job.installation_workspace_id);
    if (
      job.subject_kind !== "workspace" ||
      job.lifecycle !== "deleted" ||
      String(job.subject_id) !== workspaceId ||
      String(job.workspace_id) !== workspaceId ||
      intent?.subject?.kind !== "workspace" ||
      String(intent?.workspace_id) !== workspaceId ||
      String(receipt?.ledger_id) !== proof.ledger_id
    )
      throw new OperationError("VERIFICATION_FAILED");
    const stored = await this.pool.query(
      "SELECT 1 FROM privacy_replay_receipts WHERE ledger_id::text=$1 AND origin_id::text=$2 AND cursor::text=$3 AND digest=$4",
      [proof.ledger_id, proof.origin_id, proof.head.cursor, proof.head.digest],
    );
    if (stored.rowCount !== 1) throw new OperationError("VERIFICATION_FAILED");
    const headCursor = Number(proof.head.cursor);
    const matched = proof.records.some((record) => {
      const body = record.receipt ?? {};
      const recordIntent =
        typeof record.intent === "string"
          ? JSON.parse(record.intent)
          : record.intent;
      const recordCursor = Number(body.cursor);
      return (
        stable(recordIntent) === stable(intent) &&
        recordIntent?.subject?.kind === "workspace" &&
        String(recordIntent?.workspace_id) === workspaceId &&
        recordIntent.origin_id === proof.origin_id &&
        body.ledger_id === proof.ledger_id &&
        body.ledger_id === receipt.ledger_id &&
        String(body.cursor) === String(receipt.cursor) &&
        body.digest === receipt.digest &&
        Number.isInteger(recordCursor) &&
        recordCursor >= 0 &&
        Number.isInteger(headCursor) &&
        recordCursor <= headCursor
      );
    });
    if (!matched) throw new OperationError("VERIFICATION_FAILED");
  }
  async verifyFiles(root: string) {
    const attachments = (
      await this.pool.query(
        "SELECT ready_key,byte_size,sha256 FROM attachments WHERE state IN('ready','attached')",
      )
    ).rows;
    for (const row of attachments) {
      if (!row.ready_key || !row.sha256)
        throw new OperationError("FILE_MISSING");
      const file = await fileEntry(root, row.ready_key);
      if (file.byte_size !== row.byte_size || file.sha256 !== row.sha256)
        throw new OperationError("CHECKSUM_MISMATCH");
    }
  }
  async manifest(
    staging: string,
    info: { installation_id: string; image: string; revision?: string },
  ): Promise<BackupManifest> {
    const entries = [
      await fileEntry(staging, "database.dump"),
      await fileEntry(staging, "installation-secrets.json"),
    ];
    const walk = async (path: string) => {
      for (const name of (await readdir(join(staging, path))).sort()) {
        const child = join(path, name),
          stat = await lstat(join(staging, child));
        if (stat.isSymbolicLink()) throw new OperationError("FILE_MISSING");
        if (stat.isDirectory()) await walk(child);
        else entries.push(await fileEntry(staging, child));
      }
    };
    await walk("files");
    const files = entries.filter((e) => e.path.startsWith("files/")),
      now = new Date().toISOString();
    return {
      format: "opensitechat-operational-backup",
      schema_version: 1,
      backup_id: randomUUID(),
      installation_id: info.installation_id,
      created_at: now,
      completed_at: now,
      consistency: "quiesced-db-and-local-files",
      source: {
        image: info.image,
        ...(info.revision ? { revision: info.revision } : {}),
      },
      postgres_major: 17,
      migrations: await this.migrations(),
      storage: {
        kind: "local",
        file_count: files.length,
        byte_size: files.reduce((n, e) => n + e.byte_size, 0),
      },
      entries,
    };
  }
  async query(text: string, values?: unknown[]) {
    return this.pool.query(text, values);
  }
}
const runPrivateCommandTool: ToolRunner = (tool, args, options) =>
  runPrivateCommand(tool, args, options);
