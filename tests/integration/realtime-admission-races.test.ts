import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import { WebSocket } from "ws";
import Fastify, { type FastifyInstance } from "fastify";
import { expect, test } from "vitest";
import {
  createAuth,
  registerAuth,
  type AuthInstance,
} from "../../apps/api/src/plugins/auth.js";
import { registerRealtime } from "../../apps/api/src/plugins/realtime.js";
import type { Actor } from "../../packages/contracts/src/common.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { attachmentDatabase } from "../../tests/fixtures/attachment-database.js";

const RACE_MS = 4000;

function closeDiagnostic(code: number, reason: Buffer, stage: string) {
  return `${code} ${reason.toString("utf8")} ${stage}`;
}

function wait(ms: number) {
  return new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });
}

function untilSignal(signal: Promise<void>, late: () => string) {
  const promise = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(late())), RACE_MS);
    timer.unref?.();
    signal.then(() => {
      clearTimeout(timer);
      resolve();
    });
  });
  promise.catch(() => {});
  return promise;
}

function gate() {
  let release = () => {};
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

function sessionCookie(response: {
  cookies: { name: string; value: string }[];
  headers: { "set-cookie"?: string | string[] | number };
}) {
  const parsed = response.cookies
    .map((cookie) => `${cookie.name}=${cookie.value}`)
    .join("; ");
  if (parsed) return parsed;
  const raw = response.headers["set-cookie"];
  const lines = Array.isArray(raw) ? raw : typeof raw === "string" ? [raw] : [];
  return lines
    .map((line) => line.split(";", 1)[0] ?? "")
    .filter(Boolean)
    .join("; ");
}

function holdSecondGetSession(
  auth: AuthInstance,
  hold: Promise<void>,
  entered: () => void,
) {
  let seen = 0;
  return new Proxy(auth, {
    get(target, prop, receiver) {
      if (prop !== "api") return Reflect.get(target, prop, receiver);
      return new Proxy(target.api, {
        get(api, key, apiReceiver) {
          if (key !== "getSession") return Reflect.get(api, key, apiReceiver);
          return async (
            input: Parameters<AuthInstance["api"]["getSession"]>[0],
          ) => {
            const result = await api.getSession(input);
            seen += 1;
            if (seen === 2) {
              entered();
              await hold;
            }
            return result;
          };
        },
      });
    },
  });
}

class HeldChat extends ConversationsService {
  private readonly seen = new Map<string, number>();
  private readonly gate: Promise<void>;
  release: () => void = () => {};
  entered: () => void = () => {};
  constructor(pool: Pool, hashingKey: string) {
    super(pool, { hashingKey });
    this.gate = new Promise<void>((resolve) => {
      this.release = resolve;
    });
  }
  override async getConversation(actor: Actor, id: string) {
    const row = await super.getConversation(actor, id);
    const next = (this.seen.get(id) ?? 0) + 1;
    this.seen.set(id, next);
    if (next === 2) {
      this.entered();
      await this.gate;
    }
    return row;
  }
}

async function resolvedPair(db: ReturnType<typeof attachmentDatabase>) {
  const member = (await db.member()).actor;
  const site = await new WorkspacesService(db.pool).createSite(member, {
    name: "Admission races",
    origin: "https://publisher.example.test",
  });
  const visitors = new VisitorService(db.pool, db.auth, db.config);
  const session = await visitors.createSession(
    site.public_key,
    "https://publisher.example.test",
  );
  const actor = await visitors.authenticate(session.token);
  const chat = new ConversationsService(db.pool);
  const ids: string[] = [];
  for (let i = 0; i < 2; i++) {
    const created = await chat.createConversation(
      actor,
      {
        first_message: {
          client_message_id: randomUUID(),
          body: "Admission fixture",
          attachment_ids: [],
        },
      },
      randomUUID(),
    );
    await chat.status(
      member,
      created.conversation.id,
      "resolved",
      created.conversation.version,
    );
    ids.push(created.conversation.id);
  }
  const email = (
    await db.root.query('SELECT email FROM "user" WHERE id=$1', [member.userId])
  ).rows[0].email as string;
  return { member, email, ids };
}

async function memberCookie(
  app: FastifyInstance,
  db: ReturnType<typeof attachmentDatabase>,
  email: string,
) {
  const login = await app.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    headers: { origin: db.config.publicUrl },
    payload: { email, password: "Strong-fixture-password!42" },
  });
  if (login.statusCode !== 200) throw new Error(`sign-in ${login.statusCode}`);
  const cookie = sessionCookie(login);
  if (!cookie) throw new Error(`sign-in ${login.statusCode}`);
  return cookie;
}

function openMemberSocket(
  address: string,
  origin: string,
  cookie: string,
  stage: () => string,
) {
  const socket = new WebSocket(
    address.replace("http:", "ws:") + "/api/v1/realtime",
    {
      headers: { origin, cookie },
    },
  );
  let closed: string | undefined;
  socket.on("error", () => {});
  socket.on("close", (code, reason) => {
    closed = closeDiagnostic(code, reason, stage());
  });
  const opened = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(closed ?? "upgrade timed out"));
    }, RACE_MS);
    timer.unref?.();
    function cleanup() {
      clearTimeout(timer);
      socket.off("open", onOpen);
    }
    function onOpen() {
      cleanup();
      resolve();
    }
    socket.once("open", onOpen);
  });
  opened.catch(() => {});
  return {
    socket,
    opened,
    closed: () => closed,
  };
}

function untilReady(socket: WebSocket, closed: () => string | undefined) {
  const promise = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(closed() ?? "ready timed out"));
    }, RACE_MS);
    timer.unref?.();
    function cleanup() {
      clearTimeout(timer);
      socket.off("message", onMessage);
      socket.off("close", onClose);
    }
    function onMessage(raw: import("ws").RawData) {
      let type = "";
      try {
        type = JSON.parse(raw.toString()).type;
      } catch {
        return;
      }
      if (type !== "ready") return;
      cleanup();
      resolve("ready");
    }
    function onClose() {
      cleanup();
      resolve(closed() ?? "socket closed");
    }
    socket.on("message", onMessage);
    socket.on("close", onClose);
  });
  promise.catch(() => {});
  return promise;
}

function untilTyping(
  socket: WebSocket,
  conversationId: string,
  closed: () => string | undefined,
) {
  const promise = new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      fail(closed() ?? "typing timed out");
    }, RACE_MS);
    timer.unref?.();
    function cleanup() {
      clearTimeout(timer);
      socket.off("message", onMessage);
      socket.off("close", onClose);
    }
    function fail(message: string) {
      cleanup();
      reject(new Error(message));
    }
    function onMessage(raw: import("ws").RawData) {
      let data: { type?: string; conversation_id?: string };
      try {
        data = JSON.parse(raw.toString());
      } catch {
        return;
      }
      if (
        data.type !== "typing.updated" ||
        data.conversation_id !== conversationId
      )
        return;
      cleanup();
      resolve();
    }
    function onClose() {
      fail(closed() ?? "socket closed");
    }
    if (socket.readyState !== WebSocket.OPEN) {
      fail(closed() ?? "socket closed");
      return;
    }
    socket.on("message", onMessage);
    socket.on("close", onClose);
  });
  promise.catch(() => {});
  return promise;
}

function untilClosed(
  socket: WebSocket,
  stage: () => string,
  already: () => string | undefined,
) {
  if (socket.readyState !== WebSocket.OPEN)
    return Promise.resolve(already() ?? "socket closed");
  const promise = new Promise<string>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error(already() ?? "close timed out"));
    }, RACE_MS);
    timer.unref?.();
    function cleanup() {
      clearTimeout(timer);
      socket.off("close", onClose);
    }
    function onClose(code: number, reason: Buffer) {
      cleanup();
      resolve(closeDiagnostic(code, reason, stage()));
    }
    socket.on("close", onClose);
  });
  promise.catch(() => {});
  return promise;
}

test("member ready survives the second real session lookup", async () => {
  const db = attachmentDatabase();
  const held = gate();
  const started = gate();
  let app: FastifyInstance | undefined;
  let socket: WebSocket | undefined;
  let stage = "connect";
  try {
    await db.start();
    const { member, email } = await resolvedPair(db);
    const auth = createAuth(db.auth, db.config);
    app = Fastify({ logger: false });
    await registerAuth(app, db.config, db.auth, auth);
    await registerRealtime(
      app,
      db.config,
      holdSecondGetSession(auth, held.promise, started.release),
      db.auth,
      db.pool,
    );
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const cookie = await memberCookie(app, db, email);
    const connection = openMemberSocket(
      address,
      db.config.publicUrl,
      cookie,
      () => stage,
    );
    socket = connection.socket;
    await connection.opened;
    const ready = untilReady(socket, connection.closed);
    socket.send(
      JSON.stringify({
        type: "authenticate",
        workspace_id: member.workspaceId,
      }),
    );
    await untilSignal(
      started.promise,
      () => connection.closed() ?? "session lookup timed out",
    );
    stage = "held";
    await wait(120);
    stage = "released";
    held.release();
    expect(await ready).toBe("ready");
    expect(socket.readyState).toBe(WebSocket.OPEN);
  } finally {
    held.release();
    socket?.terminate();
    await app?.close();
    await db.stop();
  }
}, 60_000);

test("ephemeral snapshot during hint does not close the next subscribe", async () => {
  const db = attachmentDatabase();
  let app: FastifyInstance | undefined;
  let socket: WebSocket | undefined;
  let chat: HeldChat | undefined;
  let stage = "connect";
  try {
    await db.start();
    const { member, email, ids } = await resolvedPair(db);
    const first = ids[0]!;
    const second = ids[1]!;
    const auth = createAuth(db.auth, db.config);
    chat = new HeldChat(db.pool, db.config.hashingKey);
    const hintEntered = gate();
    chat.entered = hintEntered.release;
    app = Fastify({ logger: false });
    await registerAuth(app, db.config, db.auth, auth);
    await registerRealtime(app, db.config, auth, db.auth, db.pool, chat);
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const cookie = await memberCookie(app, db, email);
    const connection = openMemberSocket(
      address,
      db.config.publicUrl,
      cookie,
      () => stage,
    );
    socket = connection.socket;
    await connection.opened;
    const ready = untilReady(socket, connection.closed);
    socket.send(
      JSON.stringify({
        type: "authenticate",
        workspace_id: member.workspaceId,
      }),
    );
    expect(await ready).toBe("ready");
    stage = "subscribe";
    socket.send(JSON.stringify({ type: "subscribe", conversation_id: first }));
    await untilSignal(
      hintEntered.promise,
      () => connection.closed() ?? "hint timed out",
    );
    stage = "hint";
    const firstTyping = untilTyping(socket, first, connection.closed);
    await db.root.query("SELECT pg_notify('osc_ephemeral', $1)", [
      JSON.stringify({
        workspace_id: member.workspaceId,
        conversation_id: first,
      }),
    ]);
    await firstTyping;
    stage = "snapshot";
    const secondTyping = untilTyping(socket, second, connection.closed);
    socket.send(JSON.stringify({ type: "subscribe", conversation_id: second }));
    stage = "released";
    chat.release();
    await secondTyping;
    expect(connection.closed()).toBeUndefined();
    expect(socket.readyState).toBe(WebSocket.OPEN);
  } finally {
    chat?.release();
    socket?.terminate();
    await app?.close();
    await db.stop();
  }
}, 60_000);

test("a second subscribe during a held hint closes instead of queueing", async () => {
  const db = attachmentDatabase();
  let app: FastifyInstance | undefined;
  let socket: WebSocket | undefined;
  let chat: HeldChat | undefined;
  let stage = "connect";
  try {
    await db.start();
    const { member, email, ids } = await resolvedPair(db);
    const auth = createAuth(db.auth, db.config);
    chat = new HeldChat(db.pool, db.config.hashingKey);
    const hintEntered = gate();
    chat.entered = hintEntered.release;
    app = Fastify({ logger: false });
    await registerAuth(app, db.config, db.auth, auth);
    await registerRealtime(app, db.config, auth, db.auth, db.pool, chat);
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const cookie = await memberCookie(app, db, email);
    const connection = openMemberSocket(
      address,
      db.config.publicUrl,
      cookie,
      () => stage,
    );
    socket = connection.socket;
    await connection.opened;
    const ready = untilReady(socket, connection.closed);
    socket.send(
      JSON.stringify({
        type: "authenticate",
        workspace_id: member.workspaceId,
      }),
    );
    expect(await ready).toBe("ready");
    stage = "subscribe";
    socket.send(JSON.stringify({ type: "subscribe", conversation_id: ids[0] }));
    await untilSignal(
      hintEntered.promise,
      () => connection.closed() ?? "hint timed out",
    );
    stage = "hint";
    const firstTyping = untilTyping(socket, ids[0]!, connection.closed);
    await db.root.query("SELECT pg_notify('osc_ephemeral', $1)", [
      JSON.stringify({
        workspace_id: member.workspaceId,
        conversation_id: ids[0],
      }),
    ]);
    await firstTyping;
    stage = "overflow";
    const closed = untilClosed(socket, () => stage, connection.closed);
    socket.send(JSON.stringify({ type: "subscribe", conversation_id: ids[1] }));
    socket.send(
      JSON.stringify({ type: "subscribe", conversation_id: randomUUID() }),
    );
    expect(await closed).toMatch(/^1008 /);
  } finally {
    chat?.release();
    socket?.terminate();
    await app?.close();
    await db.stop();
  }
}, 60_000);

test("subscribe during the second session lookup is not queued", async () => {
  const db = attachmentDatabase();
  const held = gate();
  const started = gate();
  let app: FastifyInstance | undefined;
  let socket: WebSocket | undefined;
  let stage = "connect";
  try {
    await db.start();
    const { member, email, ids } = await resolvedPair(db);
    const auth = createAuth(db.auth, db.config);
    app = Fastify({ logger: false });
    await registerAuth(app, db.config, db.auth, auth);
    await registerRealtime(
      app,
      db.config,
      holdSecondGetSession(auth, held.promise, started.release),
      db.auth,
      db.pool,
    );
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const cookie = await memberCookie(app, db, email);
    const connection = openMemberSocket(
      address,
      db.config.publicUrl,
      cookie,
      () => stage,
    );
    socket = connection.socket;
    await connection.opened;
    const ready = untilReady(socket, connection.closed);
    socket.send(
      JSON.stringify({
        type: "authenticate",
        workspace_id: member.workspaceId,
      }),
    );
    await untilSignal(
      started.promise,
      () => connection.closed() ?? "session lookup timed out",
    );
    stage = "held";
    const closed = untilClosed(socket, () => stage, connection.closed);
    socket.send(JSON.stringify({ type: "subscribe", conversation_id: ids[0] }));
    expect(await closed).toMatch(/^1008 /);
    expect(await ready).not.toBe("ready");
  } finally {
    held.release();
    socket?.terminate();
    await app?.close();
    await db.stop();
  }
}, 60_000);
