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
  const renew = vi.spyOn(RealtimeCredentials.prototype, "renew");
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
    // The initial catch-up establishes a cursor. During the next whole interval,
    // periodic auth must renew once, while an unchanged cursor sends no data.
    const previous = renew.mock.calls.length;
    await new Promise((resolve) => setTimeout(resolve, 6000));
    expect(ws.readyState).toBe(WebSocket.OPEN);
    expect(renew.mock.calls.length - previous).toBe(1);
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
