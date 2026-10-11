import websocket from "@fastify/websocket";
import type { FastifyInstance } from "fastify";
import { Pool, Client } from "pg";
import type { WebSocket } from "ws";
import type { AppConfig } from "../../../../packages/contracts/src/config.js";
import type { Actor } from "../../../../packages/contracts/src/common.js";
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
  lastCursor?: string;
  lastReceipt?: string;
  lastTyping?: boolean;
  generation: number;
  snapshotBusy?: boolean;
  snapshotAgain?: boolean;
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
    visitors = new VisitorService(tenantPool, authPool, c);
  const clients = new Set<Connection>();
  let listener: Client | undefined,
    connecting = false,
    closing = false;
  function send(conn: Connection, data: unknown) {
    if (conn.socket.readyState !== 1) return;
    if (conn.socket.bufferedAmount > 262144) {
      conn.socket.close(1013, "Slow connection");
      return;
    }
    conn.socket.send(JSON.stringify(data));
  }
  async function socketAllowed(conn: Connection) {
    try {
      if (!operationsBlocked(await readOperationsState(c.operationsStatePath)))
        return true;
    } catch {
      /* A malformed gate closes existing sockets too. */
    }
    conn.socket.close(1013, "Maintenance");
    return false;
  }
  async function hint(conn: Connection, knownHead?: any) {
    if (!conn.actor || !conn.conversationId) return;
    if (!(await socketAllowed(conn))) return;
    const actor = conn.actor,
      id = conn.conversationId,
      generation = conn.generation;
    try {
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
        (conn.lastCursor && BigInt(cursor) <= BigInt(conn.lastCursor))
      )
        return;
      await chat.getConversation(actor, id);
      if (conn.generation !== generation) return;
      if (conn.lastCursor && BigInt(cursor) <= BigInt(conn.lastCursor)) return;
      conn.lastCursor = cursor;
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
    if (conn.snapshotBusy) {
      conn.snapshotAgain = true;
      return;
    }
    conn.snapshotBusy = true;
    conn.snapshotAgain = false;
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
      conn.snapshotBusy = false;
      if (conn.snapshotAgain) void ephemeral(conn);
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
              conn.conversationId === p.conversation_id
            )
              if (msg.channel === "osc_ephemeral") void ephemeral(conn);
              else void hint(conn);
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
  app.get("/api/v1/realtime", { websocket: true }, (socket, request) => {
    if (
      ![new URL(c.publicUrl).origin, new URL(c.widgetUrl).origin].includes(
        String(request.headers.origin),
      )
    ) {
      socket.close(1008, "Invalid origin");
      return;
    }
    let token: string | undefined,
      workspace: string | undefined,
      busy = false;
    const conn: Connection = {
      socket,
      generation: 0,
      lastPong: Date.now(),
      refresh: async () => {
        if (operationsBlocked(await readOperationsState(c.operationsStatePath)))
          throw new Error("MAINTENANCE");
        if (!conn.actor) return;
        conn.actor = token
          ? await visitors.authenticate(token)
          : await getMember(auth, authPool, request, workspace!);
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
      conn.generation++;
      clearTimeout(deadline);
      clients.delete(conn);
    });
    socket.on("message", async (raw) => {
      if (busy) {
        socket.close(1008, "Concurrent commands");
        return;
      }
      busy = true;
      try {
        if (operationsBlocked(await readOperationsState(c.operationsStatePath)))
          throw new Error("MAINTENANCE");
        const p = JSON.parse(raw.toString());
        if (!conn.actor) {
          if (p.type !== "authenticate") throw new Error("Authenticate first");
          if (typeof p.token === "string") {
            token = p.token;
            conn.actor = await visitors.authenticate(p.token);
          } else if (typeof p.workspace_id === "string") {
            workspace = p.workspace_id;
            conn.actor = await getMember(
              auth,
              authPool,
              request,
              p.workspace_id,
            );
          } else throw new Error("Missing credentials");
          if (p.conversation_id) {
            if (typeof p.conversation_id !== "string")
              throw new Error("Invalid conversation");
            await chat.getConversation(conn.actor, p.conversation_id);
            conn.conversationId = p.conversation_id;
            conn.generation++;
          }
          clearTimeout(deadline);
          send(conn, { type: "ready" });
          void ephemeral(conn);
        } else if (
          p.type === "subscribe" &&
          typeof p.conversation_id === "string"
        ) {
          await chat.getConversation(conn.actor, p.conversation_id);
          conn.conversationId = p.conversation_id;
          conn.generation++;
          conn.lastCursor = undefined;
          conn.lastReceipt = undefined;
          conn.lastTyping = undefined;
          await hint(conn);
          await ephemeral(conn);
        } else if (p.type === "ping") send(conn, { type: "pong" });
        else throw new Error("Unknown command");
      } catch {
        socket.close(1008, "Invalid command or credentials");
      } finally {
        busy = false;
      }
    });
  });
  let ticks = 0,
    polling = false;
  async function catchUp() {
    if (polling) return;
    polling = true;
    try {
      const ids = [
        ...new Set(
          [...clients]
            .map((x) => x.conversationId)
            .filter((x): x is string => Boolean(x)),
        ),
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
          const row = byId.get(conn.conversationId);
          if (row) void hint(conn, row);
        }
      }
    } catch {
      /* HTTP cursor catch-up remains available when the hint connection fails. */
    } finally {
      polling = false;
    }
  }
  const timer = setInterval(() => {
    void connectListener();
    void catchUp();
    ticks++;
    for (const conn of clients) {
      if (Date.now() - conn.lastPong > 60000) {
        conn.socket.terminate();
        continue;
      }
      if (ticks % 5 === 0) conn.socket.ping();
      void conn
        .refresh()
        .then(() => ephemeral(conn))
        .catch(() => conn.socket.close(1008, "Access revoked"));
    }
  }, 5000);
  timer.unref();
  app.addHook("onClose", async () => {
    closing = true;
    clearInterval(timer);
    for (const conn of clients) conn.socket.terminate();
    await listener?.end();
    await heads.end();
  });
}
