import type { Pool, PoolClient } from "pg";
import { OperationError } from "./archive.js";

const ROLE = "osc_privacy";
const MIGRATION = "0042-privacy.sql";
const SEARCH_PATH = "pg_catalog, public, pg_temp";

type PrivacyFunction = {
  readonly signature: string;
  readonly securityDefiner: boolean;
  readonly alter: string;
};

type ResolvedFunction = {
  readonly oid: string;
  readonly prosecdef: boolean;
  readonly proconfig: string[] | string | null;
  readonly owner: string;
  readonly spec: PrivacyFunction;
};

const FUNCTIONS: readonly PrivacyFunction[] = [
  fn("public.privacy_price_guard()", false),
  fn("public.privacy_live_scopes(jsonb)", true),
  fn("public.claim_privacy_job()", true),
  fn("public.privacy_job_current(uuid, integer)", true),
  fn("public.privacy_job_status(uuid, text)", true),
  fn("public.due_privacy_jobs(integer)", true),
  fn("public.privacy_require_intent(jsonb, text)", true),
  fn("public.privacy_store_hashes(uuid, uuid, jsonb)", true),
  fn("public.privacy_apply_barrier(uuid)", true),
  fn("public.privacy_begin(jsonb, uuid, text, text)", true),
  fn("public.privacy_begin_range(jsonb)", true),
  fn("public.privacy_accept_receipt(uuid, jsonb)", true),
  fn("public.privacy_restore_intent(jsonb, jsonb)", true),
  fn("public.privacy_message_visible(uuid, uuid, timestamptz, bigint)", true),
  fn(
    "public.privacy_ai_visible(text, uuid, uuid, uuid, bigint, bigint, timestamptz)",
    true,
  ),
  fn("public.privacy_pending_count()", true),
  fn("public.privacy_pending_objects(uuid,integer)", true),
  fn("public.privacy_pending_queue(uuid, integer)", true),
  fn("public.privacy_queue_done(uuid, integer, uuid)", true),
  fn("public.privacy_settle_quiesced_writers(uuid)", true),
  fn("public.privacy_heartbeat(uuid, integer)", true),
  fn("public.privacy_job_fail(uuid, integer, text)", true),
  fn("public.privacy_object_done(uuid, integer, text)", true),
  fn("public.privacy_finish_replay(uuid, uuid, text, text)", true),
  fn("public.privacy_finish_job(uuid, integer)", true),
  fn("public.due_retention_workspaces(integer, uuid[])", true),
  fn("public.privacy_purge_step(uuid, integer)", true),
  fn(
    "public.privacy_reconcile_financial_internal(uuid, uuid, text, text, jsonb, text, boolean)",
    true,
  ),
  fn(
    "public.privacy_reconcile_financial(uuid, uuid, text, text, jsonb, text)",
    true,
  ),
  fn("public.privacy_reconcile_detached(uuid, uuid, text, jsonb, text)", true),
  fn("public.privacy_requires_replay()", true),
  fn("public.privacy_event_visible(uuid,uuid,timestamptz,bigint)", true),
];

const AI_COMPLETION_FUNCTIONS: readonly PrivacyFunction[] = [
  fn("public.privacy_ai_disabled_visible(uuid)", true),
  fn("public.privacy_ai_disabled_status(uuid,uuid,text)", true),
  fn("public.privacy_ai_disabled_unresolved(uuid,text)", true),
  fn(
    "public.privacy_ai_disabled_resolve_unpriced(uuid,uuid,text,text,text)",
    true,
  ),
  fn(
    "public.privacy_ai_disabled_completion(uuid,uuid,text,jsonb,text,boolean,text)",
    true,
  ),
];

async function approvedFunctions(
  client: PoolClient,
): Promise<readonly PrivacyFunction[]> {
  const migration = await client.query(
    "SELECT 1 FROM public.schema_migrations WHERE version=$1",
    ["0043-ai-disabled-completion.sql"],
  );
  return migration.rowCount === 1
    ? [...FUNCTIONS, ...AI_COMPLETION_FUNCTIONS]
    : FUNCTIONS;
}

function fn(signature: string, securityDefiner: boolean): PrivacyFunction {
  const body = signature.slice("public.".length);
  return {
    signature,
    securityDefiner,
    alter: `ALTER FUNCTION public.${body} OWNER TO osc_privacy`,
  };
}

function fail(): never {
  throw new OperationError("VERIFICATION_FAILED");
}

async function withRoleTransaction(
  pool: Pool,
  run: (client: PoolClient) => Promise<void>,
): Promise<void> {
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT pg_catalog.set_config('search_path', 'pg_catalog', true)",
    );
    await run(client);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {});
    if (error instanceof OperationError) throw error;
    throw new OperationError("VERIFICATION_FAILED");
  } finally {
    client.release();
  }
}

export async function assertPrivacyRoleIsolated(
  client: PoolClient,
  required: boolean,
): Promise<void> {
  const role = await client.query<{
    oid: string;
    rolcanlogin: boolean;
    rolsuper: boolean;
    rolbypassrls: boolean;
    rolcreatedb: boolean;
    rolcreaterole: boolean;
    rolreplication: boolean;
    rolinherit: boolean;
  }>(
    `SELECT oid::text AS oid,
            rolcanlogin,
            rolsuper,
            rolbypassrls,
            rolcreatedb,
            rolcreaterole,
            rolreplication,
            rolinherit
     FROM pg_catalog.pg_roles
     WHERE rolname = 'osc_privacy'`,
  );
  if (role.rowCount !== 1) {
    if (required) fail();
    return;
  }
  const row = role.rows[0];
  if (row === undefined) fail();
  if (
    row.rolcanlogin ||
    row.rolsuper ||
    row.rolbypassrls ||
    row.rolcreatedb ||
    row.rolcreaterole ||
    row.rolreplication ||
    row.rolinherit
  )
    fail();
  const edges = await client.query(
    `SELECT 1
     FROM pg_catalog.pg_auth_members m
     WHERE m.roleid = $1::oid
        OR m.member = $1::oid`,
    [row.oid],
  );
  if ((edges.rowCount ?? 0) > 0) fail();
}

export async function ensurePrivacyRestoreRole(pool: Pool): Promise<void> {
  await withRoleTransaction(pool, async (client) => {
    await client.query(
      `DO $$BEGIN
         IF NOT EXISTS (SELECT 1 FROM pg_catalog.pg_roles WHERE rolname = 'osc_privacy') THEN
           CREATE ROLE osc_privacy NOLOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION NOINHERIT;
         END IF;
       END$$`,
    );
    await assertPrivacyRoleIsolated(client, true);
  });
}

async function schemaMode(
  client: PoolClient,
): Promise<"legacy" | "partial" | "current"> {
  const relations = await client.query<{ relname: string }>(
    `SELECT c.relname
     FROM pg_catalog.pg_class c
     JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public'
       AND c.relname = ANY($1::text[])
       AND c.relkind IN ('r', 'p')`,
    [["schema_migrations", "privacy_jobs"]],
  );
  const names = new Set(relations.rows.map((row) => row.relname));
  let migrated = false;
  if (names.has("schema_migrations")) {
    const version = await client.query(
      "SELECT 1 FROM public.schema_migrations WHERE version = $1",
      [MIGRATION],
    );
    migrated = (version.rowCount ?? 0) > 0;
  }
  const jobs = names.has("privacy_jobs");
  if (migrated === jobs) return migrated ? "current" : "legacy";
  return "partial";
}

function configList(value: ResolvedFunction["proconfig"]): string[] {
  if (Array.isArray(value)) return value;
  if (typeof value !== "string" || value.length < 2) return [];
  const inner = value.startsWith("{") ? value.slice(1, -1) : value;
  return inner.length ? [inner] : [];
}

function secureSearchPath(value: ResolvedFunction["proconfig"]): boolean {
  const paths = configList(value).filter((item) =>
    item.replaceAll('"', "").startsWith("search_path="),
  );
  if (paths.length !== 1) return false;
  const path = paths[0];
  if (path === undefined) return false;
  return path.replaceAll('"', "").slice("search_path=".length) === SEARCH_PATH;
}

async function resolveApproved(
  client: PoolClient,
  functions: readonly PrivacyFunction[],
): Promise<ResolvedFunction[]> {
  const result = await client.query<{
    ord: string;
    oid: string | null;
    prosecdef: boolean | null;
    proconfig: ResolvedFunction["proconfig"];
    owner: string | null;
  }>(
    `SELECT spec.ord::text AS ord,
            p.oid::text AS oid,
            p.prosecdef,
            p.proconfig,
            owner.rolname AS owner
     FROM unnest($1::text[]) WITH ORDINALITY AS spec(signature, ord)
     LEFT JOIN pg_catalog.pg_proc p
       ON p.oid = pg_catalog.to_regprocedure(spec.signature)::oid
     LEFT JOIN pg_catalog.pg_roles owner
       ON owner.oid = p.proowner`,
    [functions.map((item) => item.signature)],
  );
  if (result.rows.length !== functions.length) fail();
  const byIndex = new Map<number, ResolvedFunction>();
  const seen = new Set<string>();
  for (const row of result.rows) {
    if (row.oid === null || row.prosecdef === null || row.owner === null)
      fail();
    if (seen.has(row.oid)) fail();
    seen.add(row.oid);
    const index = Number(row.ord) - 1;
    if (!Number.isInteger(index) || byIndex.has(index)) fail();
    const spec = functions[index];
    if (spec === undefined) fail();
    byIndex.set(index, {
      oid: row.oid,
      prosecdef: row.prosecdef,
      proconfig: row.proconfig,
      owner: row.owner,
      spec,
    });
  }
  const resolved: ResolvedFunction[] = [];
  for (let index = 0; index < functions.length; index += 1) {
    const item = byIndex.get(index);
    if (item === undefined) fail();
    resolved.push(item);
  }
  return resolved;
}

async function assertNoUnexpected(
  client: PoolClient,
  oids: readonly string[],
): Promise<void> {
  const extra = await client.query(
    `SELECT 1
     FROM pg_catalog.pg_proc p
     JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
     JOIN pg_catalog.pg_roles owner ON owner.oid = p.proowner
     WHERE n.nspname <> 'pg_catalog'
       AND n.nspname <> 'information_schema'
       AND n.nspname <> 'pg_toast'
       AND (
         owner.rolname = $2
         OR (p.prosecdef AND pg_catalog.starts_with(p.proname, 'privacy_'))
       )
       AND NOT (p.oid::text = ANY($1::text[]))`,
    [oids, ROLE],
  );
  if ((extra.rowCount ?? 0) > 0) fail();
}

async function assertFunctions(
  client: PoolClient,
  assign: boolean,
): Promise<void> {
  const functions = await approvedFunctions(client);
  const resolved = await resolveApproved(client, functions);
  await assertNoUnexpected(
    client,
    resolved.map((item) => item.oid),
  );
  for (const item of resolved) {
    if (item.prosecdef !== item.spec.securityDefiner) fail();
    if (!secureSearchPath(item.proconfig)) fail();
    if (!assign && item.owner !== ROLE) fail();
  }
  if (!assign) return;
  for (const spec of functions) await client.query(spec.alter);
  await assertFunctions(client, false);
}

export async function restoreQueueSchemaOwner(pool: Pool): Promise<void> {
  await withRoleTransaction(pool, async (client) => {
    const schema = await client.query(
      "SELECT 1 FROM pg_catalog.pg_namespace WHERE nspname = 'pgboss'",
    );
    if ((schema.rowCount ?? 0) !== 1) return;
    await client.query("REVOKE ALL ON SCHEMA pgboss FROM PUBLIC");
    await client.query("ALTER SCHEMA pgboss OWNER TO osc_job");
    await client.query(
      `DO $$
       DECLARE rel record;
       BEGIN
         FOR rel IN
           SELECT c.relkind, c.relname
           FROM pg_catalog.pg_class c
           JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
           WHERE n.nspname = 'pgboss'
             AND c.relkind IN ('r', 'p', 'S', 'v', 'm', 'f')
         LOOP
           EXECUTE format(
             'ALTER %s pgboss.%I OWNER TO osc_job',
             CASE rel.relkind
               WHEN 'S' THEN 'SEQUENCE'
               WHEN 'v' THEN 'VIEW'
               WHEN 'm' THEN 'MATERIALIZED VIEW'
               WHEN 'f' THEN 'FOREIGN TABLE'
               ELSE 'TABLE'
             END,
             rel.relname
           );
         END LOOP;
         FOR rel IN
           SELECT p.oid::regprocedure AS signature
           FROM pg_catalog.pg_proc p
           JOIN pg_catalog.pg_namespace n ON n.oid = p.pronamespace
           WHERE n.nspname = 'pgboss'
         LOOP
           EXECUTE format('ALTER FUNCTION %s OWNER TO osc_job', rel.signature);
         END LOOP;
         FOR rel IN
           SELECT t.typname
           FROM pg_catalog.pg_type t
           JOIN pg_catalog.pg_namespace n ON n.oid = t.typnamespace
           WHERE n.nspname = 'pgboss'
             AND t.typtype = 'e'
         LOOP
           EXECUTE format('ALTER TYPE pgboss.%I OWNER TO osc_job', rel.typname);
         END LOOP;
       END$$`,
    );
  });
}

export async function restorePrivacyFunctionOwners(pool: Pool): Promise<void> {
  await withRoleTransaction(pool, async (client) => {
    await assertPrivacyRoleIsolated(client, true);
    const mode = await schemaMode(client);
    if (mode === "partial") fail();
    if (mode === "legacy") return;
    await assertFunctions(client, true);
    await assertPrivacyRoleIsolated(client, true);
  });
}

export async function verifyPrivacyFunctionOwners(pool: Pool): Promise<void> {
  await withRoleTransaction(pool, async (client) => {
    const mode = await schemaMode(client);
    if (mode === "partial") fail();
    await assertPrivacyRoleIsolated(client, mode === "current");
    if (mode === "legacy") return;
    await assertFunctions(client, false);
  });
}
