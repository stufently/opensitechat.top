import { Readable } from "node:stream";
import multipart from "@fastify/multipart";
import type { FastifyInstance, FastifyRequest, FastifyReply } from "fastify";
import { Type } from "@sinclair/typebox";
import type { Pool } from "pg";
import {
  DomainError,
  UUID,
  object,
  type Actor,
} from "../../../../packages/contracts/src/common.js";
import type { AppConfig } from "../../../../packages/contracts/src/config.js";
import type { StoragePort } from "../../../../packages/domain/src/ports/storage.js";
import { AttachmentService } from "../../../../packages/domain/src/conversations/attachments.js";
import { VisitorService } from "../../../../packages/domain/src/identity/visitor.js";
import { getMember, type AuthInstance } from "../plugins/auth.js";

export async function registerAttachments(
  app: FastifyInstance,
  c: AppConfig,
  auth: AuthInstance,
  authPool: Pool,
  pool: Pool,
  storage: StoragePort,
  injectedService?: AttachmentService,
  writerOptions?: { writerOriginId: string; storageKind: "local" | "remote" },
) {
  await app.register(multipart, {
    limits: {
      fileSize: 5 * 1024 * 1024,
      files: 1,
      fields: 1,
      fieldSize: 64,
      parts: 2,
    },
    throwFileSizeLimit: true,
  });
  const service =
      injectedService ??
      (writerOptions
        ? new AttachmentService(pool, storage, writerOptions)
        : new AttachmentService(pool, storage)),
    visitors = new VisitorService(pool, authPool, c);
  const visitor = async (req: FastifyRequest) => {
    if (
      (req.headers.origin &&
        req.headers.origin !== new URL(c.widgetUrl).origin) ||
      (!req.headers.origin && !["GET", "HEAD"].includes(req.method))
    )
      throw new DomainError(403, "INVALID_ORIGIN");
    const value = req.headers.authorization;
    if (!value?.startsWith("Bearer "))
      throw new DomainError(401, "INVALID_SESSION");
    return visitors.authenticate(value.slice(7));
  };
  const member = (req: FastifyRequest) =>
    getMember(
      auth,
      authPool,
      req,
      (req.params as { workspace_id: string }).workspace_id,
    );
  const upload = async (
    req: FastifyRequest,
    reply: FastifyReply,
    actor: Actor,
  ) => {
    try {
      const chunks: Uint8Array[] = [];
      let file: { mime: string; filename: string } | undefined,
        fieldConversation: string | undefined,
        total = 0;
      // Consume the bounded multipart iterator before allocating a durable upload.
      // Fields and parser-limit errors can arrive after the file in a streamed request.
      for await (const part of req.parts()) {
        if (part.type === "field") {
          if (
            part.fieldname !== "conversation_id" ||
            fieldConversation !== undefined ||
            typeof part.value !== "string" ||
            part.valueTruncated
          )
            throw new DomainError(422, "INVALID_UPLOAD");
          fieldConversation = part.value;
        } else {
          if (part.fieldname !== "image" || file)
            throw new DomainError(422, "INVALID_UPLOAD");
          file = { mime: part.mimetype, filename: part.filename };
          for await (const chunk of part.file) {
            total += chunk.byteLength;
            if (total > 5 * 1024 * 1024)
              throw new DomainError(413, "IMAGE_TOO_LARGE");
            chunks.push(chunk);
          }
          if (part.file.truncated)
            throw new DomainError(413, "IMAGE_TOO_LARGE");
        }
      }
      if (!file) throw new DomainError(422, "IMAGE_REQUIRED");
      const queryConversation = (req.query as { conversation_id?: string })
        ?.conversation_id;
      if (
        queryConversation &&
        fieldConversation &&
        queryConversation !== fieldConversation
      )
        throw new DomainError(422, "INVALID_UPLOAD");
      const conversationId = queryConversation ?? fieldConversation;
      if (
        conversationId &&
        !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(
          conversationId,
        )
      )
        throw new DomainError(422, "INVALID_UPLOAD");
      async function* source() {
        yield* chunks;
      }
      const result = await service.upload(actor, source(), {
        mime: file.mime,
        filename: file.filename,
        conversation_id: conversationId,
      });
      return reply.code(202).header("cache-control", "no-store").send(result);
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code === "FST_REQ_FILE_TOO_LARGE")
        throw new DomainError(413, "IMAGE_TOO_LARGE");
      if (
        code &&
        [
          "FST_FILES_LIMIT",
          "FST_FIELDS_LIMIT",
          "FST_PARTS_LIMIT",
          "FST_INVALID_MULTIPART_CONTENT_TYPE",
        ].includes(code)
      )
        throw new DomainError(422, "INVALID_UPLOAD");
      throw error;
    }
  };
  const content = async (
    req: FastifyRequest,
    reply: FastifyReply,
    actor: Actor,
    id: string,
  ) => {
    const controller = new AbortController();
    let source: Readable | undefined,
      timer: ReturnType<typeof setTimeout> | undefined,
      freshnessTimer: ReturnType<typeof setTimeout> | undefined,
      closed = false;
    const close = () => {
      if (closed) return;
      closed = true;
      clearTimeout(timer);
      clearTimeout(freshnessTimer);
      controller.abort();
      source?.destroy();
    };
    req.raw.once("aborted", close);
    reply.raw.once("close", close);
    const confirmRead = (started: number) => {
      if (closed) return false;
      // Freshness starts before the authorization query, never when a delayed
      // result arrives. Keep 100ms margin inside the one-second stream barrier.
      const remaining = 900 - (performance.now() - started);
      if (remaining <= 0) {
        close();
        return false;
      }
      clearTimeout(freshnessTimer);
      freshnessTimer = setTimeout(close, remaining);
      return true;
    };
    try {
      const grant = await service.authorizeContent(actor, id);
      const web = await storage.open(grant.key, { signal: controller.signal });
      const initialRead = performance.now();
      await service.authorizeContent(actor, id);
      if (!confirmRead(initialRead))
        throw new DomainError(503, "AUTHORIZATION_TIMEOUT");
      source = Readable.fromWeb(
        web as import("node:stream/web").ReadableStream<Uint8Array>,
      );
      async function recheck() {
        const started = performance.now();
        let deadline: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            service.authorizeContent(actor, id),
            new Promise((_, reject) => {
              deadline = setTimeout(
                () => reject(new Error("AUTHORIZATION_TIMEOUT")),
                700,
              );
            }),
          ]);
          if (confirmRead(started))
            timer = setTimeout(() => void recheck(), 250);
        } catch {
          close();
        } finally {
          clearTimeout(deadline);
        }
      }
      timer = setTimeout(() => void recheck(), 250);
      return reply
        .header("cache-control", "no-store, private")
        .header("x-content-type-options", "nosniff")
        .header("content-disposition", 'inline; filename="image"')
        .type(grant.mime)
        .send(source);
    } catch (error) {
      close();
      req.raw.off("aborted", close);
      reply.raw.off("close", close);
      throw error instanceof DomainError
        ? error
        : new DomainError(404, "NOT_FOUND");
    }
  };
  const widget = "/api/v1/widget/attachments",
    staff = "/api/v1/workspaces/:workspace_id/attachments";
  const query = object({ conversation_id: Type.Optional(UUID) });
  app.post(
    widget,
    { bodyLimit: 6 * 1024 * 1024, schema: { querystring: query } },
    async (req, reply) => upload(req, reply, await visitor(req)),
  );
  app.post(
    staff,
    {
      bodyLimit: 6 * 1024 * 1024,
      schema: { params: object({ workspace_id: UUID }), querystring: query },
    },
    async (req, reply) => upload(req, reply, await member(req)),
  );
  const wp = object({ id: UUID }),
    mp = object({ workspace_id: UUID, id: UUID });
  app.get<{ Params: { id: string } }>(
    `${widget}/:id`,
    { schema: { params: wp } },
    async (req) => service.get(await visitor(req), req.params.id),
  );
  app.get<{ Params: { workspace_id: string; id: string } }>(
    `${staff}/:id`,
    { schema: { params: mp } },
    async (req) => service.get(await member(req), req.params.id),
  );
  app.get<{ Params: { id: string } }>(
    `${widget}/:id/content`,
    { schema: { params: wp } },
    async (req, reply) =>
      content(req, reply, await visitor(req), req.params.id),
  );
  app.get<{ Params: { workspace_id: string; id: string } }>(
    `${staff}/:id/content`,
    { schema: { params: mp } },
    async (req, reply) => content(req, reply, await member(req), req.params.id),
  );
  return service;
}
