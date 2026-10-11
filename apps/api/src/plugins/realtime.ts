import websocket from "@fastify/websocket";
import type { FastifyInstance } from "fastify";
import { Pool, Client } from "pg";
import type { WebSocket } from "ws";
import type { AppConfig } from "../../../../packages/contracts/src/config.js";
import type { Actor } from "../../../../packages/contracts/src/common.js";
import { getMember, type AuthInstance } from "./auth.js";
import { ConversationsService } from "../../../../packages/domain/src/conversations/service.js";
import { VisitorService } from "../../../../packages/domain/src/identity/visitor.js";
type Connection = {
  socket: WebSocket;
  actor?: Actor;
  conversationId?: string;
  lastPong: number;
  lastCursor?: string;
  refresh: () => Promise<void>;
};
export async function registerRealtime(
  app: FastifyInstance,
  c: AppConfig,
  auth: AuthInstance,
  authPool: Pool,
  tenantPool: Pool,
) {
  await app.register(websocket, { options: { maxPayload: 8192 } });
  const heads = new Pool({ connectionString: c.realtimeUrl, max: 3 }),
    chat = new ConversationsService(tenantPool),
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
  async function hint(conn: Connection, knownHead?: any) {
    if (!conn.actor || !conn.conversationId) return;
    try {
      const row =
        knownHead ??
        (
          await heads.query(
            "SELECT * FROM realtime_heads WHERE workspace_id=$1 AND conversation_id=$2",
            [conn.actor.workspaceId, conn.conversationId],
          )
        ).rows[0];
      const cursor =
        conn.actor.kind === "visitor" ? row?.public_seq : row?.member_seq;
      if (
        !row ||
        row.workspace_id !== conn.actor.workspaceId ||
        (conn.lastCursor && BigInt(cursor) <= BigInt(conn.lastCursor))
      )
        return;
      await chat.getConversation(conn.actor, conn.conversationId);
      if (conn.lastCursor && BigInt(cursor) <= BigInt(conn.lastCursor)) return;
      conn.lastCursor = cursor;
      if (row)
        send(conn, {
          type: "cursor",
          conversation_id: conn.conversationId,
          ...(conn.actor.kind === "visitor"
            ? { public_seq: row.public_seq }
            : { seq: row.member_seq }),
        });
    } catch {
      conn.socket.close(1008, "Access revoked");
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
      await candidate.query("LISTEN osc_realtime");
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
              void hint(conn);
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
      lastPong: Date.now(),
      refresh: async () => {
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
          }
          clearTimeout(deadline);
          send(conn, { type: "ready" });
        } else if (
          p.type === "subscribe" &&
          typeof p.conversation_id === "string"
        ) {
          await chat.getConversation(conn.actor, p.conversation_id);
          conn.conversationId = p.conversation_id;
          conn.lastCursor = undefined;
          await hint(conn);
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
      if (Date.now() - conn.lastPong > 90000) {
        conn.socket.terminate();
        continue;
      }
      if (ticks % 6 === 0) {
        conn.socket.ping();
        void conn
          .refresh()
          .catch(() => conn.socket.close(1008, "Access revoked"));
      }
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
