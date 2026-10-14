import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { AppConfig } from "../../packages/contracts/src/config.js";
import type { TransferRuntime } from "../../apps/api/src/transfer-runtime.js";
import { ProjectTransferReadAuthority } from "../../packages/adapters/src/portability/transfer/read-authority.js";
import { SafeTransferHttps } from "../../packages/adapters/src/portability/transfer/safe-https.js";
import { registerTransferReadAuthority } from "../../apps/api/src/routes/transfer-authority.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { memberFixture } from "../../packages/test-support/src/fixtures.js";
import { withTransferTls } from "../portability/helpers/transfer-tls.js";

const UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const SITE_ORIGIN = "http://localhost:6433";

type BoundFixture = {
  sourceWorkspace: string;
  targetWorkspace: string;
};

const bySource = new Map<string, BoundFixture>();

export type PortabilityBrowserAuthority = {
  origin: string;
  https: SafeTransferHttps;
  stop(): Promise<void>;
};

export function startPortabilityBrowserAuthority(
  config: AppConfig,
  jobs: Pool,
  auth: Pool,
  transfer: TransferRuntime,
): Promise<PortabilityBrowserAuthority> {
  return new Promise((resolveStart, rejectStart) => {
    let releaseHold = () => {};
    const hold = new Promise<void>((resolve) => {
      releaseHold = resolve;
    });
    let settled = false;
    const task = withTransferTls(async (tls) => {
      try {
        const gates = transfer.gates;
        const journal = transfer.journal;
        const privacy = config.privacyJournal;
        const gateJournal = config.transferJournal;
        if (!gates || !journal || !privacy || !gateJournal)
          throw new Error("INVALID_TRANSFER_CONFIGURATION");
        const authority = new ProjectTransferReadAuthority(
          jobs,
          auth,
          gates,
          journal,
          {
            originId: privacy.originId,
            ledgerId: privacy.ledgerId,
            requiredFrom: privacy.requiredFrom,
            gateLedgerId: gateJournal.ledgerId,
            gateRequiredFrom: gateJournal.requiredFrom,
            hashingKey: config.hashingKey,
          },
        );
        await registerTransferReadAuthority(tls.app, authority);
        await tls.app.listen({ host: "127.0.0.1", port: 0 });
        const https = new SafeTransferHttps({
          resolve: async () => [{ address: "8.8.8.8", family: 4 }],
          request: tls.request,
        });
        const started: PortabilityBrowserAuthority = {
          origin: tls.origin,
          https,
          stop: async () => {
            releaseHold();
            await task;
          },
        };
        settled = true;
        resolveStart(started);
        await hold;
      } catch (error) {
        if (!settled) rejectStart(error);
        throw error;
      }
    });
    task.catch((error: unknown) => {
      if (!settled) rejectStart(error);
    });
  });
}

export async function createPortabilityBrowserFixture(
  config: AppConfig,
  db: { auth: Pool; root: Pool },
  tenants: Pool,
) {
  const owner = await memberFixture("owner", undefined, config);
  const site = await new WorkspacesService(tenants).createSite(owner.actor, {
    name: "Portable",
    origin: SITE_ORIGIN,
  });
  const visitors = new VisitorService(tenants, db.auth, config);
  const session = await visitors.createSession(site.public_key, SITE_ORIGIN);
  const visitor = await visitors.authenticate(session.token);
  const conversation = await new ConversationsService(
    tenants,
  ).createConversation(
    visitor,
    {
      first_message: {
        client_message_id: randomUUID(),
        body: "Portable browser message",
        attachment_ids: [],
      },
    },
    randomUUID(),
  );
  const created = await db.auth.query(
    "SELECT create_workspace($1, $2, $3) AS id",
    [owner.actor.userId, "Portable target", "selfhosted"],
  );
  const targetWorkspace = created.rows[0].id as string;
  const sourceWorkspace = owner.actor.workspaceId;
  bySource.set(sourceWorkspace, { sourceWorkspace, targetWorkspace });
  return {
    email: owner.email,
    password: owner.password,
    sourceWorkspace,
    targetWorkspace,
    siteId: site.id as string,
    conversationId: conversation.conversation.id as string,
    visitorId: visitor.visitorId,
  };
}

async function count(pool: Pool, sql: string, id: string): Promise<number> {
  const result = await pool.query(sql, [id]);
  return result.rows[0].n as number;
}

export async function inspectPortabilityBrowserFixture(
  db: { auth: Pool; root: Pool },
  sourceWorkspace: string,
) {
  if (!UUID.test(sourceWorkspace))
    throw new Error("UNKNOWN_PORTABILITY_FIXTURE");
  const known = bySource.get(sourceWorkspace);
  if (!known) throw new Error("UNKNOWN_PORTABILITY_FIXTURE");
  const sourceLife = await db.root.query(
    "SELECT lifecycle FROM workspaces WHERE id = $1",
    [known.sourceWorkspace],
  );
  const targetLife = await db.root.query(
    "SELECT lifecycle FROM workspaces WHERE id = $1",
    [known.targetWorkspace],
  );
  return {
    sourceLifecycle: sourceLife.rows[0].lifecycle as string,
    targetLifecycle: targetLife.rows[0].lifecycle as string,
    sourceMessages: await count(
      db.root,
      "SELECT count(*)::int AS n FROM messages WHERE workspace_id = $1",
      known.sourceWorkspace,
    ),
    targetMessages: await count(
      db.root,
      "SELECT count(*)::int AS n FROM messages WHERE workspace_id = $1",
      known.targetWorkspace,
    ),
    targetOwnerCount: await count(
      db.root,
      "SELECT count(*)::int AS n FROM memberships WHERE workspace_id = $1 AND role = 'owner'",
      known.targetWorkspace,
    ),
  };
}
