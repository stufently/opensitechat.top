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

const PORTABILITY_FUNCTIONS: readonly PrivacyFunction[] = [
  fn("public.portability_cancel_validation(uuid, uuid, text)", true),
  fn("public.portability_validation_fail(uuid, integer, text)", true),
  fn(
    "public.portability_request_validation(uuid, text, uuid, uuid, text, text)",
    true,
  ),
  fn("public.portability_import_worker_context(uuid, integer)", true),
  fn(
    "public.portability_complete_validation(uuid, integer, jsonb, jsonb)",
    true,
  ),
  fn("public.claim_portability_job()", true),
  fn("public.portability_export_capture_stamp()", true),
  fn("public.portability_export_drop_workspace_provenance()", true),
  fn("public.portability_revoke_exports()", true),
  fn("public.portability_validation_ref_guard()", true),
  fn("public.privacy_purge_core42(uuid, integer)", true),
  fn("public.privacy_settle_quiesced_writers_core42(uuid)", true),
  fn("public.portability_job_current(uuid, integer)", true),
  fn("public.portability_heartbeat(uuid, integer)", true),
  fn(
    "public.portability_request_job(text, text, text, uuid, uuid, text, uuid[])",
    true,
  ),
  fn("public.portability_job_status(uuid, uuid, text)", true),
  fn(
    "public.portability_register_writer(uuid, integer, uuid, uuid, text, uuid, text)",
    true,
  ),
  fn("public.portability_writer_terminal(uuid, integer, uuid, uuid)", true),
  fn("public.portability_writer_unknown(uuid, integer, uuid, uuid)", true),
  fn("public.portability_pending_objects(uuid, integer)", true),
  fn("public.portability_object_done(uuid, integer, text)", true),
  fn("public.portability_quota_admitted(uuid, uuid, bigint)", true),
  fn("public.portability_prepare_upload(uuid, uuid, text, text, text)", true),
  fn(
    "public.portability_admit_upload(uuid, uuid, text, uuid, bigint, uuid, uuid, uuid)",
    true,
  ),
  fn(
    "public.portability_complete_upload(uuid, integer, uuid, text, uuid, text, bigint)",
    true,
  ),
  fn("public.portability_abort_upload(uuid, integer, uuid, uuid)", true),
  fn(
    "public.portability_export_core_page(uuid, integer, text, uuid, integer)",
    true,
  ),
  fn(
    "public.portability_export_history_page(uuid, integer, text, text, integer)",
    true,
  ),
  fn(
    "public.portability_export_knowledge_page(uuid, integer, text, text, integer)",
    true,
  ),
  fn("public.portability_json_canonical(jsonb)", true),
  fn(
    "public.portability_export_bind_source(uuid, text, text, uuid, text, bigint, jsonb, text, uuid[])",
    true,
  ),
  fn(
    "public.portability_export_stage_row(uuid, integer, text, bigint, text, uuid, text, bigint, jsonb, text, integer, text, integer)",
    true,
  ),
  fn(
    "public.portability_export_snapshot_finish(uuid, integer, jsonb, integer)",
    true,
  ),
  fn(
    "public.portability_export_staged_page(uuid, integer, text, bigint, uuid, text, integer)",
    true,
  ),
  fn("public.portability_export_job_metadata(uuid, integer, uuid, text)", true),
  fn("public.portability_configure_temp_budget(bigint)", true),
  fn("public.portability_selfhost_quota_up_to(uuid, text, bigint, text)", true),
  fn("public.portability_selfhost_quota_bind(uuid, uuid, text)", true),
  fn("public.portability_selfhost_quota_commit(uuid, uuid, bigint)", true),
  fn("public.portability_selfhost_quota_release(uuid, uuid)", true),
  fn("public.portability_quota_dimensions(jsonb)", true),
  fn("public.portability_selfhost_quota_preview(jsonb)", true),
  fn("public.portability_selfhost_quota_reserve(uuid, jsonb, text)", true),
  fn(
    "public.portability_export_pin_source(uuid, integer, uuid, uuid, timestamptz, numeric, text, uuid)",
    true,
  ),
  fn(
    "public.portability_export_record_verified(uuid, integer, uuid, uuid, uuid, text, bigint)",
    true,
  ),
  fn("public.portability_export_publish(uuid, integer, uuid, text)", true),
  fn("public.portability_completed_export_proof(uuid, uuid, text)", true),
  fn("public.portability_export_download(uuid, uuid, text)", true),
  fn("public.portability_export_publication_context(uuid, integer)", true),
  fn("public.portability_export_fail(uuid, integer, text)", true),
  fn("public.portability_export_worker_context(uuid, integer)", true),
  fn(
    "public.portability_request_export(text, text, uuid, uuid, text, uuid[], boolean)",
    true,
  ),
  fn("public.portability_export_start(uuid, integer)", true),
  fn("public.portability_cancel_export(uuid, uuid, text)", true),
  fn("public.portability_expired_exports(integer)", true),
  fn("public.portability_expire_export(uuid)", true),
  fn("public.portability_export_cleanup(uuid, integer)", true),
];

const IMPORT_FUNCTIONS: readonly PrivacyFunction[] = [
  fn("public.portability_import_target_empty(uuid)", true),
  fn("public.portability_prepare_import(uuid, uuid, uuid, text, text)", true),
  fn("public.portability_import_timestamp(text)", true),
  fn("public.portability_import_admit(uuid, integer, jsonb)", true),
  fn("public.portability_import_resolve(uuid, integer, text, text)", true),
  fn(
    "public.portability_import_stage(uuid, integer, text, bigint, jsonb)",
    true,
  ),
  fn("public.portability_import_map_target(uuid, text, text)", true),
  fn("public.portability_import_remap_event(uuid, jsonb)", true),
  fn("public.portability_import_materialize(uuid, integer)", true),
  fn("public.portability_import_seal(uuid, integer, text)", true),
  fn(
    "public.portability_import_activate(uuid, integer, uuid, uuid, text)",
    true,
  ),
  fn("public.portability_import_quota_committed(uuid, uuid, bigint)", true),
  fn("public.portability_import_completion_guard()", true),
  fn(
    "public.portability_import_bind_attachment(uuid, integer, text, uuid, text, bigint)",
    true,
  ),
  fn("public.portability_export_timestamp(timestamptz)", true),
  fn("public.portability_import_context(uuid, integer)", true),
  fn("public.portability_import_finish_stage(uuid, integer, text)", true),
  fn(
    "public.portability_import_rows(uuid, integer, text, bigint, integer)",
    true,
  ),
  fn(
    "public.portability_import_register_attachment(uuid, integer, text, uuid, uuid, uuid, text)",
    true,
  ),
  fn("public.portability_import_refresh_authority(uuid, integer, jsonb)", true),
  fn("public.portability_import_mapped_intent_id(uuid, uuid, uuid)", true),
  fn(
    "public.portability_import_associate_intent(uuid, integer, jsonb, jsonb)",
    true,
  ),
  fn("public.portability_import_replayed(uuid, integer, uuid)", true),
];

const TRANSFER_FUNCTIONS: readonly PrivacyFunction[] = [
  fn("public.portability_export_provenance_archive_object()", false),
  fn("public.portability_job_transfer_hint_guard()", false),
  fn("public.transfer_apply_evidence(jsonb, jsonb)", true),
  fn("public.transfer_apply_export_binding(jsonb, jsonb)", true),
  fn("public.transfer_apply_finalization(jsonb, jsonb)", true),
  fn("public.transfer_artifact_proof(uuid, uuid, uuid, text, uuid)", true),
  fn("public.transfer_assert_unfenced(uuid, uuid)", true),
  fn("public.transfer_attachment_terminal(uuid, uuid, text, text)", true),
  fn("public.transfer_begin(uuid, uuid, uuid, text)", true),
  fn("public.transfer_begin_cleanup(jsonb,uuid,text,text,uuid)", true),
  fn("public.transfer_business_write_guard()", false),
  fn(
    "public.transfer_credential_issue(uuid, uuid, uuid, text, uuid, uuid, text, uuid, text)",
    true,
  ),
  fn("public.transfer_credential_resolve(uuid, text)", true),
  fn("public.transfer_credential_revoke(uuid, uuid, text)", true),
  fn("public.transfer_drain_status(uuid)", true),
  fn("public.transfer_enrollment_read(uuid)", true),
  fn("public.transfer_enrollment_remove(uuid, uuid, text)", true),
  fn("public.transfer_enrollment_store(uuid, uuid, text, jsonb)", true),
  fn("public.transfer_erase_gate_metadata()", false),
  fn("public.transfer_export_binding_context(uuid, uuid)", true),
  fn("public.transfer_export_gate(uuid)", true),
  fn(
    "public.transfer_finalize_context(uuid, uuid, uuid, text, uuid, uuid, text, text, jsonb)",
    true,
  ),
  fn("public.transfer_gate_context(uuid)", true),
  fn("public.transfer_gate_ready(uuid)", true),
  fn("public.transfer_network_admission_guard()", false),
  fn("public.transfer_owner_metadata(uuid, uuid, text)", true),
  fn(
    "public.transfer_request_export(uuid, text, text, uuid, uuid, text)",
    true,
  ),
  fn("public.transfer_requires_replay()", true),
  fn("public.transfer_status(uuid)", true),
  fn(
    "public.transfer_target_receipt(uuid, uuid, uuid, uuid, text, uuid)",
    true,
  ),
  fn("public.transfer_workspace_fenced(uuid)", true),
  fn("public.transfer_writer_admission_guard()", false),
];

const PORTABILITY_RUNTIME_FUNCTIONS: readonly PrivacyFunction[] = [
  fn("public.portability_operator_overview(uuid,text)", true),
  fn("public.portability_operator_retry(uuid,uuid,text)", true),
  fn("public.portability_settle_temporary_hold(uuid,integer)", true),
  fn("public.portability_cancel_import(uuid,uuid,text)", true),
  fn("public.portability_lifecycle_due(integer)", true),
  fn("public.portability_lifecycle_expire(uuid)", true),
  fn("public.portability_lifecycle_cleanup(uuid,integer)", true),
  fn("public.portability_request_replay(uuid,uuid,uuid,text,text)", true),
  fn("public.portability_replay_context(uuid,integer)", true),
  fn("public.portability_replay_bind(uuid,integer,jsonb)", true),
  fn("public.portability_replay_resolve(uuid,integer,text,uuid)", true),
  fn("public.portability_replay_associate(uuid,integer,jsonb,jsonb)", true),
  fn("public.portability_replay_complete(uuid,integer,jsonb)", true),

  fn("public.portability_capture_import_lineage()", true),
  fn("public.portability_lineage_privacy_barrier()", true),
  fn("public.portability_completed_import_gc(uuid)", true),
  fn("public.transfer_cancel_context(uuid,uuid,text)", true),
  fn("public.transfer_apply_cancellation(jsonb,jsonb)", true),
  fn("public.transfer_cancel_erase_guard()", false),
  fn(
    "public.portability_runtime_prepare_import(uuid,uuid,uuid,text,text)",
    true,
  ),
  fn("public.portability_worker_dispatch(uuid,integer)", true),
  fn("public.portability_worker_retry(uuid,integer,text)", true),
];

const FREE_QUOTA_FUNCTIONS: readonly PrivacyFunction[] = [
  fn("public.quota_retention_guard()", false),
  fn("public.quota_staff_email_occupied(text)", true),
  fn("public.quota_authenticated_invitee(text,text)", true),
  fn("public.quota_utc_month(timestamp with time zone)", false),
  fn("public.quota_usage_snapshot(uuid)", true),
  fn("public.quota_dimensions_violations(jsonb)", true),
  fn("public.quota_resource_guard()", true),
];

async function approvedFunctions(
  client: PoolClient,
): Promise<readonly PrivacyFunction[]> {
  const migration = await client.query(
    "SELECT 1 FROM public.schema_migrations WHERE version=$1",
    ["0043-ai-disabled-completion.sql"],
  );
  const approved =
    migration.rowCount === 1
      ? [...FUNCTIONS, ...AI_COMPLETION_FUNCTIONS]
      : [...FUNCTIONS];
  const portability = await client.query(
    "SELECT 1 FROM public.schema_migrations WHERE version=$1",
    ["0044-portability.sql"],
  );
  const withPortability =
    portability.rowCount === 1
      ? [...approved, ...PORTABILITY_FUNCTIONS]
      : approved;
  const imports = await client.query(
    "SELECT 1 FROM public.schema_migrations WHERE version=$1",
    ["0045-portability-import.sql"],
  );
  const withImports =
    imports.rowCount === 1
      ? [...withPortability, ...IMPORT_FUNCTIONS]
      : withPortability;
  const transfers = await client.query(
    "SELECT 1 FROM public.schema_migrations WHERE version=$1",
    ["0046-transfer-authority.sql"],
  );
  const withTransfers =
    transfers.rowCount === 1
      ? [...withImports, ...TRANSFER_FUNCTIONS]
      : withImports;
  const runtime = await client.query(
    "SELECT 1 FROM public.schema_migrations WHERE version=$1",
    ["0047-portability-runtime.sql"],
  );
  const withRuntime =
    runtime.rowCount === 1
      ? [...withTransfers, ...PORTABILITY_RUNTIME_FUNCTIONS]
      : withTransfers;
  const free = await client.query(
    "SELECT 1 FROM public.schema_migrations WHERE version=$1",
    ["0048-free-quotas.sql"],
  );
  const withFree =
    free.rowCount === 1
      ? [...withRuntime, ...FREE_QUOTA_FUNCTIONS]
      : withRuntime;
  const completion = await client.query(
    "SELECT 1 FROM public.schema_migrations WHERE version=$1",
    ["0049-free-quota-completion.sql"],
  );
  const withCompletion =
    completion.rowCount === 1
      ? [...withFree, fn("public.quota_import_write_guard()", false)]
      : withFree;
  const onboarding = await client.query(
    "SELECT 1 FROM public.schema_migrations WHERE version=$1",
    ["0050-saas-onboarding.sql"],
  );
  return onboarding.rowCount === 1
    ? [
        ...withCompletion,
        fn(
          "public.admit_public_action(uuid,text,text,uuid,uuid,uuid,text,text)",
          true,
        ),
        fn("public.abuse_admission_maintain()", true),
        fn("public.due_abuse_workspaces(integer)", true),
        fn("public.visitor_site_admitted(uuid,text)", true),
        fn(
          "public.domain_issue_challenge(uuid,text,text,uuid,text,uuid,text)",
          true,
        ),
        fn("public.domain_read_challenge(uuid,uuid,text)", true),
        fn("public.domain_confirm_challenge(uuid,text,uuid,text)", true),
        fn("public.domain_revoke_origin(uuid,text,uuid,text)", true),
        fn("public.site_domain_challenges_immutable()", false),
      ]
    : withCompletion;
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

async function assertPrivacyRelations(
  client: PoolClient,
  assign: boolean,
): Promise<void> {
  // Literal application-owned catalog; archive contents never select owners.
  const catalog = [
    {
      migration: "0050-saas-onboarding.sql",
      name: "saas_origin_gates",
      alter: "ALTER TABLE public.saas_origin_gates OWNER TO osc_privacy",
    },
    {
      migration: "0050-saas-onboarding.sql",
      name: "site_domain_challenges",
      alter: "ALTER TABLE public.site_domain_challenges OWNER TO osc_privacy",
    },
    {
      migration: "0050-saas-onboarding.sql",
      name: "abuse_subjects",
      alter: "ALTER TABLE public.abuse_subjects OWNER TO osc_privacy",
    },
    {
      migration: "0050-saas-onboarding.sql",
      name: "abuse_hits",
      alter: "ALTER TABLE public.abuse_hits OWNER TO osc_privacy",
    },
    {
      migration: "0050-saas-onboarding.sql",
      name: "abuse_attempts",
      alter: "ALTER TABLE public.abuse_attempts OWNER TO osc_privacy",
    },
    {
      migration: "0048-free-quotas.sql",
      name: "quota_dialog_months",
      alter: "ALTER TABLE public.quota_dialog_months OWNER TO osc_privacy",
    },
    {
      migration: "0044-portability.sql",
      name: "portability_export_provenance",
      alter:
        "ALTER TABLE public.portability_export_provenance OWNER TO osc_privacy",
    },
    {
      migration: "0046-transfer-authority.sql",
      name: "portability_transfer_gates",
      alter:
        "ALTER TABLE public.portability_transfer_gates OWNER TO osc_privacy",
    },
    {
      migration: "0046-transfer-authority.sql",
      name: "portability_transfer_credentials",
      alter:
        "ALTER TABLE public.portability_transfer_credentials OWNER TO osc_privacy",
    },
    {
      migration: "0046-transfer-authority.sql",
      name: "portability_transfer_enrollments",
      alter:
        "ALTER TABLE public.portability_transfer_enrollments OWNER TO osc_privacy",
    },
    {
      migration: "0047-portability-runtime.sql",
      name: "portability_import_lineage",
      alter:
        "ALTER TABLE public.portability_import_lineage OWNER TO osc_privacy",
    },
    {
      migration: "0047-portability-runtime.sql",
      name: "portability_import_lineage_maps",
      alter:
        "ALTER TABLE public.portability_import_lineage_maps OWNER TO osc_privacy",
    },
  ] as const;
  for (const spec of catalog) {
    const migrated = await client.query(
      "SELECT 1 FROM public.schema_migrations WHERE version=$1",
      [spec.migration],
    );
    if (migrated.rowCount !== 1) continue;
    const relation = await client.query<{
      owner: string;
      relkind: string;
      relrowsecurity: boolean;
      relforcerowsecurity: boolean;
    }>(
      `SELECT pg_catalog.pg_get_userbyid(c.relowner) AS owner,
              c.relkind, c.relrowsecurity, c.relforcerowsecurity
       FROM pg_catalog.pg_class c
       JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
       WHERE n.nspname='public' AND c.relname=$1`,
      [spec.name],
    );
    const row = relation.rows[0];
    if (
      relation.rowCount !== 1 ||
      row === undefined ||
      row.relkind !== "r" ||
      !row.relrowsecurity ||
      !row.relforcerowsecurity
    )
      fail();
    if (!assign && row.owner !== ROLE) fail();
    if (assign) await client.query(spec.alter);
  }
  if (assign) await assertPrivacyRelations(client, false);
}

export async function restorePrivacyFunctionOwners(pool: Pool): Promise<void> {
  await withRoleTransaction(pool, async (client) => {
    await assertPrivacyRoleIsolated(client, true);
    const mode = await schemaMode(client);
    if (mode === "partial") fail();
    if (mode === "legacy") return;
    await assertFunctions(client, true);
    await assertPrivacyRelations(client, true);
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
    await assertPrivacyRelations(client, false);
  });
}
