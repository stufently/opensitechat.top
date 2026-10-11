import type { FastifyInstance, FastifyRequest } from "fastify";
import { Type, type Static } from "@sinclair/typebox";
import type { Pool } from "pg";
import { UUID, object } from "../../../../packages/contracts/src/common.js";
import { InboxService } from "../../../../packages/domain/src/conversations/inbox.js";
import { TemplatesService } from "../../../../packages/domain/src/conversations/templates.js";
import { getMember, type AuthInstance } from "../plugins/auth.js";
const version = Type.Integer({ minimum: 1 });
const tagFields = {
  name: Type.String({ minLength: 1, maxLength: 80 }),
  color: Type.String({ pattern: "^#[0-9a-fA-F]{6}$" }),
};
const templateFields = {
  site_id: Type.Optional(Type.Union([UUID, Type.Null()])),
  title: Type.String({ minLength: 1, maxLength: 120 }),
  shortcut: Type.String({ minLength: 1, maxLength: 80 }),
  body: Type.String({ minLength: 1, maxLength: 16000 }),
};
const Tag = object(tagFields),
  Template = object(templateFields);
const TagUpdate = object({ ...tagFields, expected_version: version });
const TemplateUpdate = object({
  site_id: templateFields.site_id,
  title: Type.Optional(templateFields.title),
  shortcut: Type.Optional(templateFields.shortcut),
  body: Type.Optional(templateFields.body),
  expected_version: version,
});
const params = object({ workspace_id: UUID, id: UUID }),
  workspaceParams = object({ workspace_id: UUID });
export async function registerInboxTools(
  app: FastifyInstance,
  auth: AuthInstance,
  authPool: Pool,
  pool: Pool,
  cursorKey: string,
) {
  const inbox = new InboxService(pool, cursorKey),
    templates = new TemplatesService(pool);
  const member = (req: FastifyRequest) =>
    getMember(
      auth,
      authPool,
      req,
      (req.params as { workspace_id: string }).workspace_id,
    );
  const prefix = "/api/v1/workspaces/:workspace_id";
  app.get(
    `${prefix}/tags`,
    { schema: { params: workspaceParams } },
    async (req) => ({ items: await inbox.tags(await member(req)) }),
  );
  app.post<{ Body: Static<typeof Tag> }>(
    `${prefix}/tags`,
    { schema: { params: workspaceParams, body: Tag } },
    async (req, reply) =>
      reply.code(201).send(await inbox.createTag(await member(req), req.body)),
  );
  app.patch<{
    Params: { workspace_id: string; id: string };
    Body: Static<typeof TagUpdate>;
  }>(
    `${prefix}/tags/:id`,
    { schema: { params, body: TagUpdate } },
    async (req) =>
      inbox.updateTag(
        await member(req),
        req.params.id,
        req.body,
        req.body.expected_version,
      ),
  );
  app.delete<{
    Params: { workspace_id: string; id: string };
    Body: { expected_version: number };
  }>(
    `${prefix}/tags/:id`,
    { schema: { params, body: object({ expected_version: version }) } },
    async (req, reply) => {
      await inbox.deleteTag(
        await member(req),
        req.params.id,
        req.body.expected_version,
      );
      return reply.code(204).send();
    },
  );
  app.post<{
    Params: { workspace_id: string; id: string };
    Body: { tag_ids: string[]; expected_version: number };
  }>(
    `${prefix}/conversations/:id/tags`,
    {
      schema: {
        params,
        body: object({
          tag_ids: Type.Array(UUID, { maxItems: 50, uniqueItems: true }),
          expected_version: version,
        }),
      },
    },
    async (req) =>
      inbox.setTags(
        await member(req),
        req.params.id,
        req.body.tag_ids,
        req.body.expected_version,
      ),
  );
  app.get<{ Querystring: { site_id?: string } }>(
    `${prefix}/canned-replies`,
    {
      schema: {
        params: workspaceParams,
        querystring: object({ site_id: Type.Optional(UUID) }),
      },
    },
    async (req) => ({
      items: await templates.list(await member(req), req.query),
    }),
  );
  app.post<{ Body: Static<typeof Template> }>(
    `${prefix}/canned-replies`,
    { schema: { params: workspaceParams, body: Template } },
    async (req, reply) =>
      reply.code(201).send(await templates.create(await member(req), req.body)),
  );
  app.patch<{
    Params: { workspace_id: string; id: string };
    Body: Static<typeof TemplateUpdate>;
  }>(
    `${prefix}/canned-replies/:id`,
    { schema: { params, body: TemplateUpdate } },
    async (req) =>
      templates.update(
        await member(req),
        req.params.id,
        req.body,
        req.body.expected_version,
      ),
  );
  app.delete<{
    Params: { workspace_id: string; id: string };
    Body: { expected_version: number };
  }>(
    `${prefix}/canned-replies/:id`,
    { schema: { params, body: object({ expected_version: version }) } },
    async (req, reply) => {
      await templates.delete(
        await member(req),
        req.params.id,
        req.body.expected_version,
      );
      return reply.code(204).send();
    },
  );
  app.post<{
    Params: { workspace_id: string; id: string };
    Body: { conversation_id: string };
  }>(
    `${prefix}/canned-replies/:id/preview`,
    { schema: { params, body: object({ conversation_id: UUID }) } },
    async (req) =>
      templates.preview(
        await member(req),
        req.params.id,
        req.body.conversation_id,
      ),
  );
}
