import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { WebSocket } from "ws";
import { beforeAll, test, expect } from "vitest";
import { buildApp } from "../../apps/api/src/app.js";
import { migrate } from "../../packages/db/src/migrate.js";
import { testConfig } from "../../packages/test-support/src/config.js";
import { memberFixture } from "../../packages/test-support/src/fixtures.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import type { Actor } from "../../packages/contracts/src/common.js";
const c = testConfig();
beforeAll(() =>
  migrate(c.migrationUrl, [c.tenantUrl, c.authUrl, c.jobUrl, c.realtimeUrl]),
);
function packet(ws: WebSocket, type: string) {
  return new Promise<any>((resolve, reject) => {
    const timer = setTimeout(() => {
      ws.off("message", listen);
      reject(new Error(`Missing ${type}`));
    }, 5000);
    const listen = (raw: any) => {
      const p = JSON.parse(raw.toString());
      if (p.type === type) {
        clearTimeout(timer);
        ws.off("message", listen);
        resolve(p);
      }
    };
    ws.on("message", listen);
  });
}

test("a held receipt for subscription A cannot be labelled as newly subscribed conversation B", async () => {
  const f = await memberFixture(),
    pool = new Pool({ connectionString: c.tenantUrl }),
    authPool = new Pool({ connectionString: c.authUrl });
  let ws: WebSocket | undefined, release!: () => void, hit!: () => void;
  const held = new Promise<void>((resolve) => {
      release = resolve;
    }),
    entered = new Promise<void>((resolve) => {
      hit = resolve;
    });
  const site = await new WorkspacesService(pool).createSite(f.actor, {
    name: "Snapshots",
    origin: "http://localhost:5173",
  });
  const identity = new VisitorService(pool, authPool, c),
    chat = new ConversationsService(pool);
  async function create() {
    const session = await identity.createSession(
        site.public_key,
        "http://localhost:5173",
      ),
      actor = await identity.authenticate(session.token);
    const created = await chat.createConversation(
      actor,
      {
        first_message: {
          client_message_id: randomUUID(),
          body: "Snapshot",
          attachment_ids: [],
        },
      },
      randomUUID(),
    );
    return { actor, created };
  }
  const a = await create(),
    b = await create();
  await chat.updateReceipts(a.actor, a.created.conversation.id, {
    delivered_public_seq: "1",
    read_public_seq: "1",
  });
  let first = true;
  class HeldChat extends ConversationsService {
    override async getReceipts(actor: Actor, id: string) {
      const result = await super.getReceipts(actor, id);
      if (first && id === a.created.conversation.id) {
        first = false;
        hit();
        await held;
      }
      return result;
    }
  }
  const app = await buildApp(c, new Map(), undefined, {
    realtimeChat: new HeldChat(pool),
  });
  try {
    const address = await app.listen({ host: "127.0.0.1", port: 0 });
    const login = await app.inject({
      method: "POST",
      url: "/api/auth/sign-in/email",
      headers: { origin: c.publicUrl },
      payload: { email: f.email, password: f.password },
    });
    const cookie = login.cookies.map((x) => `${x.name}=${x.value}`).join(";");
    ws = new WebSocket(address.replace("http:", "ws:") + "/api/v1/realtime", {
      headers: { origin: c.publicUrl, cookie },
    });
    await new Promise<void>((resolve, reject) => {
      ws!.once("open", resolve);
      ws!.once("error", reject);
    });
    const received: any[] = [];
    ws.on("message", (raw) => received.push(JSON.parse(raw.toString())));
    const ready = packet(ws, "ready");
    ws.send(
      JSON.stringify({
        type: "authenticate",
        workspace_id: f.actor.workspaceId,
        conversation_id: a.created.conversation.id,
      }),
    );
    await ready;
    await entered;
    const subscribed = packet(ws, "cursor");
    ws.send(
      JSON.stringify({
        type: "subscribe",
        conversation_id: b.created.conversation.id,
      }),
    );
    await subscribed;
    const snapshot = packet(ws, "receipt.updated");
    release();
    await snapshot;
    expect(
      received.filter(
        (p) =>
          p.type === "receipt.updated" &&
          p.conversation_id === b.created.conversation.id,
      ),
    ).toEqual([
      expect.objectContaining({
        delivered_public_seq: "0",
        read_public_seq: "0",
      }),
    ]);
  } finally {
    release();
    ws?.terminate();
    await app.close();
    await pool.end();
    await authPool.end();
  }
});
