import type { Pool } from "pg";
import type { TenantTx } from "../../../db/src/tenant-transaction.js";
import type {
  NotificationPort,
  NotificationResult,
  NotificationMetadata,
  NotificationEventType,
  NotificationErrorCode,
  PushDestination,
} from "../ports/notifications.js";
import { NOTIFICATION_EVENTS, decryptPushDestination } from "./preferences.js";
import { decryptTelegramDestination } from "../integrations/telegram.js";
import { quietUntil } from "./schedule.js";
// Each worker transaction owns its client/error listener and has a PG17 total bound.
async function withTenant<T>(
  pool: Pool,
  workspaceId: string,
  fn: (tx: TenantTx) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let connectionError: Error | undefined,
    discard = false;
  const onError = (error: Error) => {
    connectionError = error;
  };
  client.on("error", onError);
  try {
    await client.query("BEGIN");
    await client.query(
      "SELECT set_config('app.workspace_id',$1,true),set_config('statement_timeout','5000',true),set_config('idle_in_transaction_session_timeout','5000',true),set_config('transaction_timeout','5000',true)",
      [workspaceId],
    );
    const result = await fn(Object.assign(client, { workspaceId }));
    if (connectionError) throw connectionError;
    await client.query("COMMIT");
    return result;
  } catch (error) {
    await client.query("ROLLBACK").catch(() => {
      discard = true;
    });
    throw error;
  } finally {
    client.release(discard || !!connectionError);
    client.removeListener("error", onError);
  }
}
export type NotificationClaim = {
  workspace_id: string;
  job_id: string;
  fence: number;
};
export type NotificationOutboxEvent = {
  id: string;
  event_type: string;
  aggregate_id: string;
  payload?: unknown;
};
const RETRIES = [60, 300, 1800, 7200, 43200];
const SAFE_CODES: NotificationErrorCode[] = [
  "UNAVAILABLE",
  "TIMEOUT",
  "REJECTED",
  "INVALID_DESTINATION",
  "TRANSPORT_FAILURE",
];
const canonicalSql = `SELECT c.id,c.site_id,c.visitor_id,c.assignee_id,c.handling_mode,c.status,ce.type,ce.public_seq,ce.created_at,ce.payload->>'originating_membership_id' AS origin,m.sender_kind,m.visibility,x.state AS sla_state,x.breached_at,x.escalated_at
 FROM conversation_events ce JOIN conversations c ON c.id=ce.conversation_id AND c.site_id=ce.site_id
 JOIN sites s ON s.id=c.site_id AND s.state='active' JOIN visitors v ON v.id=c.visitor_id AND v.site_id=c.site_id AND v.deleted_at IS NULL AND v.blocked_at IS NULL
 JOIN workspaces w ON w.id=c.workspace_id AND w.lifecycle='active'
 LEFT JOIN messages m ON m.conversation_id=c.id AND m.seq=ce.seq
 LEFT JOIN service_cycles x ON x.conversation_id=c.id AND x.id::text=ce.payload->>'cycle_id' AND x.cycle_no::text=ce.payload->>'cycle_no'
 WHERE ce.id=$1 AND c.id=$2 AND c.status IN('open','pending')`;
function validEvent(row: any, type: string) {
  if (type === "sla.breached" || type === "sla.escalated") {
    const occurred =
      type === "sla.breached" ? row?.breached_at : row?.escalated_at;
    return (
      !!row &&
      row.type === type &&
      row.public_seq === null &&
      row.sla_state === "pending" &&
      !!occurred &&
      new Date(occurred).getTime() === new Date(row.created_at).getTime()
    );
  }
  return (
    row &&
    row.type === type &&
    row.public_seq !== null &&
    NOTIFICATION_EVENTS.includes(type as NotificationEventType) &&
    (type !== "message.created" ||
      (row.sender_kind === "visitor" && row.visibility === "public"))
  );
}
export class NotificationService {
  private stopped = false;
  private ticking: Promise<void> | undefined;
  private tasks = new Map<
    string,
    { controller: AbortController; promise: Promise<void> }
  >();
  constructor(
    private pool: Pool,
    private port: NotificationPort,
    private options: { masterKey: string; publicUrl: string },
  ) {}
  async schedule(tx: TenantTx, event: NotificationOutboxEvent) {
    if (
      !NOTIFICATION_EVENTS.includes(event.event_type as NotificationEventType)
    )
      return;
    const actual = (
      await tx.query(
        "SELECT id,event_type,aggregate_id FROM outbox_events WHERE id=$1",
        [event.id],
      )
    ).rows[0];
    if (
      !actual ||
      actual.event_type !== event.event_type ||
      actual.aggregate_id !== event.aggregate_id
    )
      return;
    const row = (await tx.query(canonicalSql, [actual.id, actual.aggregate_id]))
      .rows[0];
    if (!validEvent(row, actual.event_type)) return;
    const members = (
      await tx.query(
        `SELECT m.id,p.email_enabled,p.push_enabled,p.telegram_enabled FROM memberships m JOIN notification_preferences p ON p.membership_id=m.id
   WHERE m.state='active'AND $1=ANY(p.event_types)AND m.id IS DISTINCT FROM $2::uuid AND(CASE WHEN $1 IN('sla.breached','sla.escalated') THEN m.role IN('owner','admin') ELSE(m.id=$3::uuid OR($3::uuid IS NULL AND $4='human_queue')) END)`,
        [
          actual.event_type,
          row.origin ?? null,
          row.assignee_id,
          row.handling_mode,
        ],
      )
    ).rows;
    for (const m of members)
      for (const channel of ["email", "push"] as const)
        if (m[`${channel}_enabled`])
          await tx.query(
            `INSERT INTO notification_deliveries(workspace_id,event_id,conversation_id,site_id,membership_id,channel,event_type)VALUES($1,$2,$3,$4,$5,$6,$7)ON CONFLICT DO NOTHING`,
            [
              tx.workspaceId,
              actual.id,
              row.id,
              row.site_id,
              m.id,
              channel,
              actual.event_type,
            ],
          );
    const telegram = (
      await tx.query(
        `SELECT t.*,m.role FROM telegram_connections t JOIN memberships m ON m.id=t.membership_id JOIN notification_preferences p ON p.membership_id=m.id
      WHERE t.revoked_at IS NULL AND m.state='active' AND p.telegram_enabled AND $1=ANY(p.event_types) AND m.id IS DISTINCT FROM $2::uuid
      AND ((t.kind='group' AND m.role IN('owner','admin')) OR (t.kind='private' AND (CASE WHEN $1 IN('sla.breached','sla.escalated') THEN m.role IN('owner','admin') ELSE (m.id=$3::uuid OR($3::uuid IS NULL AND $4='human_queue')) END)))`,
        [
          actual.event_type,
          row.origin ?? null,
          row.assignee_id,
          row.handling_mode,
        ],
      )
    ).rows;
    for (const destination of telegram)
      await tx.query(
        `INSERT INTO notification_deliveries(workspace_id,event_id,conversation_id,site_id,membership_id,channel,event_type,telegram_connection_id,telegram_destination_hash)VALUES($1,$2,$3,$4,$5,'telegram',$6,$7,$8)ON CONFLICT DO NOTHING`,
        [
          tx.workspaceId,
          actual.id,
          row.id,
          row.site_id,
          destination.membership_id,
          actual.event_type,
          destination.id,
          destination.destination_hash,
        ],
      );
  }
  private async fenced(tx: TenantTx, c: NotificationClaim) {
    return (
      await tx.query("SELECT notification_fence_current($1,$2)AS ok", [
        c.job_id,
        c.fence,
      ])
    ).rows[0].ok as boolean;
  }
  private async eligible(tx: TenantTx, job: any) {
    const row = (
      await tx.query(canonicalSql, [job.event_id, job.conversation_id])
    ).rows[0];
    const telegram =
      job.channel === "telegram"
        ? (
            await tx.query(
              "SELECT * FROM telegram_connections WHERE id=$1 AND membership_id=$2 AND destination_hash=$3 AND revoked_at IS NULL",
              [
                job.telegram_connection_id,
                job.membership_id,
                job.telegram_destination_hash,
              ],
            )
          ).rows[0]
        : null;
    if (
      (job.channel === "telegram" && !telegram) ||
      !validEvent(row, job.event_type) ||
      row.site_id !== job.site_id ||
      row.origin === job.membership_id ||
      (!job.event_type.startsWith("sla.") &&
        telegram?.kind !== "group" &&
        !(
          row.assignee_id === job.membership_id ||
          (row.assignee_id === null && row.handling_mode === "human_queue")
        ))
    )
      return null;
    const m = (
      await tx.query(
        `SELECT m.role,m.available,m.last_seen_at,p.version,p.event_types,p.email_enabled,p.push_enabled,p.telegram_enabled,p.quiet_hours,
   m.available AND m.last_seen_at>clock_timestamp()-interval'60 seconds'AS online FROM memberships m JOIN notification_preferences p ON p.membership_id=m.id WHERE m.id=$1 AND m.state='active'`,
        [job.membership_id],
      )
    ).rows[0];
    if (
      !m?.[`${job.channel}_enabled`] ||
      !this.port.capabilities[job.channel as "email" | "push" | "telegram"] ||
      !m.event_types.includes(job.event_type) ||
      ((job.event_type.startsWith("sla.") || telegram?.kind === "group") &&
        !["owner", "admin"].includes(m.role)) ||
      (job.event_type === "message.created" && m.online)
    )
      return null;
    return m;
  }
  private async suppress(tx: TenantTx, c: NotificationClaim) {
    await tx.query(
      "UPDATE notification_deliveries SET state='suppressed',finished_at=clock_timestamp()WHERE id=$1",
      [c.job_id],
    );
  }
  private async prepare(c: NotificationClaim) {
    return withTenant(this.pool, c.workspace_id, async (tx) => {
      if (!(await this.fenced(tx, c))) return null;
      const job = (
        await tx.query(
          "SELECT *FROM notification_deliveries WHERE id=$1 FOR UPDATE",
          [c.job_id],
        )
      ).rows[0];
      if (!job || !["queued", "running"].includes(job.state)) return null;
      if (
        (
          await tx.query(
            "SELECT id FROM notification_journal WHERE job_id=$1 AND fence=$2",
            [c.job_id, c.fence],
          )
        ).rowCount
      )
        return null;
      await tx.query(
        "UPDATE notification_journal SET state='unknown',error_code='TRANSPORT_FAILURE',finished_at=clock_timestamp()WHERE job_id=$1 AND state='started'",
        [c.job_id],
      );
      const p = await this.eligible(tx, job);
      if (!p) {
        await this.suppress(tx, c);
        return null;
      }
      const quiet = quietUntil(new Date().toISOString(), p.quiet_hours);
      if (quiet) {
        await tx.query(
          "UPDATE notification_deliveries SET state='queued',due_at=$2 WHERE id=$1",
          [c.job_id, quiet.toString()],
        );
        return null;
      }
      if (job.attempts >= 6) {
        await tx.query(
          "UPDATE notification_deliveries SET state='dead',finished_at=clock_timestamp()WHERE id=$1",
          [c.job_id],
        );
        return null;
      }
      let destinations: any[];
      if (job.channel === "email") {
        const email = (
          await tx.query("SELECT notification_member_email($1)AS email", [
            job.membership_id,
          ])
        ).rows[0].email;
        destinations = email ? [{ destination: email }] : [];
      } else if (job.channel === "telegram")
        destinations = (
          await tx.query(
            "SELECT * FROM telegram_connections WHERE id=$1 AND membership_id=$2 AND revoked_at IS NULL",
            [job.telegram_connection_id, job.membership_id],
          )
        ).rows;
      else
        destinations = (
          await tx.query(
            `SELECT *FROM push_subscriptions WHERE membership_id=$1 AND revoked_at IS NULL AND notification_session_current(membership_id,auth_session_id)ORDER BY created_at,id`,
            [job.membership_id],
          )
        ).rows;
      if (!destinations.length) {
        await this.suppress(tx, c);
        return null;
      }
      await tx.query(
        "UPDATE notification_deliveries SET state='running',attempts=attempts+1 WHERE id=$1",
        [c.job_id],
      );
      await tx.query(
        "INSERT INTO notification_journal(workspace_id,job_id,event_id,fence,attempt,state)VALUES($1,$2,$3,$4,$5,'started')",
        [c.workspace_id, c.job_id, job.event_id, c.fence, job.attempts + 1],
      );
      return {
        job: { ...job, attempts: job.attempts + 1 },
        version: p.version,
        destinations,
      };
    });
  }
  private async current(
    c: NotificationClaim,
    prepared: NonNullable<Awaited<ReturnType<NotificationService["prepare"]>>>,
    subscription?: any,
  ) {
    return withTenant(this.pool, c.workspace_id, async (tx) => {
      if (!(await this.fenced(tx, c))) return false;
      const job = (
        await tx.query("SELECT *FROM notification_deliveries WHERE id=$1", [
          c.job_id,
        ])
      ).rows[0];
      if (job?.state !== "running") return false;
      const p = await this.eligible(tx, job);
      if (
        !p ||
        p.version !== prepared.version ||
        quietUntil(new Date().toISOString(), p.quiet_hours)
      )
        return false;
      if (job.channel === "email") {
        const email = (
          await tx.query("SELECT notification_member_email($1)AS email", [
            job.membership_id,
          ])
        ).rows[0].email;
        if (!email) return false;
        prepared.destinations[0].destination = email;
      }
      if (job.channel === "telegram")
        return !!(
          await tx.query(
            "SELECT id FROM telegram_connections WHERE id=$1 AND membership_id=$2 AND sealed=$3 AND destination_hash=$4 AND revoked_at IS NULL",
            [
              prepared.destinations[0].id,
              job.membership_id,
              prepared.destinations[0].sealed,
              job.telegram_destination_hash,
            ],
          )
        ).rowCount;
      if (subscription)
        return !!(
          await tx.query(
            "SELECT id FROM push_subscriptions WHERE id=$1 AND membership_id=$2 AND sealed=$3 AND revoked_at IS NULL AND notification_session_current(membership_id,auth_session_id)",
            [subscription.id, job.membership_id, subscription.sealed],
          )
        ).rowCount;
      return true;
    });
  }
  private normalize(value: NotificationResult): NotificationResult {
    if (value?.status === "sent") return { status: "sent" };
    if (
      value &&
      ["transient", "permanent", "unknown"].includes(value.status) &&
      "code" in value &&
      SAFE_CODES.includes(value.code)
    )
      return { status: value.status, code: value.code };
    return { status: "unknown", code: "TRANSPORT_FAILURE" };
  }
  private async run(c: NotificationClaim, controller: AbortController) {
    const prepared = await this.prepare(c);
    if (!prepared) return;
    let stale = false,
      heartbeatBusy = false;
    let heartbeatPromise: Promise<void> | undefined;
    const heartbeat = setInterval(() => {
      if (heartbeatBusy) return;
      heartbeatBusy = true;
      heartbeatPromise = withTenant(
        this.pool,
        c.workspace_id,
        async (tx) =>
          (
            await tx.query("SELECT heartbeat_notification_job($1,$2)AS ok", [
              c.job_id,
              c.fence,
            ])
          ).rows[0].ok,
      )
        .then(async (ok) => {
          if (!ok || !(await this.current(c, prepared))) {
            stale = true;
            controller.abort();
          }
        })
        .catch(() => {
          stale = true;
          controller.abort();
        })
        .finally(() => {
          heartbeatBusy = false;
        });
    }, 5000);
    heartbeat.unref();
    const dashboard = new URL("/inbox", this.options.publicUrl);
    dashboard.searchParams.set("workspace_id", c.workspace_id);
    dashboard.searchParams.set("conversation_id", prepared.job.conversation_id);
    const metadata: NotificationMetadata = {
      event_id: prepared.job.event_id,
      type: prepared.job.event_type,
      conversation_id: prepared.job.conversation_id,
      site_id: prepared.job.site_id,
      dashboard_url: dashboard.href,
    };
    let result: NotificationResult = {
      status: "unknown",
      code: "TRANSPORT_FAILURE",
    };
    const milliseconds = prepared.job.channel === "email" ? 20000 : 10000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const domainIO = new Set<Promise<unknown>>();
    const own = <T>(promise: Promise<T>) => {
      domainIO.add(promise);
      return promise;
    };
    let closing = false,
      failedDomainIO: PromiseRejectedResult | undefined;
    const successfulPush: any[] = [];
    let invalidDevice: NotificationResult | undefined;
    let abortListener: (() => void) | undefined;
    try {
      const aborted = new Promise<NotificationResult>((resolve) => {
        abortListener = () =>
          resolve({
            status: prepared.job.channel === "email" ? "unknown" : "transient",
            code: "UNAVAILABLE",
          });
        controller.signal.addEventListener("abort", abortListener, {
          once: true,
        });
        if (controller.signal.aborted) abortListener();
      });
      const timeout = new Promise<NotificationResult>((resolve) => {
        timer = setTimeout(() => {
          resolve({
            status: prepared.job.channel === "email" ? "unknown" : "transient",
            code: "TIMEOUT",
          });
          controller.abort();
        }, milliseconds);
        timer.unref();
      });
      const send = async (): Promise<NotificationResult> => {
        for (const destination of prepared.destinations) {
          if (controller.signal.aborted)
            return { status: "unknown", code: "UNAVAILABLE" };
          const current = own(
            this.current(
              c,
              prepared,
              prepared.job.channel === "push" ? destination : undefined,
            ),
          );
          if (!(await current)) {
            stale = true;
            return { status: "permanent", code: "INVALID_DESTINATION" };
          }
          if (controller.signal.aborted)
            return { status: "unknown", code: "UNAVAILABLE" };
          let response: NotificationResult;
          if (prepared.job.channel === "email")
            response = await this.port.email(
              { ...metadata, destination: destination.destination },
              controller.signal,
            );
          else if (prepared.job.channel === "telegram") {
            let chatId: string | undefined;
            try {
              chatId = decryptTelegramDestination(
                destination,
                this.options.masterKey,
              );
            } catch {
              /* Invalid sealed destination is permanent. */
            }
            response =
              chatId && this.port.telegram
                ? await this.port.telegram(
                    {
                      event_id: metadata.event_id,
                      type: metadata.type,
                      dashboard_url: metadata.dashboard_url,
                      destination: chatId,
                      preSend: async () => {
                        if (
                          closing ||
                          this.stopped ||
                          controller.signal.aborted
                        )
                          return false;
                        const allowed = await own(this.current(c, prepared));
                        return (
                          allowed &&
                          !closing &&
                          !this.stopped &&
                          !controller.signal.aborted
                        );
                      },
                    },
                    controller.signal,
                  )
                : { status: "permanent", code: "INVALID_DESTINATION" };
          } else {
            let subscription: PushDestination | undefined;
            try {
              subscription = decryptPushDestination(
                destination,
                this.options.masterKey,
              );
            } catch {
              /* Corrupt or obsolete private destination is device-specific. */
            }
            if (
              !subscription ||
              !this.port.allowsPushEndpoint(subscription.endpoint)
            )
              response = { status: "permanent", code: "INVALID_DESTINATION" };
            else
              response = await this.port.push(
                { ...metadata, subscription },
                controller.signal,
              );
          }
          if (controller.signal.aborted)
            return { status: "unknown", code: "UNAVAILABLE" };
          const normalized = this.normalize(response);
          if (
            prepared.job.channel === "push" &&
            normalized.status === "permanent" &&
            normalized.code === "INVALID_DESTINATION"
          ) {
            const revoke = own(
              withTenant(this.pool, c.workspace_id, async (tx) => {
                if (await this.fenced(tx, c))
                  await tx.query(
                    "UPDATE push_subscriptions SET revoked_at=COALESCE(revoked_at,clock_timestamp())WHERE id=$1 AND membership_id=$2 AND sealed=$3",
                    [
                      destination.id,
                      prepared.job.membership_id,
                      destination.sealed,
                    ],
                  );
              }),
            );
            await revoke;
            invalidDevice = normalized;
            continue;
          }
          if (normalized.status !== "sent") return normalized;
          if (prepared.job.channel === "push") successfulPush.push(destination);
        }
        return prepared.job.channel !== "push" || successfulPush.length
          ? { status: "sent" }
          : (invalidDevice ?? {
              status: "permanent",
              code: "INVALID_DESTINATION",
            });
      };
      result = await Promise.race([
        send().catch(
          () =>
            ({
              status: "unknown",
              code: "TRANSPORT_FAILURE",
            }) as NotificationResult,
        ),
        timeout,
        aborted,
      ]);
    } finally {
      closing = true;
      if (timer) clearTimeout(timer);
      if (abortListener)
        controller.signal.removeEventListener("abort", abortListener);
      clearInterval(heartbeat);
      await heartbeatPromise;
      const settled = await Promise.allSettled(domainIO);
      failedDomainIO = settled.find(
        (operation) => operation.status === "rejected",
      );
    }
    if (failedDomainIO) throw failedDomainIO.reason;
    await withTenant(this.pool, c.workspace_id, async (tx) => {
      if (!(await this.fenced(tx, c))) return;
      const job = (
        await tx.query(
          "SELECT *FROM notification_deliveries WHERE id=$1 FOR UPDATE",
          [c.job_id],
        )
      ).rows[0];
      if (job?.state !== "running") return;
      const p = await this.eligible(tx, job);
      let sessionValid = true;
      if (job.channel === "push") {
        for (const sub of successfulPush)
          if (
            !(
              await tx.query(
                "SELECT id FROM push_subscriptions WHERE id=$1 AND membership_id=$2 AND sealed=$3 AND revoked_at IS NULL AND notification_session_current(membership_id,auth_session_id)",
                [sub.id, job.membership_id, sub.sealed],
              )
            ).rowCount
          )
            sessionValid = false;
      }
      const changed =
        (!sessionValid && result.status === "sent") ||
        stale ||
        !p ||
        p.version !== prepared.version ||
        !!quietUntil(new Date().toISOString(), p.quiet_hours);
      let state: string,
        due: string | null = null;
      if (changed) state = "suppressed";
      else if (result.status === "sent") state = "sent";
      else if (result.status === "permanent" || job.attempts >= 6)
        state = "dead";
      else {
        state = "queued";
        due = new Date(
          Date.now() + RETRIES[job.attempts - 1]! * 1000,
        ).toISOString();
      }
      await tx.query(
        "UPDATE notification_journal SET state=$3,error_code=$4,finished_at=clock_timestamp()WHERE job_id=$1 AND fence=$2",
        [
          c.job_id,
          c.fence,
          result.status === "sent"
            ? "sent"
            : result.status === "unknown"
              ? "unknown"
              : "failed",
          result.status === "sent" ? null : result.code,
        ],
      );
      await tx.query(
        "UPDATE notification_deliveries SET state=$2,due_at=COALESCE($3::timestamptz,due_at),last_error=$4,finished_at=CASE WHEN $2 IN('sent','dead','suppressed')THEN clock_timestamp()ELSE NULL END WHERE id=$1",
        [c.job_id, state, due, result.status === "sent" ? null : result.code],
      );
    });
  }
  process(c: NotificationClaim): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const key = `${c.job_id}:${c.fence}`,
      prior = this.tasks.get(key);
    if (prior) return prior.promise;
    const controller = new AbortController(),
      promise = this.run(c, controller).finally(() => {
        this.tasks.delete(key);
      });
    this.tasks.set(key, { controller, promise });
    return promise;
  }
  private async claimLoop(jobPool: Pool) {
    if (this.stopped) return;
    for (let i = 0; i < 8 && this.tasks.size < 8 && !this.stopped; i++) {
      const c = (await jobPool.query("SELECT *FROM claim_notification_job()"))
        .rows[0] as NotificationClaim | undefined;
      if (!c) break;
      if (this.stopped) {
        await withTenant(this.pool, c.workspace_id, async (tx) => {
          if (await this.fenced(tx, c))
            await tx.query(
              "UPDATE notification_deliveries SET state='queued'WHERE id=$1 AND state IN('queued','running')",
              [c.job_id],
            );
        });
        break;
      }
      void this.process(c).catch(() => {});
    }
  }
  tick(jobPool: Pool): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.ticking) return this.ticking;
    this.ticking = this.claimLoop(jobPool).finally(() => {
      this.ticking = undefined;
    });
    return this.ticking;
  }
  async stop() {
    this.stopped = true;
    for (const task of this.tasks.values()) task.controller.abort();
    await this.ticking?.catch(() => {});
    for (const task of this.tasks.values()) task.controller.abort();
    await Promise.allSettled([...this.tasks.values()].map((t) => t.promise));
  }
}
