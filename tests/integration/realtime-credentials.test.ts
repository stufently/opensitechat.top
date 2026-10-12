import { beforeAll, afterAll, test, expect } from "vitest";
import { WebSocket } from "ws";
import type { FastifyInstance } from "fastify";
import { Pool } from "pg";
import { randomUUID } from "node:crypto";
import { RealtimeCredentials } from "../../apps/api/src/plugins/realtime-credentials.js";
import { buildApp } from "../../apps/api/src/app.js";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
const db = attachmentDatabase();
// Exercise the iframe boundary with a different origin from the dashboard.
db.config.widgetUrl = "http://localhost:4001";
let a: FastifyInstance, b: FastifyInstance, addressA: string, addressB: string;
beforeAll(async () => {
  await db.start();
  a = await buildApp(db.config, new Map());
  b = await buildApp(db.config, new Map());
  addressA = await a.listen({ host: "127.0.0.1", port: 0 });
  addressB = await b.listen({ host: "127.0.0.1", port: 0 });
});
afterAll(async () => {
  await Promise.all([a?.close(), b?.close()]);
  await db.stop();
});
async function fixture() {
  const member = (await db.member()).actor,
    site = await new WorkspacesService(db.pool).createSite(member, {
      name: "Realtime tickets",
      origin: "https://publisher.example.test",
    }),
    visitors = new VisitorService(db.pool, db.auth, db.config),
    session = await visitors.createSession(
      site.public_key,
      "https://publisher.example.test",
    );
  return {
    member,
    site,
    session,
    actor: await visitors.authenticate(session.token),
  };
}
async function ticket(token: string, app = a) {
  const result = await app.inject({
    method: "POST",
    url: "/api/v1/widget/ws-ticket",
    headers: { origin: db.config.widgetUrl, authorization: `Bearer ${token}` },
    payload: {},
  });
  expect(result.statusCode).toBe(201);
  expect(typeof result.json().ticket).toBe("string");
  expect(typeof result.json().expires_at).toBe("string");
  expect(Date.parse(result.json().expires_at) - Date.now()).toBeGreaterThan(
    55000,
  );
  expect(Date.parse(result.json().expires_at) - Date.now()).toBeLessThanOrEqual(
    60000,
  );
  expect(result.headers["cache-control"]).toBe("no-store");
  return result.json().ticket as string;
}
async function connect(
  address: string,
  credential: Record<string, string>,
  extraHeaders: Record<string, string> = {},
) {
  const socket = new WebSocket(
    address.replace("http:", "ws:") + "/api/v1/realtime",
    {
      headers: {
        origin: credential.workspace_id
          ? db.config.publicUrl
          : db.config.widgetUrl,
        ...extraHeaders,
      },
    },
  );
  const result = new Promise<"ready" | "closed">((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error("Socket authentication timed out")),
      5000,
    );
    socket.on("message", (raw) => {
      if (JSON.parse(raw.toString()).type === "ready") {
        clearTimeout(timer);
        resolve("ready");
      }
    });
    socket.on("close", () => {
      clearTimeout(timer);
      resolve("closed");
    });
    socket.on("error", () => {
      clearTimeout(timer);
      resolve("closed");
    });
  });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  socket.send(JSON.stringify({ type: "authenticate", ...credential }));
  return { socket, result };
}

test("visitor WS ticket requires the exact iframe Origin and a live bearer session", async () => {
  const f = await fixture(),
    issued = await ticket(f.session.token);
  expect(issued).toMatch(/^[A-Za-z0-9_-]{43}$/);
  for (const origin of [
    undefined,
    db.config.publicUrl,
    "null",
    "https://untrusted.example.test",
  ]) {
    const response = await a.inject({
      method: "POST",
      url: "/api/v1/widget/ws-ticket",
      headers: {
        ...(origin ? { origin } : {}),
        authorization: `Bearer ${f.session.token}`,
      },
      payload: {},
    });
    expect(response.statusCode).toBe(403);
  }
  expect(
    (
      await a.inject({
        method: "POST",
        url: "/api/v1/widget/ws-ticket",
        headers: { origin: db.config.widgetUrl },
        payload: {},
      })
    ).statusCode,
  ).toBe(401);
  await db.root.query(
    "UPDATE visitor_sessions SET revoked_at=now() WHERE id=$1",
    [f.actor.sessionId],
  );
  expect(
    (
      await a.inject({
        method: "POST",
        url: "/api/v1/widget/ws-ticket",
        headers: {
          origin: db.config.widgetUrl,
          authorization: `Bearer ${f.session.token}`,
        },
        payload: {},
      })
    ).statusCode,
  ).toBe(401);
});

test("untrusted Origins and query credentials are rejected before the websocket upgrade", async () => {
  const cases: { origin?: string; query?: string }[] = [
    {},
    { origin: "null" },
    { origin: "https://foreign.example.test" },
    {
      origin: db.config.widgetUrl,
      query: "?ticket=not-a-ticket&ticket=second",
    },
  ];
  for (const entry of cases) {
    const socket = new WebSocket(
      addressA.replace("http:", "ws:") +
        "/api/v1/realtime" +
        (entry.query ?? ""),
      { headers: entry.origin ? { origin: entry.origin } : {} },
    );
    try {
      const status = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error("Upgrade did not settle")),
          5000,
        );
        const done = (code: number) => {
          clearTimeout(timer);
          resolve(code);
        };
        socket.once("open", () => done(101));
        socket.once("unexpected-response", (_request, response) => {
          response.resume();
          done(response.statusCode!);
        });
        socket.on("error", () => {});
      });
      expect(status).toBe(403);
    } finally {
      socket.terminate();
    }
  }
});

function socketPacket(
  socket: WebSocket,
  type: string,
  conversationId?: string,
) {
  return new Promise<Record<string, unknown>>((resolve, reject) => {
    const timer = setTimeout(() => {
      cleanup();
      reject(new Error("Expected socket packet was not received"));
    }, 5000);
    function cleanup() {
      clearTimeout(timer);
      socket.off("message", message);
    }
    function message(raw: import("ws").RawData) {
      const data = JSON.parse(raw.toString());
      if (
        data.type === type &&
        (!conversationId || data.conversation_id === conversationId)
      ) {
        cleanup();
        resolve(data);
      }
    }
    socket.on("message", message);
  });
}
function socketClosed(socket: WebSocket) {
  return new Promise<number>((resolve, reject) => {
    const timer = setTimeout(() => {
      socket.off("close", close);
      reject(new Error("Socket did not close"));
    }, 5000);
    function close(code: number) {
      clearTimeout(timer);
      resolve(code);
    }
    socket.once("close", close);
  });
}
test("members can subscribe to fifty conversations but the fifty-first closes; visitors cannot subscribe to a foreign conversation", async () => {
  const f = await fixture(),
    chat = new ConversationsService(db.pool),
    ids: string[] = [];
  for (let i = 0; i < 51; i++) {
    const created = await chat.createConversation(
      f.actor,
      {
        first_message: {
          client_message_id: randomUUID(),
          body: "Subscription fixture",
          attachment_ids: [],
        },
      },
      randomUUID(),
    );
    await chat.status(
      f.member,
      created.conversation.id,
      "resolved",
      created.conversation.version,
    );
    ids.push(created.conversation.id);
  }
  const email = (
    await db.root.query('SELECT email FROM "user" WHERE id=$1', [
      f.member.userId,
    ])
  ).rows[0].email;
  const login = await a.inject({
    method: "POST",
    url: "/api/auth/sign-in/email",
    headers: { origin: db.config.publicUrl },
    payload: { email, password: "Strong-fixture-password!42" },
  });
  expect(login.statusCode).toBe(200);
  const cookie = login.cookies
    .map((value) => `${value.name}=${value.value}`)
    .join(";");
  const member = await connect(
    addressA,
    { workspace_id: f.member.workspaceId },
    { cookie },
  );
  try {
    expect(await member.result).toBe("ready");
    for (const id of ids.slice(0, 50)) {
      const acknowledged = socketPacket(member.socket, "typing.updated", id);
      member.socket.send(
        JSON.stringify({ type: "subscribe", conversation_id: id }),
      );
      await acknowledged;
    }
    const closed = socketClosed(member.socket);
    member.socket.send(
      JSON.stringify({ type: "subscribe", conversation_id: ids[50] }),
    );
    expect(await closed).toBe(1008);
  } finally {
    member.socket.terminate();
  }
  const other = await fixture();
  const visitor = await connect(addressB, {
    ticket: await ticket(other.session.token),
  });
  try {
    expect(await visitor.result).toBe("ready");
    const closed = socketClosed(visitor.socket);
    visitor.socket.send(
      JSON.stringify({ type: "subscribe", conversation_id: ids[0] }),
    );
    expect(await closed).toBe(1008);
  } finally {
    visitor.socket.terminate();
  }
});

test("one ticket has exactly one winner when twenty sockets race across two instances", async () => {
  const f = await fixture(),
    issued = await ticket(f.session.token),
    connections = await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        connect(i % 2 ? addressA : addressB, { ticket: issued }),
      ),
    );
  try {
    const results = await Promise.all(connections.map((c) => c.result));
    expect(results.filter((r) => r === "ready")).toHaveLength(1);
    expect(results.filter((r) => r === "closed")).toHaveLength(19);
  } finally {
    connections.forEach((c) => {
      c.socket.terminate();
    });
  }
});

test("ten live connections per visitor session is shared across API replicas", async () => {
  const f = await fixture(),
    connections: Awaited<ReturnType<typeof connect>>[] = [];
  try {
    for (let i = 0; i < 11; i++) {
      const issued = await ticket(f.session.token, i % 2 ? b : a),
        connection = await connect(i % 2 ? addressB : addressA, {
          ticket: issued,
        });
      connections.push(connection);
      expect(await connection.result).toBe(i < 10 ? "ready" : "closed");
    }
  } finally {
    connections.forEach((c) => {
      c.socket.terminate();
    });
  }
});

test("expired and revoked-context tickets and long-lived socket tokens cannot authenticate", async () => {
  const f = await fixture();
  let issued = await ticket(f.session.token);
  await db.root.query(
    "UPDATE auth_ws_tickets SET expires_at=now()-interval'1 second' WHERE session_ref=$1",
    [f.actor.sessionId],
  );
  let connection = await connect(addressA, { ticket: issued });
  expect(await connection.result).toBe("closed");
  connection.socket.terminate();
  issued = await ticket(f.session.token);
  await db.root.query("UPDATE visitors SET blocked_at=now() WHERE id=$1", [
    f.actor.visitorId,
  ]);
  connection = await connect(addressB, { ticket: issued });
  expect(await connection.result).toBe("closed");
  connection.socket.terminate();
  connection = await connect(addressA, { token: f.session.token });
  expect(await connection.result).toBe("closed");
  connection.socket.terminate();
  for (const pool of [db.pool, db.jobs])
    await expect(
      pool.query("SELECT * FROM auth_ws_tickets"),
    ).rejects.toMatchObject({ code: "42501" });
});

test("an uncommitted renewal cannot admit an eleventh live lease across its former expiry", async () => {
  const auth = new Pool({ connectionString: db.config.authUrl, max: 3 });
  let delayCount = false,
    expiry = 0;
  // Keep Pool.query's callback-based internal connect intact. Delay only the
  // service's checked-out claim client at the selected statement boundary.
  const authBoundary = {
    query: auth.query.bind(auth),
    async connect() {
      const client = await auth.connect(),
        query = client.query.bind(client);
      if (delayCount)
        client.query = (async (sql: string, ...args: unknown[]) => {
          if (
            typeof sql === "string" &&
            sql.startsWith("SELECT count(*) AS count FROM auth_ws_leases")
          )
            await new Promise((resolve) =>
              setTimeout(resolve, Math.max(0, expiry + 50 - Date.now())),
            );
          return (query as (...values: unknown[]) => Promise<unknown>)(
            sql,
            ...args,
          );
        }) as typeof client.query;
      return client;
    },
  } as unknown as Pool;
  const service = new RealtimeCredentials(
    authBoundary,
    db.pool,
    db.config.hashingKey,
  );
  const scope = `lease-race:${randomUUID()}`;
  const leases = await Promise.all(
    Array.from({ length: 10 }, () => service.claim(scope)),
  );
  const first = leases[0]!;
  const blocker = await db.root.connect();
  let blockerReleased = false;
  let renewed: Promise<boolean> | undefined;
  try {
    await db.root.query(`CREATE FUNCTION osc_test_hold_ws_renew() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN IF NEW.connection_id='${first}'::uuid THEN PERFORM pg_advisory_xact_lock(88413); END IF; RETURN NEW; END $$`);
    await db.root.query(
      "CREATE TRIGGER osc_test_hold_ws_renew BEFORE UPDATE ON auth_ws_leases FOR EACH ROW EXECUTE FUNCTION osc_test_hold_ws_renew()",
    );
    expiry = (
      await db.root.query(
        "UPDATE auth_ws_leases SET expires_at=clock_timestamp()+interval'3 seconds' WHERE connection_id=$1 RETURNING expires_at",
        [first],
      )
    ).rows[0].expires_at.getTime();
    await blocker.query("BEGIN");
    await blocker.query("SELECT pg_advisory_xact_lock(88413)");
    renewed = service.renew(first);
    // Catch immediately; the final awaited assertion preserves any failure.
    void renewed.catch(() => {});
    const deadline = Date.now() + 2000;
    while (true) {
      const held = await db.root.query(
        "SELECT EXISTS(SELECT 1 FROM pg_stat_activity WHERE datname=current_database() AND query LIKE 'UPDATE auth_ws_leases SET expires_at%' AND wait_event='advisory') AS held",
      );
      if (held.rows[0].held) break;
      if (Date.now() > deadline)
        throw new Error(
          "Renewal did not reach the controlled database barrier",
        );
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    delayCount = true;
    const release = (async () => {
      await new Promise((resolve) =>
        setTimeout(resolve, Math.max(0, expiry + 300 - Date.now())),
      );
      await blocker.query("COMMIT");
      blockerReleased = true;
    })();
    const claimed = service.claim(scope).then(
      () => null,
      (error) => error.code as string,
    );
    const [result, renewal] = await Promise.all([claimed, renewed, release]);
    expect(renewal).toBe(true);
    expect(result).toBe("WS_CONNECTION_LIMIT");
    const live = await db.root.query(
      "SELECT count(*) AS count FROM auth_ws_leases WHERE scope_hash=(SELECT scope_hash FROM auth_ws_leases WHERE connection_id=$1) AND expires_at>clock_timestamp()",
      [first],
    );
    expect(Number(live.rows[0].count)).toBe(10);
  } finally {
    if (!blockerReleased) await blocker.query("ROLLBACK");
    blocker.release();
    if (renewed) await renewed.catch(() => {});
    await db.root.query(
      "DROP TRIGGER IF EXISTS osc_test_hold_ws_renew ON auth_ws_leases",
    );
    await db.root.query("DROP FUNCTION IF EXISTS osc_test_hold_ws_renew()");
    await auth.end();
  }
});
