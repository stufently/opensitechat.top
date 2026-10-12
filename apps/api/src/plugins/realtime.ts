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
type Connection = {
  socket: WebSocket;
  actor?: Actor;
  conversationId?: string;
  lastPong: number;
  subscriptions: Map<string, { lastCursor?: string }>;
  leaseId?: string;
  closed: boolean;
  lastReceipt?: string;
  lastTyping?: boolean;
  generation: number;
  snapshotOwner?: { generation: number; again: boolean };
  refresh: () => Promise<void>;
};
export async function registerRealtime(
  app: FastifyInstance,
  c: AppConfig,
  auth: AuthInstance,
  authPool: Pool,
  tenantPool: Pool,
  realtimeChat?: ConversationsService,
) {
  await app.register(websocket, { options: { maxPayload: 8192 } });
  const heads = new Pool({ connectionString: c.realtimeUrl, max: 3 }),
    chat = realtimeChat ?? new ConversationsService(tenantPool),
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
  function send(conn: Connection, data: unknown) {
    if (closing || conn.closed || conn.socket.readyState !== 1) return;
    if (conn.socket.bufferedAmount > 262144) {
      conn.socket.close(1013, "Slow connection");
      return;
    }
    conn.socket.send(JSON.stringify(data));
  }
  async function socketAllowed(conn: Connection) {
    if (closing || conn.closed) return false;
    try {
      if (!operationsBlocked(await readOperationsState(c.operationsStatePath)))
        return true;
    } catch {
      /* A malformed gate closes existing sockets too. */
    }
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
      await conn.refresh();
      const actor = conn.actor!;
      const row =
        knownHead ??
        (
          await heads.query(
            "SELECT * FROM realtime_heads WHERE workspace_id=$1 AND conversation_id=$2",
            [actor.workspaceId, id],
          )
        ).rows[0];
      const cursor =
        actor.kind === "visitor" ? row?.public_seq : row?.member_seq;
      if (
        !row ||
        row.workspace_id !== actor.workspaceId ||
        row.conversation_id !== id ||
        (subscription.lastCursor &&
          BigInt(cursor) <= BigInt(subscription.lastCursor))
      )
        return;
      await chat.getConversation(actor, id);
      if (
        conn.generation !== generation ||
        conn.subscriptions.get(id) !== subscription ||
        conn.closed
      )
        return;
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
      socket.on("close", () => {
        conn.closed = true;
        conn.generation++;
        clearTimeout(deadline);
        clients.delete(conn);
        if (conn.leaseId) work(credentials.release(conn.leaseId));
      });
      const command = async (raw: import("ws").RawData) => {
        if (busy) {
          socket.close(1008, "Concurrent commands");
          return;
        }
        busy = true;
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
            if (typeof p.ticket === "string" && p.workspace_id === undefined) {
              if (request.headers.origin !== new URL(c.widgetUrl).origin)
                throw new Error("Invalid visitor origin");
              conn.actor = await credentials.consume(
                p.ticket,
                String(request.headers.origin),
              );
              scope = `visitor:${conn.actor.sessionId}`;
            } else if (
              typeof p.workspace_id === "string" &&
              p.ticket === undefined
            ) {
              if (request.headers.origin !== new URL(c.publicUrl).origin)
                throw new Error("Invalid member origin");
              workspace = p.workspace_id;
              conn.actor = await getMember(
                auth,
                authPool,
                request,
                p.workspace_id,
              );
              const session = await auth.api.getSession({
                headers: fromNodeHeaders(request.headers),
                query: { disableCookieCache: true, disableRefresh: true },
              });
              if (!session) throw new Error("Missing credentials");
              scope = `member:${session.session.id}`;
            } else throw new Error("Missing credentials");
            conn.leaseId = await credentials.claim(scope);
            if (conn.closed || closing) {
              await credentials.release(conn.leaseId);
              conn.leaseId = undefined;
              return;
            }
            if (p.conversation_id) {
              if (typeof p.conversation_id !== "string")
                throw new Error("Invalid conversation");
              await chat.getConversation(conn.actor, p.conversation_id);
              conn.conversationId = p.conversation_id;
              conn.subscriptions.set(p.conversation_id, {});
              conn.generation++;
            }
            clearTimeout(deadline);
            send(conn, { type: "ready" });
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
            await chat.getConversation(conn.actor, p.conversation_id);
            if (conn.actor.kind === "visitor") conn.subscriptions.clear();
            conn.subscriptions.set(p.conversation_id, {});
            conn.conversationId = p.conversation_id;
            conn.generation++;
            conn.lastReceipt = undefined;
            conn.lastTyping = undefined;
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
        } catch {
          socket.close(1008, "Invalid command or credentials");
        } finally {
          busy = false;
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
      work(
        conn
          .refresh()
          .then(() => ephemeral(conn))
          .catch(() => {
            conn.socket.close(1008, "Access revoked");
          }),
      );
    }
  }, 5000);
  timer.unref();
  app.addHook("onClose", async () => {
    closing = true;
    clearInterval(timer);
    for (const conn of clients) conn.socket.terminate();
    while (pending.size) await Promise.all([...pending]);
    await listener?.end();
    await heads.end();
  });
}
