import { randomUUID } from "node:crypto";
import { expect, test, vi } from "vitest";
import { WebSocket, type RawData } from "ws";
import { buildApp } from "../../apps/api/src/app.js";
import { RealtimeCredentials } from "../../apps/api/src/plugins/realtime-credentials.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";

function packet(socket: WebSocket, type: string) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off("message", listen);
      reject(new Error(`Missing ${type}`));
    }, 6000);
    function listen(raw: RawData) {
      if (JSON.parse(raw.toString()).type !== type) return;
      clearTimeout(timer);
      socket.off("message", listen);
      resolve();
    }
    socket.on("message", listen);
  });
}

test("unchanged cursor polls avoid redundant lease renewals while idle session revocation still closes the socket", async () => {
  const db = attachmentDatabase();
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  let ws: WebSocket | undefined;
  const renewTimes: number[] = [];
  const original = RealtimeCredentials.prototype.renew;
  const renew = vi
    .spyOn(RealtimeCredentials.prototype, "renew")
    .mockImplementation(async function (this: RealtimeCredentials, id: string) {
      renewTimes.push(performance.now());
      return original.call(this, id);
    });
  try {
    await db.start();
    const owner = (await db.member()).actor;
    const site = await new WorkspacesService(db.pool).createSite(owner, {
      name: "Idle poll",
      origin: "https://idle.example.test",
    });
    const visitors = new VisitorService(db.pool, db.auth, db.config);
    const session = await visitors.createSession(
      site.public_key,
      "https://idle.example.test",
    );
    const actor = await visitors.authenticate(session.token);
    const conversation = await new ConversationsService(
      db.pool,
    ).createConversation(
      actor,
      {
        first_message: {
          client_message_id: randomUUID(),
          body: "Initial cursor",
          attachment_ids: [],
        },
      },
      randomUUID(),
    );
    app = await buildApp(db.config, new Map());
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const ticket = (
      await app.inject({
        method: "POST",
        url: "/api/v1/widget/ws-ticket",
        headers: {
          origin: db.config.widgetUrl,
          authorization: `Bearer ${session.token}`,
        },
        payload: {},
      })
    ).json().ticket;
    ws = new WebSocket(`${address.replace("http:", "ws:")}/api/v1/realtime`, {
      headers: { origin: db.config.widgetUrl },
    });
    await new Promise<void>((resolve, reject) => {
      ws!.once("open", resolve);
      ws!.once("error", reject);
    });
    const ready = packet(ws, "ready");
    const firstCursor = packet(ws, "cursor");
    ws.send(
      JSON.stringify({
        type: "authenticate",
        ticket,
        conversation_id: conversation.conversation.id,
      }),
    );
    await ready;
    await firstCursor;
    // Exclude initial cursor authorization. A six-second observation can cross
    // two per-connection deadlines, but idle renewals must not form duplicates.
    const previous = performance.now();
    await new Promise((resolve) => setTimeout(resolve, 6000));
    expect(ws.readyState).toBe(WebSocket.OPEN);
    const observed = renewTimes.filter((time) => time > previous + 250);
    expect(observed.length).toBeGreaterThanOrEqual(1);
    for (let i = 1; i < observed.length; i++)
      expect(observed[i]! - observed[i - 1]!).toBeGreaterThanOrEqual(4000);
    const closed = new Promise<number>((resolve, reject) => {
      const timer = setTimeout(
        () => reject(new Error("Idle revoked session remained open")),
        5500,
      );
      ws!.once("close", (code) => {
        clearTimeout(timer);
        resolve(code);
      });
    });
    await db.root.query(
      "UPDATE visitor_sessions SET revoked_at=now() WHERE id=$1",
      [actor.sessionId],
    );
    expect(await closed).toBe(1008);
  } finally {
    renew.mockRestore();
    ws?.terminate();
    await app?.close();
    await db.stop();
  }
}, 30000);

test("idle connections admitted at different times do not renew in one global burst", async () => {
  const db = attachmentDatabase();
  let app: Awaited<ReturnType<typeof buildApp>> | undefined;
  const sockets: WebSocket[] = [];
  const firstRenewals = new Map<string, number>();
  const original = RealtimeCredentials.prototype.renew;
  const renew = vi
    .spyOn(RealtimeCredentials.prototype, "renew")
    .mockImplementation(async function (this: RealtimeCredentials, id: string) {
      if (!firstRenewals.has(id)) firstRenewals.set(id, performance.now());
      return original.call(this, id);
    });
  try {
    await db.start();
    const owner = (await db.member()).actor;
    const site = await new WorkspacesService(db.pool).createSite(owner, {
      name: "Phase",
      origin: "https://phase.example.test",
    });
    const visitors = new VisitorService(db.pool, db.auth, db.config);
    app = await buildApp(db.config, new Map());
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    async function connect() {
      const session = await visitors.createSession(
        site.public_key,
        "https://phase.example.test",
      );
      const ticket = (
        await app!.inject({
          method: "POST",
          url: "/api/v1/widget/ws-ticket",
          headers: {
            origin: db.config.widgetUrl,
            authorization: `Bearer ${session.token}`,
          },
          payload: {},
        })
      ).json().ticket;
      const socket = new WebSocket(
        `${address.replace("http:", "ws:")}/api/v1/realtime`,
        { headers: { origin: db.config.widgetUrl } },
      );
      sockets.push(socket);
      await new Promise<void>((resolve, reject) => {
        socket.once("open", resolve);
        socket.once("error", reject);
      });
      const ready = packet(socket, "ready");
      // No conversation: only the independent idle credential timer renews.
      socket.send(JSON.stringify({ type: "authenticate", ticket }));
      await ready;
    }
    await connect();
    await new Promise((resolve) => setTimeout(resolve, 1200));
    await connect();
    await new Promise((resolve) => setTimeout(resolve, 5300));
    expect(
      sockets.every((socket) => socket.readyState === WebSocket.OPEN),
    ).toBe(true);
    expect(firstRenewals.size).toBe(2);
    const values = [...firstRenewals.values()].sort((a, b) => a - b);
    expect(values[1]! - values[0]!).toBeGreaterThanOrEqual(700);
  } finally {
    renew.mockRestore();
    for (const socket of sockets) socket.terminate();
    await app?.close();
    await db.stop();
  }
}, 20000);
