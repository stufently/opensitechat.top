import {
  commandKeyId,
  deletedCommandHash,
} from "../../packages/domain/src/privacy/tombstones.js";
import { randomUUID } from "node:crypto";
import { expect, test } from "vitest";
import { attachmentDatabase } from "../fixtures/attachment-database.js";
import { WorkspacesService } from "../../packages/domain/src/workspaces/service.js";
import { VisitorService } from "../../packages/domain/src/identity/visitor.js";
import { ConversationsService } from "../../packages/domain/src/conversations/service.js";
import { AIService } from "../../packages/domain/src/ai/service.js";

test("privacy: every AI run state refuses a deleted visitor context", async () => {
  const db = attachmentDatabase();
  await db.start();
  try {
    const { actor } = await db.member();
    const site = await new WorkspacesService(db.pool).createSite(actor, {
      name: "Privacy",
      origin: "http://privacy.test",
    });
    const visitors = new VisitorService(db.pool, db.auth, db.config);
    const session = await visitors.createSession(
      site.public_key,
      "http://privacy.test",
    );
    const visitor = await visitors.authenticate(session.token);
    const chat = new ConversationsService(db.pool);
    const first = await chat.createConversation(
      visitor,
      {
        first_message: {
          body: "Private content",
          client_message_id: randomUUID(),
          attachment_ids: [],
        },
      },
      randomUUID(),
    );
    const id = randomUUID();
    await db.root.query(
      `INSERT INTO ai_runs(id,workspace_id,site_id,conversation_id,
      request_key,requested_by,provider,trigger_seq,handling_version,knowledge_version,state,answer)
      VALUES($1,$2,$3,$4,$5,$6,'codex',1,1,1,'failed','Private answer')`,
      [
        id,
        actor.workspaceId,
        site.id,
        first.conversation.id,
        randomUUID(),
        actor.membershipId,
      ],
    );
    await db.root.query("UPDATE visitors SET deleted_at=now() WHERE id=$1", [
      visitor.visitorId,
    ]);
    const ai = new AIService(db.pool, new Map());
    for (const state of [
      "queued",
      "failed",
      "unknown",
      "suppressed",
      "succeeded",
    ]) {
      await db.root.query("UPDATE ai_runs SET state=$2 WHERE id=$1", [
        id,
        state,
      ]);
      await expect(ai.get(actor, id)).rejects.toMatchObject({
        code: "NOT_FOUND",
      });
    }
  } finally {
    await db.stop();
  }
}, 60000);

test("privacy: deleted command hash prevents new-message resurrection", async () => {
  const db = attachmentDatabase();
  await db.start();
  try {
    const { actor } = await db.member();
    const site = await new WorkspacesService(db.pool).createSite(actor, {
      name: "Hash",
      origin: "http://hash.test",
    });
    const visitors = new VisitorService(db.pool, db.auth, db.config);
    const visitor = await visitors.authenticate(
      (await visitors.createSession(site.public_key, "http://hash.test")).token,
    );
    const chat = new ConversationsService(db.pool, {
      hashingKey: db.config.hashingKey,
    });
    const first = await chat.createConversation(
      visitor,
      {
        first_message: {
          body: "safe",
          client_message_id: randomUUID(),
          attachment_ids: [],
        },
      },
      randomUUID(),
    );
    const key = randomUUID();
    await db.root.query(
      "INSERT INTO deleted_command_keys(workspace_id,command_key_id,digest)VALUES($1,$2,$3)",
      [
        actor.workspaceId,
        commandKeyId(db.config.hashingKey),
        deletedCommandHash(db.config.hashingKey, {
          workspaceId: actor.workspaceId,
          command: "message.send",
          conversationId: first.conversation.id,
          actorScope: `visitor:${visitor.visitorId}`,
          key,
        }),
      ],
    );
    await expect(
      chat.sendMessage(visitor, first.conversation.id, {
        body: "must not return",
        client_message_id: key,
        attachment_ids: [],
      }),
    ).rejects.toMatchObject({ code: "CONTENT_DELETED" });
  } finally {
    await db.stop();
  }
}, 60000);
