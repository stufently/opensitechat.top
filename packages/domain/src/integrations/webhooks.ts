import { createHmac, randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import {
  DomainError,
  requireRole,
  type Member,
} from "../../../contracts/src/common.js";
import {
  WEBHOOK_EVENT_TYPES,
  WEBHOOK_HANDOFF_REASONS,
  type WebhookHandoffReason,
  type WebhookInput,
  type WebhookUpdateInput,
  type WebhookEndpoint,
  type WebhookEventType,
  type WebhookEnvelope,
} from "../../../contracts/src/integrations.js";
import {
  withTenant,
  type TenantTx,
} from "../../../db/src/tenant-transaction.js";
import { memberTx, audit } from "../workspaces/service.js";
import {
  sealIdentitySecret,
  openIdentitySecret,
} from "../identity/assertions.js";
import type {
  WebhookPort,
  WebhookResult,
  WebhookErrorCode,
} from "../ports/webhooks.js";
const RETRIES = [60, 300, 1800, 7200, 43200];
const CODES: WebhookErrorCode[] = [
  "INVALID_DESTINATION",
  "REJECTED",
  "TIMEOUT",
  "TRANSPORT_FAILURE",
  "BODY_LIMIT",
];
const UUID = /^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i;
function id(value: unknown) {
  if (typeof value !== "string" || !UUID.test(value))
    throw new DomainError(422, "INVALID_WEBHOOK");
}
function version(value: unknown) {
  if (!Number.isSafeInteger(value) || (value as number) < 1)
    throw new DomainError(422, "INVALID_WEBHOOK");
}
function fields(input: unknown, allowed: string[]) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((k) => !allowed.includes(k))
  )
    throw new DomainError(422, "INVALID_WEBHOOK");
}
function types(value: unknown) {
  if (
    !Array.isArray(value) ||
    value.length < 1 ||
    value.length > 5 ||
    new Set(value).size !== value.length ||
    value.some((t) => !WEBHOOK_EVENT_TYPES.includes(t))
  )
    throw new DomainError(422, "INVALID_WEBHOOK");
}
function url(value: unknown) {
  try {
    if (typeof value !== "string" || value.length > 2048) throw new Error();
    const parsed = new URL(value);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      parsed.hash ||
      (parsed.port && parsed.port !== "443")
    )
      throw new Error();
    return parsed.href;
  } catch {
    throw new DomainError(422, "INVALID_WEBHOOK");
  }
}
function projection(r: any): WebhookEndpoint {
  return {
    id: r.id,
    url: r.url,
    event_types: r.event_types,
    include_body: r.include_body,
    enabled: r.enabled,
    version: r.version,
    created_at: r.created_at.toISOString(),
    rotated_at: r.rotated_at.toISOString(),
    previous_valid_until: r.previous_expires_at?.toISOString() ?? null,
  };
}
function aad(workspace: string, endpoint: string, v: number) {
  return JSON.stringify(["webhook.secret", workspace, endpoint, v]);
}
export function signWebhook(
  body: Buffer,
  secret: string,
  timestamp: number,
  previousSecret?: string,
): Record<string, string> {
  if (
    !Buffer.isBuffer(body) ||
    body.length > 65536 ||
    typeof secret !== "string" ||
    !secret ||
    !Number.isSafeInteger(timestamp) ||
    timestamp < 0
  )
    throw new DomainError(422, "INVALID_WEBHOOK");
  let eventId: string;
  try {
    eventId = JSON.parse(body.toString("utf8")).event_id;
    id(eventId);
  } catch {
    throw new DomainError(422, "INVALID_WEBHOOK");
  }
  const signatures = [secret, ...(previousSecret ? [previousSecret] : [])].map(
    (key) =>
      "v1=" +
      createHmac("sha256", key)
        .update(`${String(timestamp)}.`)
        .update(body)
        .digest("hex"),
  );
  return {
    "X-OSC-Event-Id": eventId,
    "X-OSC-Timestamp": String(timestamp),
    "X-OSC-Signature": signatures.join(","),
  };
}
const canonicalSql = `SELECT e.*,c.visitor_id,m.id AS message_id,m.visibility,m.body,m.sender_kind,m.public_seq AS message_public_seq
 FROM conversation_events e JOIN outbox_events o ON o.workspace_id=e.workspace_id AND o.id=e.id AND o.aggregate_id=e.conversation_id AND o.event_type=e.type
 JOIN conversations c ON c.id=e.conversation_id AND c.site_id=e.site_id AND c.workspace_id=e.workspace_id
 JOIN sites s ON s.id=c.site_id AND s.workspace_id=c.workspace_id AND s.state='active'
 JOIN visitors v ON v.id=c.visitor_id AND v.site_id=c.site_id AND v.workspace_id=c.workspace_id AND v.deleted_at IS NULL AND v.blocked_at IS NULL
 JOIN workspaces w ON w.id=e.workspace_id AND w.lifecycle='active'
 LEFT JOIN messages m ON m.conversation_id=c.id AND m.workspace_id=e.workspace_id AND m.seq=e.seq`;
function eventTypes(r: any): WebhookEventType[] {
  if (r?.schema_version !== 1 || r.public_seq === null) return [];
  if (
    r.type === "message.created" &&
    r.visibility === "public" &&
    r.message_id === r.payload?.message?.id &&
    r.sender_kind === r.payload?.message?.sender_kind &&
    r.message_public_seq === r.public_seq
  )
    return r.seq === "1" && r.public_seq === "1" && r.sender_kind === "visitor"
      ? ["conversation.created", "message.created"]
      : ["message.created"];
  if (r.type === "conversation.assigned") return ["conversation.assigned"];
  if (r.type === "conversation.handoff") return ["conversation.handoff"];
  if (
    r.type === "conversation.status_changed" &&
    r.payload?.status === "resolved"
  )
    return ["conversation.resolved"];
  return [];
}
function envelope(row: any, event: any, includeBody: boolean): WebhookEnvelope {
  const occurred = event.occurred_at.toISOString();
  const base = {
    event_id: event.id as string,
    schema_version: 1 as const,
    occurred_at: occurred,
  };
  const conversation_id = row.conversation_id as string;
  switch (event.event_type as WebhookEventType) {
    case "conversation.created":
      return {
        ...base,
        type: "conversation.created",
        data: { conversation_id, site_id: row.site_id, created_at: occurred },
      };
    case "message.created":
      return {
        ...base,
        type: "message.created",
        data: {
          conversation_id,
          message_id: row.message_id,
          sender_kind: row.sender_kind,
          created_at: occurred,
          ...(includeBody ? { body: row.body as string } : {}),
        },
      };
    case "conversation.assigned":
      return {
        ...base,
        type: "conversation.assigned",
        data: {
          conversation_id,
          assignee_membership_id:
            typeof row.payload.assignee_membership_id === "string" &&
            UUID.test(row.payload.assignee_membership_id)
              ? row.payload.assignee_membership_id
              : null,
        },
      };
    case "conversation.resolved":
      return {
        ...base,
        type: "conversation.resolved",
        data: { conversation_id, resolved_at: occurred },
      };
    case "conversation.handoff": {
      const reason = WEBHOOK_HANDOFF_REASONS.includes(row.payload.reason)
        ? (row.payload.reason as WebhookHandoffReason)
        : "OTHER";
      return {
        ...base,
        type: "conversation.handoff",
        data: { conversation_id, reason },
      };
    }
  }
  throw new DomainError(422, "INVALID_WEBHOOK");
}
export type WebhookClaim = {
  workspace_id: string;
  delivery_id: string;
  fence: number;
};
export class WebhooksService {
  private stopped = false;
  private ticking: Promise<void> | undefined;
  private tasks = new Set<Promise<void>>();
  private controllers = new Set<AbortController>();
  constructor(
    private pool: Pool,
    private port: WebhookPort,
    private config: { masterKey: string; publicUrl: string },
  ) {
    if (!/^[a-f\d]{64}$/i.test(config.masterKey))
      throw new Error("Invalid webhook encryption key");
  }
  private async validateNetwork(destination: string) {
    try {
      await this.port.validate(destination, AbortSignal.timeout(10000));
    } catch {
      throw new DomainError(422, "INVALID_WEBHOOK_DESTINATION");
    }
  }
  async create(actor: Member, input: WebhookInput) {
    fields(input, ["url", "event_types", "include_body"]);
    types(input.event_types);
    if (
      input.include_body !== undefined &&
      typeof input.include_body !== "boolean"
    )
      throw new DomainError(422, "INVALID_WEBHOOK");
    const destination = url(input.url);
    await memberTx(this.pool, actor, async (_tx, a) => requireRole(a, "admin"));
    await this.validateNetwork(destination);
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        requireRole(a, "admin");
        const count = (
          await tx.query(
            "SELECT count(*) AS n FROM webhook_endpoints WHERE deleted_at IS NULL",
          )
        ).rows[0].n;
        if (Number(count) >= 100) throw new DomainError(409, "WEBHOOK_LIMIT");
        const endpoint = randomUUID(),
          secret = `osc_wh_${randomBytes(32).toString("base64url")}`,
          sealed = sealIdentitySecret(
            secret,
            this.config.masterKey,
            aad(a.workspaceId, endpoint, 1),
          );
        const row = (
          await tx.query(
            "INSERT INTO webhook_endpoints(id,workspace_id,url,event_types,include_body,sealed_secret)VALUES($1,$2,$3,$4,$5,$6)RETURNING *",
            [
              endpoint,
              a.workspaceId,
              destination,
              input.event_types,
              input.include_body ?? false,
              sealed,
            ],
          )
        ).rows[0];
        await audit(tx, a, "webhook.created", endpoint);
        return { ...projection(row), secret };
      },
      true,
    );
  }
  async list(actor: Member): Promise<WebhookEndpoint[]> {
    return memberTx(this.pool, actor, async (tx, a) => {
      requireRole(a, "admin");
      return (
        await tx.query(
          "SELECT id,url,event_types,include_body,enabled,version,created_at,rotated_at,previous_expires_at FROM webhook_endpoints WHERE deleted_at IS NULL ORDER BY created_at,id LIMIT 100",
        )
      ).rows.map(projection);
    });
  }
  private async endpoint(tx: TenantTx, endpointId: string, expected: number) {
    const r = (
      await tx.query(
        "SELECT * FROM webhook_endpoints WHERE id=$1 AND deleted_at IS NULL FOR UPDATE",
        [endpointId],
      )
    ).rows[0];
    if (!r) throw new DomainError(404, "NOT_FOUND");
    if (r.version !== expected) throw new DomainError(409, "VERSION_CONFLICT");
    return r;
  }
  async update(actor: Member, endpointId: string, input: WebhookUpdateInput) {
    id(endpointId);
    fields(input, [
      "expected_version",
      "url",
      "event_types",
      "include_body",
      "enabled",
    ]);
    version(input.expected_version);
    if (input.event_types !== undefined) types(input.event_types);
    for (const k of ["include_body", "enabled"] as const)
      if (input[k] !== undefined && typeof input[k] !== "boolean")
        throw new DomainError(422, "INVALID_WEBHOOK");
    const destination = input.url !== undefined ? url(input.url) : undefined;
    if (destination) {
      await memberTx(this.pool, actor, async (tx, a) => {
        requireRole(a, "admin");
        await this.endpoint(tx, endpointId, input.expected_version);
      });
      await this.validateNetwork(destination);
    }
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        requireRole(a, "admin");
        await this.endpoint(tx, endpointId, input.expected_version);
        const row = (
          await tx.query(
            "UPDATE webhook_endpoints SET url=COALESCE($2,url),event_types=COALESCE($3,event_types),include_body=COALESCE($4,include_body),enabled=COALESCE($5,enabled),version=version+1 WHERE id=$1 RETURNING *",
            [
              endpointId,
              destination ?? null,
              input.event_types ?? null,
              input.include_body ?? null,
              input.enabled ?? null,
            ],
          )
        ).rows[0];
        await audit(tx, a, "webhook.updated", endpointId);
        return projection(row);
      },
      true,
    );
  }
  async remove(actor: Member, endpointId: string, expectedVersion: number) {
    id(endpointId);
    version(expectedVersion);
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        requireRole(a, "admin");
        await this.endpoint(tx, endpointId, expectedVersion);
        await tx.query(
          "UPDATE webhook_endpoints SET enabled=false,deleted_at=now(),version=version+1 WHERE id=$1",
          [endpointId],
        );
        await tx.query(
          "UPDATE webhook_deliveries SET state='suppressed',fence=fence+1,lease_until=NULL,finished_at=now() WHERE endpoint_id=$1 AND state IN('queued','running')",
          [endpointId],
        );
        await audit(tx, a, "webhook.removed", endpointId);
        return { id: endpointId };
      },
      true,
    );
  }
  async rotate(actor: Member, endpointId: string, expectedVersion: number) {
    id(endpointId);
    version(expectedVersion);
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        requireRole(a, "admin");
        const r = await this.endpoint(tx, endpointId, expectedVersion);
        if (
          r.previous_expires_at &&
          (
            await tx.query("SELECT $1::timestamptz>clock_timestamp() AS live", [
              r.previous_expires_at,
            ])
          ).rows[0].live
        )
          throw new DomainError(409, "ROTATION_IN_PROGRESS");
        const secret = `osc_wh_${randomBytes(32).toString("base64url")}`,
          sealed = sealIdentitySecret(
            secret,
            this.config.masterKey,
            aad(a.workspaceId, endpointId, r.secret_version + 1),
          );
        const row = (
          await tx.query(
            "UPDATE webhook_endpoints SET previous_sealed_secret=sealed_secret,previous_secret_version=secret_version,previous_expires_at=statement_timestamp()+interval'24 hours',sealed_secret=$2,secret_version=secret_version+1,version=version+1,rotated_at=statement_timestamp() WHERE id=$1 RETURNING *",
            [endpointId, sealed],
          )
        ).rows[0];
        await tx.query(
          "INSERT INTO audit_events(workspace_id,actor_ref,action,resource_id,safe_metadata)VALUES($1,$2,'webhook.rotated',$3,$4)",
          [
            a.workspaceId,
            JSON.stringify({
              user_id: a.userId,
              membership_id: a.membershipId,
            }),
            endpointId,
            JSON.stringify({
              endpoint_version: row.version,
              secret_version: row.secret_version,
            }),
          ],
        );
        return { ...projection(row), secret };
      },
      true,
    );
  }
  async deliveries(actor: Member, endpointId?: string) {
    if (endpointId) id(endpointId);
    return memberTx(this.pool, actor, async (tx, a) => {
      requireRole(a, "admin");
      return (
        await tx.query(
          "SELECT d.id,d.event_id,d.endpoint_id,e.event_type,d.state,d.attempts,d.manual_retries,d.due_at,d.last_error,d.created_at,d.finished_at FROM webhook_deliveries d JOIN webhook_events e ON e.id=d.event_id WHERE($1::uuid IS NULL OR d.endpoint_id=$1) ORDER BY d.created_at DESC,d.id LIMIT 100",
          [endpointId ?? null],
        )
      ).rows.map((r) => ({
        ...r,
        due_at: r.due_at.toISOString(),
        created_at: r.created_at.toISOString(),
        finished_at: r.finished_at?.toISOString() ?? null,
      }));
    });
  }
  async retry(actor: Member, deliveryId: string, key: string) {
    id(deliveryId);
    id(key);
    return memberTx(
      this.pool,
      actor,
      async (tx, a) => {
        requireRole(a, "admin");
        const r = (
          await tx.query(
            "SELECT * FROM webhook_deliveries WHERE id=$1 FOR UPDATE",
            [deliveryId],
          )
        ).rows[0];
        if (!r) throw new DomainError(404, "NOT_FOUND");
        if (
          (
            await tx.query(
              "SELECT 1 FROM webhook_retry_keys WHERE delivery_id=$1 AND key=$2",
              [deliveryId, key],
            )
          ).rows.length
        )
          return { id: deliveryId, event_id: r.event_id };
        if (r.state === "running" || r.state === "queued")
          throw new DomainError(409, "DELIVERY_IN_PROGRESS");
        if (r.state === "suppressed" || r.manual_retries >= 20)
          throw new DomainError(409, "RETRY_UNAVAILABLE");
        const ep = (
          await tx.query(
            "SELECT enabled,deleted_at FROM webhook_endpoints WHERE id=$1",
            [r.endpoint_id],
          )
        ).rows[0];
        if (!ep?.enabled || ep.deleted_at)
          throw new DomainError(409, "RETRY_UNAVAILABLE");
        await tx.query(
          "INSERT INTO webhook_retry_keys(workspace_id,delivery_id,key)VALUES($1,$2,$3)",
          [a.workspaceId, deliveryId, key],
        );
        await tx.query(
          "UPDATE webhook_deliveries SET state='queued',attempts=0,manual_retries=manual_retries+1,lease_until=NULL,fence=fence+1,due_at=clock_timestamp(),finished_at=NULL,last_error=NULL WHERE id=$1",
          [deliveryId],
        );
        await audit(tx, a, "webhook.retried", deliveryId);
        return { id: deliveryId, event_id: r.event_id };
      },
      true,
    );
  }
  private async materialize(workspace: string) {
    await withTenant(this.pool, workspace, async (tx) => {
      await tx.query(
        "UPDATE webhook_endpoints SET previous_sealed_secret=NULL,previous_secret_version=NULL,previous_expires_at=NULL WHERE previous_expires_at<=clock_timestamp()",
      );
      const rows = (
        await tx.query(
          canonicalSql +
            ` WHERE e.schema_version=1 AND e.public_seq IS NOT NULL
 AND(e.type<>'message.created' OR(m.visibility='public' AND m.id::text=e.payload->'message'->>'id' AND m.sender_kind=e.payload->'message'->>'sender_kind' AND m.public_seq=e.public_seq))
 AND EXISTS(SELECT 1 FROM webhook_endpoints p
 CROSS JOIN LATERAL(VALUES
 (CASE WHEN e.type='message.created' THEN 'message.created' WHEN e.type='conversation.status_changed' AND e.payload->>'status'='resolved' THEN 'conversation.resolved' WHEN e.type IN('conversation.assigned','conversation.handoff') THEN e.type END),
 (CASE WHEN e.type='message.created' AND e.seq=1 AND e.public_seq=1 AND m.sender_kind='visitor' THEN 'conversation.created' END)
 )mapped(event_type)
 WHERE p.workspace_id=e.workspace_id AND p.enabled AND p.deleted_at IS NULL AND p.created_at<=e.created_at AND mapped.event_type=ANY(p.event_types)
 AND NOT EXISTS(SELECT 1 FROM webhook_events x JOIN webhook_deliveries d ON d.workspace_id=x.workspace_id AND d.event_id=x.id WHERE x.canonical_event_id=e.id AND x.workspace_id=e.workspace_id AND x.event_type=mapped.event_type AND d.endpoint_id=p.id))
 ORDER BY e.created_at,e.id LIMIT 100`,
        )
      ).rows;
      for (const row of rows)
        for (const type of eventTypes(row)) {
          const event =
            (
              await tx.query(
                "INSERT INTO webhook_events(workspace_id,canonical_event_id,event_type,occurred_at)VALUES($1,$2,$3,$4)ON CONFLICT(workspace_id,canonical_event_id,event_type)DO NOTHING RETURNING id",
                [workspace, row.id, type, row.created_at],
              )
            ).rows[0] ??
            (
              await tx.query(
                "SELECT id FROM webhook_events WHERE canonical_event_id=$1 AND event_type=$2",
                [row.id, type],
              )
            ).rows[0];
          await tx.query(
            "INSERT INTO webhook_deliveries(workspace_id,event_id,endpoint_id,endpoint_version)SELECT $1,$2,p.id,p.version FROM webhook_endpoints p JOIN conversation_events e ON e.workspace_id=p.workspace_id AND e.id=$3 WHERE p.workspace_id=$1 AND p.enabled AND p.deleted_at IS NULL AND p.created_at<=e.created_at AND $4=ANY(p.event_types)ON CONFLICT(workspace_id,event_id,endpoint_id)DO NOTHING",
            [workspace, event.id, row.id, type],
          );
        }
    });
  }
  private async fenced(tx: TenantTx, c: WebhookClaim) {
    return (
      await tx.query("SELECT webhook_fence_current($1,$2) AS ok", [
        c.delivery_id,
        c.fence,
      ])
    ).rows[0].ok as boolean;
  }
  private async eligible(tx: TenantTx, c: WebhookClaim) {
    const d = (
      await tx.query(
        "SELECT d.*,e.canonical_event_id,e.event_type,e.occurred_at,p.url,p.include_body,p.event_types,p.version AS current_version,p.secret_version,p.sealed_secret,p.previous_sealed_secret,p.previous_secret_version,p.previous_expires_at,p.previous_expires_at>clock_timestamp() AS previous_live FROM webhook_deliveries d JOIN webhook_events e ON e.id=d.event_id JOIN webhook_endpoints p ON p.id=d.endpoint_id WHERE d.id=$1 AND p.enabled AND p.deleted_at IS NULL AND e.event_type=ANY(p.event_types)",
        [c.delivery_id],
      )
    ).rows[0];
    if (!d) return null;
    const canonical = (
      await tx.query(`${canonicalSql} WHERE e.id=$1`, [d.canonical_event_id])
    ).rows[0];
    if (
      !canonical ||
      !eventTypes(canonical).includes(d.event_type) ||
      canonical.created_at.getTime() !== d.occurred_at.getTime()
    )
      return null;
    return { delivery: d, canonical };
  }
  private async suppress(tx: TenantTx, c: WebhookClaim) {
    await tx.query(
      "UPDATE webhook_deliveries SET state='suppressed',lease_until=NULL,finished_at=clock_timestamp() WHERE id=$1",
      [c.delivery_id],
    );
    await tx.query(
      "UPDATE webhook_journal SET state='suppressed',finished_at=clock_timestamp() WHERE delivery_id=$1 AND state='started'",
      [c.delivery_id],
    );
  }
  private async process(c: WebhookClaim, blocked?: () => Promise<boolean>) {
    const controller = new AbortController();
    this.controllers.add(controller);
    const timer = setTimeout(() => controller.abort(), 10000);
    let result: WebhookResult = { status: "unknown", code: "TIMEOUT" };
    try {
      if (this.stopped || (blocked && (await blocked()))) return;
      const prepared = await withTenant(
        this.pool,
        c.workspace_id,
        async (tx) => {
          if (!(await this.fenced(tx, c))) return null;
          // A crashed physical send is unknown; journal it before the new fenced attempt.
          await tx.query(
            "UPDATE webhook_journal SET state='unknown',error_code='TIMEOUT',finished_at=clock_timestamp() WHERE delivery_id=$1 AND state='started'",
            [c.delivery_id],
          );
          const eligible = await this.eligible(tx, c);
          if (!eligible) {
            await this.suppress(tx, c);
            return null;
          }
          if (eligible.delivery.attempts >= 6) {
            await tx.query(
              "UPDATE webhook_deliveries SET state='dead',lease_until=NULL,finished_at=clock_timestamp() WHERE id=$1",
              [c.delivery_id],
            );
            return null;
          }
          return eligible;
        },
      );
      if (!prepared) return;
      try {
        await this.port.validate(prepared.delivery.url, controller.signal);
      } catch {
        result = {
          status: controller.signal.aborted ? "unknown" : "permanent",
          code: controller.signal.aborted ? "TIMEOUT" : "INVALID_DESTINATION",
        };
      }
      if (this.stopped || (blocked && (await blocked()))) return;
      const send = await withTenant(this.pool, c.workspace_id, async (tx) => {
        if (!(await this.fenced(tx, c))) return null;
        const next = await this.eligible(tx, c);
        if (!next) {
          await this.suppress(tx, c);
          return null;
        }
        if (
          next.delivery.current_version !== prepared.delivery.current_version
        ) {
          await tx.query(
            "UPDATE webhook_deliveries SET state='queued',lease_until=NULL,due_at=clock_timestamp() WHERE id=$1",
            [c.delivery_id],
          );
          return null;
        }
        const d = next.delivery;
        if (d.previous_sealed_secret && !d.previous_live)
          await tx.query(
            "UPDATE webhook_endpoints SET previous_sealed_secret=NULL,previous_secret_version=NULL,previous_expires_at=NULL WHERE id=$1",
            [d.endpoint_id],
          );
        const timestamp = Number(
          (
            await tx.query(
              "SELECT GREATEST(floor(extract(epoch from clock_timestamp()))::bigint,COALESCE((SELECT max(signature_timestamp)+1 FROM webhook_journal WHERE delivery_id=$1),0)) AS timestamp",
              [c.delivery_id],
            )
          ).rows[0].timestamp,
        );
        const body = Buffer.from(
          JSON.stringify(
            envelope(
              next.canonical,
              {
                id: d.event_id,
                event_type: d.event_type,
                occurred_at: d.occurred_at,
              },
              d.include_body,
            ),
          ),
        );
        const secret = openIdentitySecret(
          d.sealed_secret,
          this.config.masterKey,
          aad(c.workspace_id, d.endpoint_id, d.secret_version),
        );
        const old = d.previous_live
          ? openIdentitySecret(
              d.previous_sealed_secret,
              this.config.masterKey,
              aad(c.workspace_id, d.endpoint_id, d.previous_secret_version),
            )
          : undefined;
        const headers = signWebhook(body, secret, timestamp, old);
        await tx.query(
          "UPDATE webhook_deliveries SET attempts=attempts+1,endpoint_version=$2 WHERE id=$1",
          [c.delivery_id, d.current_version],
        );
        await tx.query(
          "INSERT INTO webhook_journal(workspace_id,delivery_id,event_id,fence,attempt,signature_timestamp,state)VALUES($1,$2,$3,$4,$5,$6,'started')",
          [
            c.workspace_id,
            c.delivery_id,
            d.event_id,
            c.fence,
            d.attempts + 1,
            timestamp,
          ],
        );
        return {
          url: d.url,
          body,
          headers,
          signal: controller.signal,
          preSend: async (): Promise<boolean> => {
            const paused =
              this.stopped ||
              controller.signal.aborted ||
              !!(blocked && (await blocked()));
            return withTenant(this.pool, c.workspace_id, async (finalTx) => {
              if (!(await this.fenced(finalTx, c))) {
                await finalTx.query(
                  "UPDATE webhook_journal SET state='suppressed',finished_at=clock_timestamp() WHERE delivery_id=$1 AND fence=$2 AND state='started'",
                  [c.delivery_id, c.fence],
                );
                return false;
              }
              const fresh = await this.eligible(finalTx, c);
              if (!fresh) {
                await this.suppress(finalTx, c);
                return false;
              }
              const freshBody = Buffer.from(
                JSON.stringify(
                  envelope(
                    fresh.canonical,
                    {
                      id: fresh.delivery.event_id,
                      event_type: fresh.delivery.event_type,
                      occurred_at: fresh.delivery.occurred_at,
                    },
                    fresh.delivery.include_body,
                  ),
                ),
              );
              if (
                paused ||
                fresh.delivery.current_version !== d.current_version ||
                fresh.delivery.include_body !== d.include_body ||
                fresh.delivery.previous_live !== d.previous_live ||
                !freshBody.equals(body)
              ) {
                await finalTx.query(
                  "UPDATE webhook_deliveries SET state='queued',attempts=GREATEST(attempts-1,0),lease_until=NULL,due_at=clock_timestamp() WHERE id=$1",
                  [c.delivery_id],
                );
                await finalTx.query(
                  "UPDATE webhook_journal SET state='suppressed',finished_at=clock_timestamp() WHERE delivery_id=$1 AND fence=$2 AND state='started'",
                  [c.delivery_id, c.fence],
                );
                return false;
              }
              return !controller.signal.aborted;
            });
          },
        };
      });
      if (!send) return;
      if (result.code !== "INVALID_DESTINATION" && !controller.signal.aborted) {
        result = await new Promise<WebhookResult>((resolve) => {
          const abort = () => resolve({ status: "unknown", code: "TIMEOUT" });
          controller.signal.addEventListener("abort", abort, { once: true });
          if (controller.signal.aborted) {
            abort();
            return;
          }
          this.port
            .post(send)
            .then(
              (value) => resolve(value),
              () => resolve({ status: "unknown", code: "TRANSPORT_FAILURE" }),
            )
            .finally(() =>
              controller.signal.removeEventListener("abort", abort),
            );
        });
      }
      if (result.status === "suppressed") return;
      if (
        result.status !== "sent" &&
        (!["permanent", "retry", "unknown"].includes(result.status) ||
          !CODES.includes(result.code))
      )
        result = { status: "unknown", code: "TRANSPORT_FAILURE" };
      const completion = result;
      await withTenant(this.pool, c.workspace_id, async (tx) => {
        if (!(await this.fenced(tx, c))) return;
        const d = (
          await tx.query(
            "SELECT attempts FROM webhook_deliveries WHERE id=$1",
            [c.delivery_id],
          )
        ).rows[0];
        const state =
          completion.status === "sent"
            ? "sent"
            : completion.status === "permanent" || d.attempts >= 6
              ? "dead"
              : "queued";
        const delay = state === "queued" ? RETRIES[d.attempts - 1]! : 0;
        await tx.query(
          "UPDATE webhook_deliveries SET state=$2,lease_until=NULL,last_error=$3,finished_at=clock_timestamp(),due_at=clock_timestamp()+$4*interval'1 second' WHERE id=$1",
          [
            c.delivery_id,
            state,
            completion.status === "sent" ? null : completion.code,
            delay,
          ],
        );
        await tx.query(
          "UPDATE webhook_journal SET state=$3,error_code=$4,finished_at=clock_timestamp() WHERE delivery_id=$1 AND fence=$2 AND state='started'",
          [
            c.delivery_id,
            c.fence,
            completion.status === "sent"
              ? "sent"
              : completion.status === "unknown"
                ? "unknown"
                : "failed",
            completion.status === "sent" ? null : completion.code,
          ],
        );
      });
    } finally {
      clearTimeout(timer);
      this.controllers.delete(controller);
    }
  }
  tick(
    jobs: Pick<Pool, "query">,
    blocked?: () => Promise<boolean>,
  ): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.ticking) return this.ticking;
    this.ticking = (async () => {
      if (blocked && (await blocked())) return;
      const workspaces = (
        await jobs.query("SELECT * FROM due_webhook_workspaces(100)")
      ).rows;
      for (const w of workspaces) {
        if (this.stopped || (blocked && (await blocked()))) return;
        await this.materialize(w.workspace_id);
      }
      const batch: Promise<void>[] = [];
      for (let i = 0; i < 2 && !this.stopped; i++) {
        if (blocked && (await blocked())) break;
        const claim = (
          await jobs.query("SELECT * FROM claim_webhook_delivery()")
        ).rows[0] as WebhookClaim | undefined;
        if (!claim) break;
        const task = this.process(claim, blocked);
        this.tasks.add(task);
        task.finally(() => this.tasks.delete(task)).catch(() => {});
        batch.push(task);
      }
      await Promise.all(batch);
    })().finally(() => {
      this.ticking = undefined;
    });
    return this.ticking;
  }
  async stop() {
    this.stopped = true;
    for (const c of this.controllers) c.abort();
    await this.ticking?.catch(() => {});
    await Promise.allSettled(this.tasks);
  }
}
