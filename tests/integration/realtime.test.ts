import { beforeAll, test, expect } from "vitest";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { WebSocket } from "ws";
import { buildApp } from "../../apps/api/src/app.js";
import { migrate } from "../../packages/db/src/migrate.js";
import { testConfig } from "../../packages/test-support/src/config.js";
import { memberFixture } from "../../packages/test-support/src/fixtures.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
const c = testConfig();
beforeAll(() =>
  migrate(c.migrationUrl, [c.tenantUrl, c.authUrl, c.jobUrl, c.realtimeUrl]),
);
function packet(ws: WebSocket, type: string) {
  return new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", onMessage);
      reject(new Error(`Missing ${type}`));
    }, 5000);
    function onMessage(data: any) {
      const p = JSON.parse(data.toString());
      if (p.type === type) {
        clearTimeout(timer);
        ws.off("message", onMessage);
        resolve(p);
      }
    }
    ws.on("message", onMessage);
  });
}
test("a committed message on a second API process produces an authorised websocket cursor hint", async () => {
  const f = await memberFixture(),
    pool = new Pool({ connectionString: c.tenantUrl });
  const site = await new WorkspacesService(pool).createSite(f.actor, {
    name: "Realtime",
    origin: "http://localhost:5173",
  });
  await pool.end();
  const a = await buildApp(c),
    b = await buildApp(c);
  let ws: WebSocket | undefined;
  try {
    const address = await a.listen({ host: "127.0.0.1", port: 0 });
    await b.ready();
    const session = (
      await b.inject({
        method: "POST",
        url: "/api/v1/widget/sessions",
        headers: { origin: "http://localhost:5173" },
        payload: { site_key: site.public_key },
      })
    ).json();
    const headers = {
      origin: c.widgetUrl,
      authorization: `Bearer ${session.token}`,
    };
    const created = (
      await b.inject({
        method: "POST",
        url: "/api/v1/widget/conversations",
        headers: { ...headers, "idempotency-key": randomUUID() },
        payload: {
          first_message: {
            client_message_id: randomUUID(),
            body: "One",
            attachment_ids: [],
          },
        },
      })
    ).json();
    const ticketResponse = await b.inject({
      method: "POST",
      url: "/api/v1/widget/ws-ticket",
      headers,
      payload: {},
    });
    expect(ticketResponse.statusCode).toBe(201);
    const ticket = ticketResponse.json().ticket;
    ws = new WebSocket(address.replace("http:", "ws:") + "/api/v1/realtime", {
      headers: { origin: c.widgetUrl },
    });
    await new Promise<void>((resolve, reject) => {
      ws!.once("open", resolve);
      ws!.once("error", reject);
    });
    const ready = packet(ws, "ready");
    ws.send(
      JSON.stringify({
        type: "authenticate",
        ticket,
        conversation_id: created.conversation.id,
      }),
    );
    await ready;
    const hint = packet(ws, "cursor");
    expect(
      (
        await b.inject({
          method: "POST",
          url: `/api/v1/widget/conversations/${created.conversation.id}/messages`,
          headers,
          payload: {
            client_message_id: randomUUID(),
            body: "Two",
            attachment_ids: [],
          },
        })
      ).statusCode,
    ).toBe(201);
    const data = await hint;
    expect(data.conversation_id).toBe(created.conversation.id);
    expect(data.public_seq).toBe("2");
    expect(data.seq).toBeUndefined();
    expect(data.body).toBeUndefined();
  } finally {
    ws?.terminate();
    await a.close();
    await b.close();
  }
});
