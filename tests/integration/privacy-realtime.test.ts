import { chmodSync, mkdtempSync } from "node:fs";
import { rm } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { afterAll, afterEach, beforeAll, expect, test } from "vitest";
import { WebSocket } from "ws";
import type { PoolClient } from "pg";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../apps/api/src/app.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";

const db = attachmentDatabase();
const storageRoot = mkdtempSync("/var/tmp/osc-privacy-realtime-");
db.config.storagePath = storageRoot;
chmodSync(storageRoot, 0o700);

let app: FastifyInstance;
let address: string;
const sockets: WebSocket[] = [];
let holder: PoolClient | undefined;

beforeAll(async () => {
  await db.start();
  app = await buildApp(db.config, new Map());
  address = await app.listen({ host: "127.0.0.1", port: 0 });
});

afterEach(async () => {
  for (const socket of sockets) socket.terminate();
  sockets.length = 0;
  await releaseHolder();
});

afterAll(async () => {
  let closeError: unknown;
  try {
    await releaseHolder();
    await app?.close();
    await db.stop();
  } catch (error) {
    closeError = error;
  } finally {
    try {
      await rm(storageRoot, { recursive: true, force: true });
    } catch {
      /* Best-effort removal after the app and database close. */
    }
  }
  if (closeError) throw closeError;
});

async function releaseHolder() {
  const current = holder;
  holder = undefined;
  if (!current) return;
  try {
    await current.query("ROLLBACK");
  } catch {
    /* The lock transaction is already finished. */
  }
  current.release();
}

function packet(socket: WebSocket, type: string, conversationId?: string) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Missing ${type}`));
    }, 3000);
    function cleanup() {
      clearTimeout(timer);
      socket.off("message", onMessage);
    }
    function onMessage(raw: import("ws").RawData) {
      const data = JSON.parse(raw.toString());
      if (
        data.type === type &&
        (!conversationId || data.conversation_id === conversationId)
      ) {
        cleanup();
        resolve(data);
      }
    }
    socket.on("message", onMessage);
  });
}

function watchClose(socket: WebSocket) {
  return new Promise<{ code: number; at: number }>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Socket did not close"));
    }, 3000);
    function cleanup() {
      clearTimeout(timer);
      socket.off("close", onClose);
    }
    function onClose(code: number) {
      cleanup();
      resolve({ code, at: performance.now() });
    }
    socket.once("close", onClose);
  });
}

async function openSocket(origin: string, extra: Record<string, string> = {}) {
  const socket = new WebSocket(
    address.replace("http:", "ws:") + "/api/v1/realtime",
    { headers: { origin, ...extra } },
  );
  sockets.push(socket);
  socket.on("error", () => {});
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error("Socket open timed out"));
    }, 3000);
    socket.once("open", () => {
      clearTimeout(timer);
      resolve();
    });
    socket.once("error", () => {
      clearTimeout(timer);
      reject(new Error("Socket open failed"));
    });
  });
  return socket;
}

async function visitorConversation() {
  const { actor: member } = await db.member();
  const site = await new WorkspacesService(db.pool).createSite(member, {
    name: "Privacy realtime",
    origin: "https://publisher.example.test",
  });
  const visitors = new VisitorService(db.pool, db.auth, db.config);
  const session = await visitors.createSession(
    site.public_key,
    "https://publisher.example.test",
  );
  const actor = await visitors.authenticate(session.token);
  const created = await new ConversationsService(db.pool).createConversation(
    actor,
    {
      first_message: {
        client_message_id: randomUUID(),
        body: "Privacy barrier",
        attachment_ids: [],
      },
    },
    randomUUID(),
  );
  const visitorId = (
    await db.root.query("SELECT visitor_id FROM visitor_sessions WHERE id=$1", [
      actor.sessionId,
    ])
  ).rows[0].visitor_id as string;
  return {
    session,
    conversationId: created.conversation.id as string,
    visitorId,
  };
}

async function ticket(token: string) {
  const response = await app.inject({
    method: "POST",
    url: "/api/v1/widget/ws-ticket",
    headers: {
      origin: db.config.widgetUrl,
      authorization: `Bearer ${token}`,
    },
    payload: {},
  });
  expect(response.statusCode).toBe(201);
  return response.json().ticket as string;
}

async function subscribedVisitor() {
  const fixture = await visitorConversation();
  const socket = await openSocket(db.config.widgetUrl);
  const ready = packet(socket, "ready");
  socket.send(
    JSON.stringify({
      type: "authenticate",
      ticket: await ticket(fixture.session.token),
      conversation_id: fixture.conversationId,
    }),
  );
  await ready;
  const cursor = packet(socket, "cursor", fixture.conversationId);
  socket.send(
    JSON.stringify({
      type: "subscribe",
      conversation_id: fixture.conversationId,
    }),
  );
  const history = await cursor;
  expect(history.public_seq).toBe("1");
  expect(history.body).toBeUndefined();
  return { ...fixture, socket };
}

async function expectRevoked(
  socket: WebSocket,
  committed: Promise<{ at: number; code: number }>,
) {
  const started = performance.now();
  const closed = await committed;
  expect(closed.at).toBeGreaterThanOrEqual(started);
  expect(closed.at - started).toBeLessThanOrEqual(1000);
  expect(closed.code).toBe(1008);
  expect(socket.readyState).toBe(WebSocket.CLOSED);
}

test("a direct visitor deletion closes the subscribed socket within 1s without NOTIFY", async () => {
  const fixture = await subscribedVisitor();
  const committed = watchClose(fixture.socket);
  await db.root.query("UPDATE visitors SET deleted_at=now() WHERE id=$1", [
    fixture.visitorId,
  ]);
  await expectRevoked(fixture.socket, committed);
});

test("a workspace deletion closes an authenticated member socket with no subscriptions within 1s", async () => {
  const { actor } = await db.member();
  const email = (
    await db.root.query('SELECT email FROM "user" WHERE id=$1', [actor.userId])
  ).rows[0].email as string;
  const login = await app.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    headers: { origin: db.config.publicUrl },
    payload: { email, password: "Strong-fixture-password!42" },
  });
  expect(login.statusCode).toBe(200);
  const cookie = login.cookies
    .map((item) => `${item.name}=${item.value}`)
    .join(";");
  const socket = await openSocket(db.config.publicUrl, { cookie });
  const ready = packet(socket, "ready");
  socket.send(
    JSON.stringify({ type: "authenticate", workspace_id: actor.workspaceId }),
  );
  await ready;
  const committed = watchClose(socket);
  await db.root.query(
    "UPDATE workspaces SET lifecycle='deleting' WHERE id=$1",
    [actor.workspaceId],
  );
  await expectRevoked(socket, committed);
});

test("a blocked privacy metadata read still revokes a fresh visitor socket within 1s", async () => {
  const fixture = await subscribedVisitor();
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 150);
  });
  holder = await db.root.connect();
  const committed = watchClose(fixture.socket);
  try {
    await holder.query("BEGIN");
    await holder.query("LOCK TABLE visitors IN ACCESS EXCLUSIVE MODE");
    await expectRevoked(fixture.socket, committed);
  } finally {
    await releaseHolder();
  }
});
