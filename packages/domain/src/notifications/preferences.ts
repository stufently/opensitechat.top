import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
} from "node:crypto";
import type { Pool } from "pg";
import {
  DomainError,
  requireRole,
  type Member,
} from "../../../contracts/src/common.js";
import { memberTx, audit } from "../workspaces/service.js";
import type { TenantTx } from "../../../db/src/tenant-transaction.js";
import type {
  NotificationEventType,
  PushDestination,
} from "../ports/notifications.js";
import { validateQuietHours, type QuietHours } from "./schedule.js";
export const NOTIFICATION_EVENTS: NotificationEventType[] = [
  "message.created",
  "conversation.handoff",
  "conversation.assigned",
  "sla.breached",
  "sla.escalated",
];
export type PreferencesOptions = {
  masterKey: string;
  capabilities: { email: boolean; push: boolean; telegram?: boolean };
  allowsPushEndpoint?: (endpoint: string) => boolean;
};
export type PreferencesPatch = {
  expected_version: number;
  channels?: { email: boolean; push: boolean; telegram?: boolean };
  event_types?: NotificationEventType[];
  quiet_hours?: QuietHours | null;
};
export function assertNotificationId(id: unknown) {
  if (
    typeof id !== "string" ||
    !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
  )
    throw new DomainError(404, "NOT_FOUND");
}
function only(input: unknown, keys: string[]) {
  if (
    !input ||
    typeof input !== "object" ||
    Array.isArray(input) ||
    Object.keys(input).some((k) => !keys.includes(k))
  )
    throw new DomainError(422, "INVALID_PREFERENCES");
}
function aad(row: {
  workspace_id: string;
  membership_id: string;
  auth_session_id: string;
}) {
  return JSON.stringify([
    row.workspace_id,
    row.membership_id,
    row.auth_session_id,
  ]);
}
function sealPush(
  value: PushDestination,
  key: string,
  row: Parameters<typeof aad>[0],
) {
  const nonce = randomBytes(12),
    cipher = createCipheriv(
      "aes-256-gcm",
      createHash("sha256").update(key).digest(),
      nonce,
    );
  cipher.setAAD(Buffer.from(aad(row)));
  return Buffer.concat([
    nonce,
    cipher.update(JSON.stringify(value)),
    cipher.final(),
    cipher.getAuthTag(),
  ]).toString("base64");
}
export function decryptPushDestination(
  row: {
    workspace_id: string;
    membership_id: string;
    auth_session_id: string;
    sealed: string;
  },
  key: string,
): PushDestination {
  const bytes = Buffer.from(row.sealed, "base64"),
    decipher = createDecipheriv(
      "aes-256-gcm",
      createHash("sha256").update(key).digest(),
      bytes.subarray(0, 12),
    );
  decipher.setAAD(Buffer.from(aad(row)));
  decipher.setAuthTag(bytes.subarray(-16));
  return JSON.parse(
    Buffer.concat([
      decipher.update(bytes.subarray(12, -16)),
      decipher.final(),
    ]).toString(),
  );
}
export async function ensurePreferences(tx: TenantTx, membershipId: string) {
  await tx.query(
    "INSERT INTO notification_preferences(workspace_id,membership_id)VALUES($1,$2)ON CONFLICT(membership_id)DO NOTHING",
    [tx.workspaceId, membershipId],
  );
  return (
    await tx.query(
      "SELECT *FROM notification_preferences WHERE membership_id=$1",
      [membershipId],
    )
  ).rows[0];
}
function safeSubscription(row: any) {
  return {
    id: row.id as string,
    created_at: row.created_at as Date,
    revoked_at: row.revoked_at as Date | null,
  };
}
function presence(row: any) {
  return {
    available: row.available as boolean,
    last_seen_at: row.last_seen_at as Date | null,
    online: !!row.online,
  };
}
export class PreferencesService {
  constructor(
    private pool: Pool,
    private options: PreferencesOptions,
  ) {}
  private async view(tx: TenantTx, memberId: string) {
    const p = await ensurePreferences(tx, memberId),
      m = (
        await tx.query(
          "SELECT available,last_seen_at,available AND last_seen_at>clock_timestamp()-interval'60 seconds'AS online FROM memberships WHERE id=$1",
          [memberId],
        )
      ).rows[0];
    return {
      version: p.version as number,
      channels: {
        email: p.email_enabled as boolean,
        push: p.push_enabled as boolean,
        ...(this.options.capabilities.telegram === undefined
          ? {}
          : { telegram: p.telegram_enabled as boolean }),
      },
      event_types: p.event_types as NotificationEventType[],
      quiet_hours: p.quiet_hours as QuietHours | null,
      capabilities: this.options.capabilities,
      presence: presence(m),
    };
  }
  get(actor: Member) {
    return memberTx(this.pool, actor, (tx) =>
      this.view(tx, actor.membershipId),
    );
  }
  async update(actor: Member, patch: PreferencesPatch) {
    only(patch, ["expected_version", "channels", "event_types", "quiet_hours"]);
    if (!Number.isInteger(patch.expected_version) || patch.expected_version < 1)
      throw new DomainError(422, "INVALID_PREFERENCES");
    if (patch.channels !== undefined) {
      only(patch.channels, ["email", "push", "telegram"]);
      if (
        typeof patch.channels.email !== "boolean" ||
        typeof patch.channels.push !== "boolean" ||
        (patch.channels.telegram !== undefined &&
          typeof patch.channels.telegram !== "boolean")
      )
        throw new DomainError(422, "INVALID_PREFERENCES");
      for (const c of ["email", "push", "telegram"] as const)
        if (patch.channels[c] && !this.options.capabilities[c])
          throw new DomainError(503, "CHANNEL_UNAVAILABLE", { channel: c });
    }
    if (
      patch.event_types !== undefined &&
      (!Array.isArray(patch.event_types) ||
        patch.event_types.length > NOTIFICATION_EVENTS.length ||
        new Set(patch.event_types).size !== patch.event_types.length ||
        patch.event_types.some((t) => !NOTIFICATION_EVENTS.includes(t)))
    )
      throw new DomainError(422, "INVALID_PREFERENCES");
    const quiet =
      patch.quiet_hours === undefined
        ? undefined
        : validateQuietHours(patch.quiet_hours);
    return memberTx(this.pool, actor, async (tx, current) => {
      await ensurePreferences(tx, current.membershipId);
      const prior = (
        await tx.query(
          "SELECT *FROM notification_preferences WHERE membership_id=$1 FOR UPDATE",
          [current.membershipId],
        )
      ).rows[0];
      if (prior.version !== patch.expected_version)
        throw new DomainError(409, "VERSION_CONFLICT", {
          current_version: prior.version,
        });
      await tx.query(
        "UPDATE notification_preferences SET version=version+1,email_enabled=$2,push_enabled=$3,event_types=$4,quiet_hours=$5,telegram_enabled=$6,updated_at=now()WHERE membership_id=$1",
        [
          current.membershipId,
          patch.channels?.email ?? prior.email_enabled,
          patch.channels?.push ?? prior.push_enabled,
          patch.event_types ?? prior.event_types,
          quiet === undefined ? prior.quiet_hours : quiet,
          patch.channels?.telegram ?? prior.telegram_enabled,
        ],
      );
      await audit(
        tx,
        current,
        "notification.preferences_updated",
        current.membershipId,
      );
      return this.view(tx, current.membershipId);
    });
  }
  async presence(actor: Member, input: { available?: boolean }) {
    only(input, ["available"]);
    if (input.available !== undefined && typeof input.available !== "boolean")
      throw new DomainError(422, "INVALID_PREFERENCES");
    return memberTx(this.pool, actor, async (tx) =>
      presence(
        (
          await tx.query(
            "UPDATE memberships SET last_seen_at=clock_timestamp(),available=COALESCE($2,available)WHERE id=$1 RETURNING available,last_seen_at,available AS online",
            [actor.membershipId, input.available ?? null],
          )
        ).rows[0],
      ),
    );
  }
  private async session(tx: TenantTx, memberId: string, id: string) {
    if (
      typeof id !== "string" ||
      !id ||
      id.length > 256 ||
      !(
        await tx.query("SELECT notification_session_current($1,$2)AS ok", [
          memberId,
          id,
        ])
      ).rows[0].ok
    )
      throw new DomainError(404, "NOT_FOUND");
  }
  subscriptions(actor: Member, authSessionId: string) {
    return memberTx(this.pool, actor, async (tx) => {
      await this.session(tx, actor.membershipId, authSessionId);
      return (
        await tx.query(
          "SELECT id,created_at,revoked_at FROM push_subscriptions WHERE membership_id=$1 AND auth_session_id=$2 ORDER BY created_at,id",
          [actor.membershipId, authSessionId],
        )
      ).rows.map(safeSubscription);
    });
  }
  async subscribe(
    actor: Member,
    authSessionId: string,
    input: PushDestination,
  ) {
    if (!this.options.capabilities.push)
      throw new DomainError(503, "CHANNEL_UNAVAILABLE", { channel: "push" });
    only(input, ["endpoint", "keys"]);
    only(input.keys, ["p256dh", "auth"]);
    if (
      typeof input.endpoint !== "string" ||
      input.endpoint.length > 2048 ||
      !this.options.allowsPushEndpoint?.(input.endpoint)
    )
      throw new DomainError(422, "INVALID_DESTINATION");
    for (const [key, length] of [
      ["p256dh", 65],
      ["auth", 16],
    ] as const) {
      const value = input.keys[key];
      if (
        typeof value !== "string" ||
        !/^[A-Za-z0-9_-]+={0,2}$/.test(value) ||
        Buffer.from(value, "base64url").length !== length
      )
        throw new DomainError(422, "INVALID_DESTINATION");
    }
    return memberTx(this.pool, actor, async (tx) => {
      await this.session(tx, actor.membershipId, authSessionId);
      const scope = {
        workspace_id: actor.workspaceId,
        membership_id: actor.membershipId,
        auth_session_id: authSessionId,
      };
      const row = (
        await tx.query(
          "INSERT INTO push_subscriptions(workspace_id,membership_id,auth_session_id,endpoint_hash,sealed)VALUES($1,$2,$3,$4,$5)ON CONFLICT(workspace_id,membership_id,auth_session_id,endpoint_hash)DO UPDATE SET sealed=EXCLUDED.sealed,revoked_at=NULL RETURNING id,created_at,revoked_at",
          [
            actor.workspaceId,
            actor.membershipId,
            authSessionId,
            createHash("sha256").update(input.endpoint).digest("hex"),
            sealPush(input, this.options.masterKey, scope),
          ],
        )
      ).rows[0];
      return safeSubscription(row);
    });
  }
  async revokeSubscription(actor: Member, id: string) {
    assertNotificationId(id);
    return memberTx(this.pool, actor, async (tx) => {
      const row = (
        await tx.query(
          "UPDATE push_subscriptions SET revoked_at=COALESCE(revoked_at,now())WHERE id=$1 AND membership_id=$2 RETURNING id,created_at,revoked_at",
          [id, actor.membershipId],
        )
      ).rows[0];
      if (!row) throw new DomainError(404, "NOT_FOUND");
      return safeSubscription(row);
    });
  }
  revokeSession(actor: Member, authSessionId: string) {
    return memberTx(this.pool, actor, async (tx) => {
      await this.session(tx, actor.membershipId, authSessionId);
      await tx.query(
        "UPDATE push_subscriptions SET revoked_at=COALESCE(revoked_at,now())WHERE membership_id=$1 AND auth_session_id=$2",
        [actor.membershipId, authSessionId],
      );
      return { revoked: true };
    });
  }
  async deliveryLog(
    actor: Member,
    input: { limit?: number; before_id?: string } = {},
  ) {
    const limit = input.limit ?? 50;
    if (!Number.isInteger(limit) || limit < 1 || limit > 100)
      throw new DomainError(422, "INVALID_LIMIT");
    if (input.before_id) assertNotificationId(input.before_id);
    return memberTx(this.pool, actor, async (tx, current) => {
      requireRole(current, "admin");
      let before: any;
      if (input.before_id) {
        before = (
          await tx.query(
            "SELECT created_at,id FROM notification_deliveries WHERE id=$1",
            [input.before_id],
          )
        ).rows[0];
        if (!before) throw new DomainError(404, "NOT_FOUND");
      }
      const rows = (
        await tx.query(
          "SELECT id,event_id,conversation_id,site_id,membership_id,channel,event_type,state,attempts,manual_retries,last_error,created_at,finished_at FROM notification_deliveries WHERE($2::timestamptz IS NULL OR(created_at,id)<($2,$3::uuid))ORDER BY created_at DESC,id DESC LIMIT $1",
          [limit + 1, before?.created_at ?? null, before?.id ?? null],
        )
      ).rows;
      return {
        items: rows.slice(0, limit),
        next_before_id:
          rows.length > limit ? (rows[limit - 1].id as string) : null,
      };
    });
  }
  async retry(actor: Member, id: string) {
    assertNotificationId(id);
    return memberTx(this.pool, actor, async (tx, current) => {
      requireRole(current, "admin");
      const row = (
        await tx.query(
          "SELECT *FROM notification_deliveries WHERE id=$1 FOR UPDATE",
          [id],
        )
      ).rows[0];
      if (!row) throw new DomainError(404, "NOT_FOUND");
      if (row.state !== "dead") throw new DomainError(409, "NOT_RETRYABLE");
      await tx.query(
        "UPDATE notification_deliveries SET state='queued',due_at=clock_timestamp(),attempts=0,manual_retries=manual_retries+1,last_error=NULL,finished_at=NULL WHERE id=$1",
        [id],
      );
      await audit(tx, current, "notification.manual_retry", id);
      return { id, state: "queued" as const };
    });
  }
}
