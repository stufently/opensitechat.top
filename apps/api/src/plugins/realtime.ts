import websocket from "@fastify/websocket";
import type { FastifyInstance } from "fastify";
import { Pool, Client } from "pg";
import type { WebSocket } from "ws";
import type { AppConfig } from "../../../../packages/contracts/src/config.js";
import {
  DomainError,
  object,
  type Actor,
} from "../../../../packages/contracts/src/common.js";
import { fromNodeHeaders } from "better-auth/node";
import { RealtimeCredentials } from "./realtime-credentials.js";
import { getMember, type AuthInstance } from "./auth.js";
import { ConversationsService } from "../../../../packages/domain/src/conversations/service.js";
import { VisitorService } from "../../../../packages/domain/src/identity/visitor.js";
import {
  readOperationsState,
  operationsBlocked,
} from "../../../../packages/contracts/src/operations.js";

type Subscription = {
  lastCursor?: string;
  privacyGeneration: number;
  admittedAt?: number;
  privacy?: {
    confirmedAt: number;
    epoch: number;
    memberFloor: string;
    publicFloor: string;
    lastEpoch?: number;
    lastFloor?: string;
    announced: boolean;
    pending: boolean;
  };
};

type Connection = {
  socket: WebSocket;
  actor?: Actor;
  conversationId?: string;
  lastPong: number;
  subscriptions: Map<string, Subscription>;
  leaseId?: string;
  closed: boolean;
  lastReceipt?: string;
  lastTyping?: boolean;
  generation: number;
  snapshotOwner?: { generation: number; again: boolean };
  refresh: () => Promise<void>;
  admittedAt?: number;
  nextRefreshAt?: number;
  authGeneration: number;
  workspaceConfirmedAt?: number;
  revoked?: boolean;
  opened?: boolean;
};

const PRIVACY_PROOF_MS = 850;
const PRIVACY_SWEEP_MS = 50;
const PRIVACY_POLL_MS = 250;
const PRIVACY_STATEMENT_MS = 500;
const PRIVACY_QUERY_TIMEOUT_MS = 700;
const PRIVACY_CONNECT_MS = 500;
const PRIVACY_BATCH = 2000;
// The 50ms sweep leaves scheduling room inside the existing five-second window.
const PERIODIC_AUTH_MS = 4900;
const MAINTENANCE_RACE_MS = 400;
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type ScopeBody = {
  workspace_id: string;
  site_id?: string;
  visitor_id?: string;
  conversation_id?: string;
};

type ScopeItem = {
  conn: Connection;
  authGeneration: number;
  kind: "workspace" | "conversation";
  conversationId?: string;
  sub?: Subscription;
  body: ScopeBody;
};

type AdmitWaiter = {
  conn: Connection;
  authGeneration: number;
  conversationId?: string;
  sub?: Subscription;
  timer: NodeJS.Timeout;
  settle: (ok: boolean) => void;
};

function isUuid(value: string | undefined): value is string {
  return typeof value === "string" && UUID_RE.test(value);
}

function asBigint(value: unknown): string | undefined {
  if (typeof value !== "string" || !/^(0|[1-9][0-9]*)$/.test(value))
    return undefined;
  return value;
}

function asEpoch(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isInteger(value)) {
    if (value >= 0 && value <= 2147483647) return value;
    return undefined;
  }
  if (typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value)) {
    const n = Number(value);
    if (Number.isSafeInteger(n) && n >= 0 && n <= 2147483647) return n;
  }
  return undefined;
}

function visitorBinding(
  actor: Actor,
): { site_id: string; visitor_id: string } | undefined {
  if (actor.kind !== "visitor") return undefined;
  if (!("siteId" in actor) || !("visitorId" in actor)) return undefined;
  const site_id = actor.siteId;
  const visitor_id = actor.visitorId;
  if (typeof site_id !== "string" || typeof visitor_id !== "string")
    return undefined;
  return { site_id, visitor_id };
}

export async function registerRealtime(
  app: FastifyInstance,
  c: AppConfig,
  auth: AuthInstance,
  authPool: Pool,
  tenantPool: Pool,
  realtimeChat?: ConversationsService,
) {
  await app.register(websocket, { options: { maxPayload: 8192 } });
  const heads = new Pool({ connectionString: c.realtimeUrl, max: 3 });
  // statement_timeout cancels backend SQL and lock waits. query_timeout only
  // times out the client callback, so the startup GUC is set as well.
  const privacyPool = new Pool({
    connectionString: c.realtimeUrl,
    max: 2,
    connectionTimeoutMillis: PRIVACY_CONNECT_MS,
    statement_timeout: PRIVACY_STATEMENT_MS,
    query_timeout: PRIVACY_QUERY_TIMEOUT_MS,
    options: `-c statement_timeout=${PRIVACY_STATEMENT_MS}`,
  });
  privacyPool.on("error", () => {});
  const chat =
      realtimeChat ??
      new ConversationsService(tenantPool, { hashingKey: c.hashingKey }),
    visitors = new VisitorService(tenantPool, authPool, c),
    credentials = new RealtimeCredentials(authPool, tenantPool, c.hashingKey);
  app.post(
    "/api/v1/widget/ws-ticket",
    { schema: { body: object({}) } },
    async (request, reply) => {
      if (request.headers.origin !== new URL(c.widgetUrl).origin)
        throw new DomainError(403, "INVALID_ORIGIN");
      if (!request.headers.authorization?.startsWith("Bearer "))
        throw new DomainError(401, "INVALID_SESSION");
      const actor = await visitors.authenticate(
        request.headers.authorization.slice(7),
      );
      reply.header("cache-control", "no-store");
      return reply
        .code(201)
        .send(await credentials.issue(actor, new URL(c.widgetUrl).origin));
    },
  );
  const clients = new Set<Connection>();
  const pending = new Set<Promise<void>>();
  const admitWaiters = new Set<AdmitWaiter>();
  let privacySeq = 1;
  let privacyRunning = false;
  let maintenanceBusy = false;
  function work(promise: Promise<unknown>) {
    const task = promise
      .then(
        () => {},
        () => {},
      )
      .finally(() => pending.delete(task));
    pending.add(task);
  }
  let listener: Client | undefined,
    connecting = false,
    closing = false;
  function failWaiters(conn: Connection) {
    for (const waiter of [...admitWaiters])
      if (waiter.conn === conn) waiter.settle(false);
  }
  function revoke(conn: Connection) {
    if (conn.revoked || conn.closed) return;
    conn.revoked = true;
    failWaiters(conn);
    conn.socket.close(1008, "Access revoked");
  }
  function send(conn: Connection, data: unknown) {
    if (closing || conn.closed || conn.revoked || conn.socket.readyState !== 1)
      return;
    if (conn.socket.bufferedAmount > 262144) {
      conn.socket.close(1013, "Slow connection");
      return;
    }
    conn.socket.send(JSON.stringify(data));
  }
  function proofAge(at: number | undefined) {
    if (at === undefined) return Number.POSITIVE_INFINITY;
    return performance.now() - at;
  }
  function privacyAllows(conn: Connection, conversationId: string) {
    if (conn.revoked || conn.closed || !conn.actor) return false;
    if (proofAge(conn.workspaceConfirmedAt) > PRIVACY_PROOF_MS) return false;
    const sub = conn.subscriptions.get(conversationId);
    if (!sub?.privacy) return false;
    return proofAge(sub.privacy.confirmedAt) <= PRIVACY_PROOF_MS;
  }
  function visibleFloor(conn: Connection, sub: Subscription) {
    const privacy = sub.privacy;
    if (!privacy || !conn.actor) return undefined;
    return conn.actor.kind === "visitor"
      ? privacy.publicFloor
      : privacy.memberFloor;
  }
  function emitTruncation(conn: Connection, id: string, sub: Subscription) {
    const floor = visibleFloor(conn, sub);
    const privacy = sub.privacy;
    if (!privacy || floor === undefined || !conn.opened) return;
    if (conn.subscriptions.get(id) !== sub || !privacyAllows(conn, id)) return;
    privacy.pending = false;
    send(conn, {
      type: "history.truncated",
      conversation_id: id,
      retention_floor: floor,
      visibility_epoch: privacy.epoch,
    });
  }
  function flushTruncation(conn: Connection) {
    for (const [id, sub] of conn.subscriptions)
      if (sub.privacy?.pending) emitTruncation(conn, id, sub);
  }
  function noteTruncation(conn: Connection, id: string, sub: Subscription) {
    const privacy = sub.privacy;
    const floor = visibleFloor(conn, sub);
    if (!privacy || floor === undefined) return;
    const initial = !privacy.announced;
    const changed =
      privacy.lastEpoch !== privacy.epoch || privacy.lastFloor !== floor;
    if (!initial && !changed) return;
    privacy.announced = true;
    privacy.lastEpoch = privacy.epoch;
    privacy.lastFloor = floor;
    privacy.pending = true;
    if (conn.opened) emitTruncation(conn, id, sub);
  }
  function scopesOf(conn: Connection): ScopeItem[] {
    const actor = conn.actor;
    if (!actor || conn.closed || conn.revoked) return [];
    if (!isUuid(actor.workspaceId)) {
      revoke(conn);
      return [];
    }
    const items: ScopeItem[] = [];
    const base: ScopeBody = { workspace_id: actor.workspaceId };
    if (actor.kind === "visitor") {
      const bound = visitorBinding(actor);
      if (!bound || !isUuid(bound.site_id) || !isUuid(bound.visitor_id)) {
        revoke(conn);
        return [];
      }
      base.site_id = bound.site_id;
      base.visitor_id = bound.visitor_id;
    }
    items.push({
      conn,
      authGeneration: conn.authGeneration,
      kind: "workspace",
      body: { ...base },
    });
    for (const [id, sub] of conn.subscriptions) {
      if (!isUuid(id)) {
        revoke(conn);
        return [];
      }
      items.push({
        conn,
        authGeneration: conn.authGeneration,
        kind: "conversation",
        conversationId: id,
        sub,
        body: { ...base, conversation_id: id },
      });
    }
    return items;
  }
  function scopeStamp(item: ScopeItem) {
    if (item.kind === "workspace")
      return item.conn.workspaceConfirmedAt ?? item.conn.admittedAt ?? 0;
    return item.sub?.privacy?.confirmedAt ?? item.sub?.admittedAt ?? 0;
  }
  function privacySatisfied(conn: Connection, conversationId?: string) {
    if (conn.closed || conn.revoked) return false;
    if (proofAge(conn.workspaceConfirmedAt) > PRIVACY_PROOF_MS) return false;
    if (!conversationId) return true;
    const sub = conn.subscriptions.get(conversationId);
    return (
      !!sub?.privacy && proofAge(sub.privacy.confirmedAt) <= PRIVACY_PROOF_MS
    );
  }
  function settleWaiters() {
    for (const waiter of [...admitWaiters]) {
      if (
        waiter.conn.closed ||
        waiter.conn.revoked ||
        waiter.conn.authGeneration !== waiter.authGeneration
      ) {
        waiter.settle(false);
        continue;
      }
      if (
        waiter.conversationId &&
        waiter.conn.subscriptions.get(waiter.conversationId) !== waiter.sub
      ) {
        waiter.settle(false);
        continue;
      }
      if (privacySatisfied(waiter.conn, waiter.conversationId))
        waiter.settle(true);
    }
  }
  function requestPrivacy() {
    if (closing || privacyRunning) return;
    work(privacyCycle());
  }
  function requirePrivacy(conn: Connection, conversationId?: string) {
    if (privacySatisfied(conn, conversationId)) return Promise.resolve();
    const sub = conversationId
      ? conn.subscriptions.get(conversationId)
      : undefined;
    if (conversationId && !sub) return Promise.reject(new Error("PRIVACY"));
    const basis = conversationId ? sub?.admittedAt : conn.admittedAt;
    const remain = PRIVACY_PROOF_MS - proofAge(basis);
    if (basis === undefined || remain <= 0)
      return Promise.reject(new Error("PRIVACY"));
    return new Promise<void>((resolve, reject) => {
      const waiter: AdmitWaiter = {
        conn,
        authGeneration: conn.authGeneration,
        conversationId,
        sub,
        timer: setTimeout(() => waiter.settle(false), remain),
        settle: (ok) => {
          if (!admitWaiters.has(waiter)) return;
          admitWaiters.delete(waiter);
          clearTimeout(waiter.timer);
          if (ok) resolve();
          else reject(new Error("PRIVACY"));
        },
      };
      waiter.timer.unref?.();
      admitWaiters.add(waiter);
      requestPrivacy();
    });
  }
  function applyScope(
    item: ScopeItem,
    row: Record<string, unknown>,
    startedAt: number,
  ) {
    const conn = item.conn;
    if (
      closing ||
      conn.closed ||
      conn.revoked ||
      conn.authGeneration !== item.authGeneration ||
      !conn.actor
    )
      return;
    if (row.alive !== true) {
      revoke(conn);
      return;
    }
    if (performance.now() - startedAt > PRIVACY_PROOF_MS) return;
    if (item.kind === "workspace") {
      if (
        conn.workspaceConfirmedAt !== undefined &&
        conn.workspaceConfirmedAt > startedAt
      )
        return;
      conn.workspaceConfirmedAt = startedAt;
      return;
    }
    const id = item.conversationId;
    const sub = item.sub;
    if (!id || !sub || conn.subscriptions.get(id) !== sub) return;
    if (sub.privacy && sub.privacy.confirmedAt > startedAt) return;
    const memberFloor = asBigint(row.retention_floor);
    const publicFloor = asBigint(row.public_retention_floor);
    const epoch = asEpoch(row.visibility_epoch);
    if (
      memberFloor === undefined ||
      publicFloor === undefined ||
      epoch === undefined
    )
      return;
    sub.privacy = {
      confirmedAt: startedAt,
      epoch,
      memberFloor,
      publicFloor,
      lastEpoch: sub.privacy?.lastEpoch,
      lastFloor: sub.privacy?.lastFloor,
      announced: sub.privacy?.announced ?? false,
      pending: sub.privacy?.pending ?? false,
    };
    noteTruncation(conn, id, sub);
  }
  async function queryScopes(items: ScopeItem[]) {
    const startedAt = performance.now();
    const result = await privacyPool.query({
      text: "SELECT scope_index, alive, retention_floor::text AS retention_floor, public_retention_floor::text AS public_retention_floor, visibility_epoch FROM public.privacy_live_scopes($1::jsonb)",
      values: [JSON.stringify(items.map((item) => item.body))],
    });
    const rows = result.rows as Array<Record<string, unknown>>;
    if (rows.length !== items.length) return;
    const byIndex = new Map<number, Record<string, unknown>>();
    for (const row of rows) {
      const index = row.scope_index;
      if (
        typeof index !== "number" ||
        !Number.isInteger(index) ||
        byIndex.has(index)
      )
        return;
      byIndex.set(index, row);
    }
    if (byIndex.size !== items.length) return;
    for (let i = 0; i < items.length; i++) {
      const row = byIndex.get(i);
      if (!row || typeof row.alive !== "boolean") return;
    }
    for (let i = 0; i < items.length; i++)
      applyScope(items[i]!, byIndex.get(i)!, startedAt);
    settleWaiters();
  }
  async function privacyCycle() {
    if (closing || privacyRunning) return;
    privacyRunning = true;
    try {
      const items = [...clients]
        .flatMap((conn) => scopesOf(conn))
        .sort((a, b) => scopeStamp(a) - scopeStamp(b));
      for (let offset = 0; offset < items.length; offset += PRIVACY_BATCH) {
        if (closing) return;
        try {
          await queryScopes(items.slice(offset, offset + PRIVACY_BATCH));
        } catch {
          /* Failed or timed-out proof stays stale; the sweep closes it. */
        }
      }
      settleWaiters();
    } finally {
      privacyRunning = false;
    }
  }
  function expireStale() {
    for (const conn of clients) {
      if (!conn.actor || conn.closed || conn.revoked) continue;
      if (
        proofAge(conn.workspaceConfirmedAt ?? conn.admittedAt) >
        PRIVACY_PROOF_MS
      ) {
        revoke(conn);
        continue;
      }
      for (const sub of conn.subscriptions.values()) {
        if (
          proofAge(sub.privacy?.confirmedAt ?? sub.admittedAt) >
          PRIVACY_PROOF_MS
        ) {
          revoke(conn);
          break;
        }
      }
    }
  }
  async function gateBlocked() {
    try {
      return operationsBlocked(
        await readOperationsState(c.operationsStatePath),
      );
    } catch {
      /* A malformed gate closes existing sockets too. */
      return true;
    }
  }
  function checkMaintenance() {
    if (maintenanceBusy || closing) return;
    maintenanceBusy = true;
    const read = gateBlocked().catch(() => true);
    let timer: NodeJS.Timeout | undefined;
    const bounded = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, MAINTENANCE_RACE_MS);
      timer.unref?.();
      read.then(
        () => {
          clearTimeout(timer);
          resolve();
        },
        () => {
          clearTimeout(timer);
          resolve();
        },
      );
    });
    void read.then((blocked) => {
      if (blocked && !closing) {
        for (const conn of clients) conn.socket.close(1013, "Maintenance");
      }
    });
    work(bounded);
    void read.finally(() => {
      maintenanceBusy = false;
    });
  }
  async function socketAllowed(conn: Connection) {
    if (closing || conn.closed) return false;
    if (!(await gateBlocked())) return true;
    conn.socket.close(1013, "Maintenance");
    return false;
  }
  async function hint(
    conn: Connection,
    knownHead?: any,
    id = conn.conversationId,
  ) {
    if (!conn.actor || !id) return;
    const subscription = conn.subscriptions.get(id);
    if (!subscription) return;
    if (!(await socketAllowed(conn))) return;
    const generation = conn.generation;
    try {
      const scope = conn.actor;
      const row =
        knownHead ??
        (
          await heads.query(
            "SELECT * FROM realtime_heads WHERE workspace_id=$1 AND conversation_id=$2",
            [scope.workspaceId, id],
          )
        ).rows[0];
      const cursor =
        scope.kind === "visitor" ? row?.public_seq : row?.member_seq;
      if (
        !row ||
        row.workspace_id !== scope.workspaceId ||
        row.conversation_id !== id ||
        (subscription.lastCursor &&
          BigInt(cursor) <= BigInt(subscription.lastCursor))
      )
        return;
      // An unchanged metadata head sends nothing. Periodic refresh still checks
      // idle credentials; every hint that can emit data reauthorizes below.
      await conn.refresh();
      const actor = conn.actor!;
      if (actor.kind !== scope.kind || actor.workspaceId !== scope.workspaceId)
        return;
      await chat.getConversation(actor, id);
      if (
        conn.generation !== generation ||
        conn.subscriptions.get(id) !== subscription ||
        conn.closed
      )
        return;
      if (!privacyAllows(conn, id)) return;
      if (
        subscription.lastCursor &&
        BigInt(cursor) <= BigInt(subscription.lastCursor)
      )
        return;
      subscription.lastCursor = cursor;
      if (row)
        send(conn, {
          type: "cursor",
          conversation_id: id,
          ...(actor.kind === "visitor"
            ? { public_seq: row.public_seq }
            : { seq: row.member_seq }),
        });
    } catch {
      if (conn.generation === generation)
        conn.socket.close(1008, "Access revoked");
    }
  }
  async function ephemeral(conn: Connection) {
    if (!conn.actor || !conn.conversationId || conn.socket.readyState !== 1)
      return;
    if (!(await socketAllowed(conn))) return;
    if (conn.snapshotOwner?.generation === conn.generation) {
      conn.snapshotOwner.again = true;
      return;
    }
    const owner = { generation: conn.generation, again: false };
    conn.snapshotOwner = owner;
    const actor = conn.actor,
      id = conn.conversationId,
      generation = conn.generation;
    try {
      const [receipts, typing] = await Promise.all([
        chat.getReceipts(actor, id),
        chat.getTyping(actor, id),
      ]);
      if (conn.generation !== generation) return;
      if (!conn.actor || !privacyAllows(conn, id)) return;
      const serialized = JSON.stringify(receipts.peer);
      if (serialized !== conn.lastReceipt) {
        conn.lastReceipt = serialized;
        send(conn, {
          type: "receipt.updated",
          conversation_id: id,
          ...receipts.peer,
        });
      }
      if (typing.peer !== conn.lastTyping) {
        conn.lastTyping = typing.peer;
        send(conn, {
          type: "typing.updated",
          conversation_id: id,
          active: typing.peer,
        });
      }
    } catch {
      if (conn.generation === generation)
        conn.socket.close(1008, "Access revoked");
    } finally {
      if (conn.snapshotOwner === owner) {
        conn.snapshotOwner = undefined;
        if (owner.again) work(ephemeral(conn));
      }
    }
  }
  async function connectListener() {
    if (connecting || closing || listener) return;
    connecting = true;
    const candidate = new Client({ connectionString: c.realtimeUrl });
    candidate.on("error", () => {
      if (listener === candidate) listener = undefined;
      void candidate.end().catch(() => {});
    });
    try {
      await candidate.connect();
      await candidate.query("LISTEN osc_realtime; LISTEN osc_ephemeral");
      if (closing) {
        await candidate.end();
        return;
      }
      listener = candidate;
      candidate.on("notification", (msg) => {
        try {
          const p = JSON.parse(msg.payload ?? "{}");
          for (const conn of clients)
            if (
              conn.actor?.workspaceId === p.workspace_id &&
              conn.subscriptions.has(p.conversation_id)
            )
              if (msg.channel === "osc_ephemeral") {
                if (conn.conversationId === p.conversation_id)
                  work(ephemeral(conn));
              } else work(hint(conn, undefined, p.conversation_id));
        } catch {
          /* A malformed hint cannot become an event. */
        }
      });
    } catch {
      await candidate.end().catch(() => {});
    } finally {
      connecting = false;
    }
  }
  await connectListener();
  app.get(
    "/api/v1/realtime",
    {
      websocket: true,
      preValidation: async (request) => {
        if (closing || clients.size >= 2000)
          throw new DomainError(503, "REALTIME_UNAVAILABLE");
        if (
          new URL(request.url, c.publicUrl).search ||
          ![new URL(c.publicUrl).origin, new URL(c.widgetUrl).origin].includes(
            String(request.headers.origin),
          )
        )
          throw new DomainError(403, "INVALID_ORIGIN");
      },
    },
    (socket, request) => {
      if (
        closing ||
        clients.size >= 2000 ||
        new URL(request.url, c.publicUrl).search ||
        ![new URL(c.publicUrl).origin, new URL(c.widgetUrl).origin].includes(
          String(request.headers.origin),
        )
      ) {
        socket.close(1008, "Invalid origin");
        return;
      }
      let workspace: string | undefined,
        busy = false;
      const conn: Connection = {
        socket,
        generation: 0,
        subscriptions: new Map(),
        closed: false,
        lastPong: Date.now(),
        authGeneration: 0,
        refresh: async () => {
          if (!(await socketAllowed(conn))) throw new Error("MAINTENANCE");
          if (!conn.actor) return;
          if (conn.actor.kind === "visitor")
            await credentials.assertCurrent(conn.actor);
          else
            conn.actor = await getMember(auth, authPool, request, workspace!);
          if (conn.leaseId && !(await credentials.renew(conn.leaseId)))
            throw new Error("LEASE_EXPIRED");
        },
      };
      clients.add(conn);
      const deadline = setTimeout(
        () => socket.close(1008, "Authentication required"),
        5000,
      );
      socket.on("pong", () => {
        conn.lastPong = Date.now();
      });
      let queuedSubscribe: string | undefined;
      function queueSubscribe(raw: import("ws").RawData) {
        if (
          queuedSubscribe !== undefined ||
          !conn.opened ||
          conn.actor?.kind !== "member" ||
          conn.closed ||
          conn.revoked ||
          closing ||
          socket.readyState !== 1
        )
          return false;
        let body: unknown;
        try {
          body = JSON.parse(raw.toString());
        } catch {
          return false;
        }
        if (typeof body !== "object" || body === null) return false;
        const record = body as { type?: unknown; conversation_id?: unknown };
        const conversationId =
          typeof record.conversation_id === "string"
            ? record.conversation_id
            : undefined;
        if (record.type !== "subscribe" || !isUuid(conversationId))
          return false;
        queuedSubscribe = conversationId;
        return true;
      }
      socket.on("close", () => {
        queuedSubscribe = undefined;
        conn.closed = true;
        conn.revoked = true;
        failWaiters(conn);
        conn.generation++;
        clearTimeout(deadline);
        clients.delete(conn);
        if (conn.leaseId) work(credentials.release(conn.leaseId));
      });
      const command = async (raw: import("ws").RawData) => {
        if (busy) {
          if (queueSubscribe(raw)) return;
          socket.close(1008, "Concurrent commands");
          return;
        }
        busy = true;
        let failed = false;
        try {
          if (
            operationsBlocked(await readOperationsState(c.operationsStatePath))
          )
            throw new Error("MAINTENANCE");
          const p = JSON.parse(raw.toString());
          if (!conn.actor) {
            if (p.type !== "authenticate")
              throw new Error("Authenticate first");
            if (p.token !== undefined)
              throw new Error("Long-lived socket credentials forbidden");
            let scope: string;
            let actor: NonNullable<Connection["actor"]>;
            if (typeof p.ticket === "string" && p.workspace_id === undefined) {
              if (request.headers.origin !== new URL(c.widgetUrl).origin)
                throw new Error("Invalid visitor origin");
              actor = await credentials.consume(
                p.ticket,
                String(request.headers.origin),
              );
              scope = `visitor:${actor.sessionId}`;
            } else if (
              typeof p.workspace_id === "string" &&
              p.ticket === undefined
            ) {
              if (request.headers.origin !== new URL(c.publicUrl).origin)
                throw new Error("Invalid member origin");
              workspace = p.workspace_id;
              actor = await getMember(auth, authPool, request, p.workspace_id);
              const session = await auth.api.getSession({
                headers: fromNodeHeaders(request.headers),
                query: { disableCookieCache: true, disableRefresh: true },
              });
              if (!session) throw new Error("Missing credentials");
              scope = `member:${session.session.id}`;
            } else throw new Error("Missing credentials");
            const leaseId = await credentials.claim(scope);
            if (conn.closed || closing) {
              await credentials.release(leaseId);
              return;
            }
            conn.actor = actor;
            conn.admittedAt = performance.now();
            conn.nextRefreshAt = conn.admittedAt + PERIODIC_AUTH_MS;
            conn.authGeneration++;
            conn.leaseId = leaseId;
            if (p.conversation_id) {
              if (typeof p.conversation_id !== "string")
                throw new Error("Invalid conversation");
              const convStarted = performance.now();
              await chat.getConversation(conn.actor, p.conversation_id);
              if (conn.closed || closing) return;
              conn.conversationId = p.conversation_id;
              conn.subscriptions.set(p.conversation_id, {
                privacyGeneration: privacySeq++,
                admittedAt: convStarted,
              });
              conn.generation++;
            }
            clearTimeout(deadline);
            await requirePrivacy(conn, conn.conversationId);
            if (conn.closed || closing) return;
            send(conn, { type: "ready" });
            conn.opened = true;
            flushTruncation(conn);
            work(ephemeral(conn));
          } else if (
            p.type === "subscribe" &&
            typeof p.conversation_id === "string"
          ) {
            await conn.refresh();
            if (
              conn.actor.kind === "member" &&
              !conn.subscriptions.has(p.conversation_id) &&
              conn.subscriptions.size >= 50
            )
              throw new Error("Subscription limit");
            const convStarted = performance.now();
            await chat.getConversation(conn.actor, p.conversation_id);
            if (conn.closed || closing) return;
            if (conn.actor.kind === "visitor") conn.subscriptions.clear();
            const sub: Subscription = {
              privacyGeneration: privacySeq++,
              admittedAt: convStarted,
            };
            conn.subscriptions.set(p.conversation_id, sub);
            conn.conversationId = p.conversation_id;
            conn.generation++;
            conn.lastReceipt = undefined;
            conn.lastTyping = undefined;
            await requirePrivacy(conn, p.conversation_id);
            if (
              conn.closed ||
              conn.subscriptions.get(p.conversation_id) !== sub
            )
              return;
            await hint(conn);
            await ephemeral(conn);
          } else if (
            p.type === "unsubscribe" &&
            typeof p.conversation_id === "string"
          ) {
            conn.subscriptions.delete(p.conversation_id);
            if (conn.conversationId === p.conversation_id) {
              conn.conversationId = undefined;
              conn.generation++;
              conn.lastReceipt = undefined;
              conn.lastTyping = undefined;
            }
          } else if (p.type === "ping") send(conn, { type: "pong" });
          else throw new Error("Unknown command");
        } catch (error) {
          failed = true;
          socket.close(
            1008,
            error instanceof Error && error.message === "PRIVACY"
              ? "Access revoked"
              : "Invalid command or credentials",
          );
        } finally {
          busy = false;
          const next = queuedSubscribe;
          queuedSubscribe = undefined;
          if (
            !failed &&
            next !== undefined &&
            conn.opened &&
            !conn.closed &&
            !conn.revoked &&
            !closing &&
            socket.readyState === 1
          )
            work(
              command(
                Buffer.from(
                  JSON.stringify({ type: "subscribe", conversation_id: next }),
                ),
              ),
            );
        }
      };
      socket.on("message", (raw) => work(command(raw)));
    },
  );
  let ticks = 0,
    polling = false;
  async function catchUp() {
    if (polling) return;
    polling = true;
    try {
      const ids = [
        ...new Set([...clients].flatMap((x) => [...x.subscriptions.keys()])),
      ];
      for (let offset = 0; offset < ids.length; offset += 500) {
        const rows = (
          await heads.query(
            "SELECT * FROM realtime_heads WHERE conversation_id=ANY($1::uuid[])",
            [ids.slice(offset, offset + 500)],
          )
        ).rows;
        const byId = new Map(rows.map((row) => [row.conversation_id, row]));
        for (const conn of clients) {
          for (const id of conn.subscriptions.keys()) {
            const row = byId.get(id);
            if (row) work(hint(conn, row, id));
          }
        }
      }
    } catch {
      /* HTTP cursor catch-up remains available when the hint connection fails. */
    } finally {
      polling = false;
    }
  }
  const timer = setInterval(() => {
    work(connectListener());
    work(catchUp());
    ticks++;
    for (const conn of clients) {
      if (Date.now() - conn.lastPong > 60000) {
        conn.socket.terminate();
        continue;
      }
      if (ticks % 5 === 0) conn.socket.ping();
    }
  }, 5000);
  timer.unref();
  let privacyPlanned = performance.now();
  const privacyTimer = setInterval(() => {
    if (closing) return;
    expireStale();
    checkMaintenance();
    const now = performance.now();
    for (const conn of clients) {
      if (!conn.actor || conn.closed || conn.revoked) continue;
      const due = conn.nextRefreshAt ?? now;
      if (now < due) continue;
      // Keep admission phases after a delayed sweep, skipping missed ticks.
      conn.nextRefreshAt =
        due +
        (Math.floor((now - due) / PERIODIC_AUTH_MS) + 1) * PERIODIC_AUTH_MS;
      work(
        conn
          .refresh()
          .then(() => ephemeral(conn))
          .catch(() => revoke(conn)),
      );
    }
    if (performance.now() - privacyPlanned >= PRIVACY_POLL_MS) {
      privacyPlanned = performance.now();
      work(privacyCycle());
    }
  }, PRIVACY_SWEEP_MS);
  privacyTimer.unref();
  app.addHook("onClose", async () => {
    closing = true;
    clearInterval(timer);
    clearInterval(privacyTimer);
    for (const waiter of [...admitWaiters]) waiter.settle(false);
    for (const conn of clients) conn.socket.terminate();
    const privacyEnded = privacyPool.end().catch(() => {});
    while (pending.size) await Promise.all([...pending]);
    await listener?.end();
    await heads.end();
    await privacyEnded;
  });
}
