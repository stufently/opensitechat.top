import type { FastifyInstance, FastifyRequest } from "fastify";
import { Type } from "@sinclair/typebox";
import type { Pool } from "pg";
import type { AppConfig } from "../../../../packages/contracts/src/config.js";
import {
  DomainError,
  object,
  UUID,
} from "../../../../packages/contracts/src/common.js";
import { VisitorService } from "../../../../packages/domain/src/identity/visitor.js";
import {
  ContactsService,
  type ContactInput,
} from "../../../../packages/domain/src/identity/contacts.js";
import {
  EmailLinksService,
  type EmailPurpose,
  type VisitorMailAdapter,
} from "../../../../packages/domain/src/identity/email-links.js";
import type { IdentityAssertion } from "../../../../packages/domain/src/identity/assertions.js";
import { getMember, type AuthInstance } from "../plugins/auth.js";
import {
  InboxService,
  type ContactFilters,
} from "../../../../packages/domain/src/conversations/inbox.js";
const nullable = (max: number) =>
  Type.Union([Type.String({ maxLength: max }), Type.Null()]);
const contact = object({
  display_name: Type.Optional(nullable(120)),
  email: Type.Optional(nullable(254)),
  phone: Type.Optional(nullable(64)),
});
const memberContact = object({
  display_name: Type.Optional(nullable(120)),
  email: Type.Optional(nullable(254)),
  phone: Type.Optional(nullable(64)),
  expected_version: Type.Integer({ minimum: 1 }),
});
const exchange = object({
  token: Type.String({ pattern: "^[A-Za-z0-9_-]{43}$" }),
});
function landing(verification: boolean) {
  // No token is serialized in server HTML or query strings. Clear the fragment before any fetch/UI.
  return `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>OpenSiteChat email link</title><body><main><h1>${verification ? "Verify your email" : "Continue your conversation"}</h1><p id="status">Press the button to use this one-time link.</p><button id="continue">${verification ? "Verify email" : "Continue chat"}</button></main><script>const token=location.hash.slice(1);history.replaceState(null,'',location.pathname);const button=document.getElementById('continue'),status=document.getElementById('status');button.addEventListener('click',async()=>{button.disabled=true;try{const response=await fetch('/api/v1/widget/email/${verification ? "verify" : "exchange"}',{method:'POST',credentials:'omit',headers:{'content-type':'application/json'},body:JSON.stringify({token})});if(!response.ok)throw new Error('This link expired or has already been used.');const session=await response.json();${verification ? "status.textContent='Email verified.';" : "status.textContent='Opening your conversation…';const frame=document.createElement('iframe');frame.title='Conversation';frame.src='/widget/?continuation=1';frame.style='width:100%;height:80vh;border:0';window.addEventListener('message',event=>{if(event.source===frame.contentWindow&&event.origin===location.origin&&event.data?.type==='osc:continuation:ready')frame.contentWindow.postMessage({type:'osc:continuation:session',session},location.origin);});document.querySelector('main').append(frame);"}}catch(error){status.textContent=error.message;button.disabled=false;}});</script></body></html>`;
}
export async function registerVisitorIdentity(
  app: FastifyInstance,
  config: AppConfig,
  auth: AuthInstance,
  authPool: Pool,
  pool: Pool,
  mailAdapter?: VisitorMailAdapter,
) {
  const visitors = new VisitorService(pool, authPool, config),
    contacts = new ContactsService(pool),
    email = new EmailLinksService(pool, authPool, config, mailAdapter);
  const origin = (req: FastifyRequest) => {
    if (req.headers.origin !== new URL(config.widgetUrl).origin)
      throw new DomainError(403, "INVALID_ORIGIN");
  };
  const visitor = async (req: FastifyRequest) => {
    if (req.headers.origin || !["GET", "HEAD"].includes(req.method))
      origin(req);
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
  app.post<{ Body: IdentityAssertion }>(
    "/api/v1/widget/identify",
    {
      schema: {
        body: object({
          site_key: Type.String({ pattern: "^[a-f0-9]{48}$" }),
          external_user_id: Type.String({ minLength: 1, maxLength: 256 }),
          exp: Type.Integer(),
          nonce: Type.String({ minLength: 16, maxLength: 256 }),
          signature: Type.String({ pattern: "^[a-fA-F0-9]{64}$" }),
        }),
      },
    },
    async (req, reply) =>
      reply
        .header("cache-control", "no-store")
        .send(await visitors.identifyVisitor(await visitor(req), req.body)),
  );
  app.post(
    "/api/v1/widget/reset",
    { schema: { body: object({}) } },
    async (req, reply) =>
      reply
        .header("cache-control", "no-store")
        .send(await visitors.resetVisitor(await visitor(req))),
  );
  app.get("/api/v1/widget/contact", async (req, reply) =>
    reply
      .header("cache-control", "no-store")
      .send(await contacts.getVisitorContact(await visitor(req))),
  );
  app.patch<{ Body: ContactInput }>(
    "/api/v1/widget/contact",
    { schema: { body: contact } },
    async (req) => contacts.updateVisitorContact(await visitor(req), req.body),
  );
  app.post<{ Body: { email: string; purpose?: EmailPurpose } }>(
    "/api/v1/widget/email/request",
    {
      schema: {
        body: object({
          email: Type.String({ minLength: 3, maxLength: 254 }),
          purpose: Type.Optional(
            Type.Union([
              Type.Literal("continuation"),
              Type.Literal("verification"),
            ]),
          ),
        }),
      },
    },
    async (req, reply) => {
      await email.requestEmailLink(
        await visitor(req),
        req.body.email,
        req.body.purpose,
      );
      return reply
        .code(202)
        .header("cache-control", "no-store")
        .send({ accepted: true });
    },
  );
  app.post<{ Body: { token: string } }>(
    "/api/v1/widget/email/exchange",
    { schema: { body: exchange } },
    async (req, reply) => {
      origin(req);
      return reply
        .header("cache-control", "no-store")
        .send(await email.exchangeEmailLink(req.body.token));
    },
  );
  app.post<{ Body: { token: string } }>(
    "/api/v1/widget/email/verify",
    { schema: { body: exchange } },
    async (req, reply) => {
      origin(req);
      return reply
        .header("cache-control", "no-store")
        .send(await email.verifyEmailLink(req.body.token));
    },
  );
  for (const [path, verification] of [
    ["/widget/email", false],
    ["/widget/email/verify", true],
  ] as const)
    app.get(path, async (_, reply) =>
      reply
        .header("referrer-policy", "no-referrer")
        .header("cache-control", "no-store")
        .header("x-content-type-options", "nosniff")
        .header(
          "content-security-policy",
          "default-src 'none'; script-src 'unsafe-inline'; connect-src 'self'; frame-src 'self'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
        )
        .type("text/html")
        .send(landing(verification)),
    );
  const prefix = "/api/v1/workspaces/:workspace_id";
  const inbox = new InboxService(pool, config.hashingKey);
  app.get<{ Querystring: ContactFilters }>(
    `${prefix}/contacts`,
    {
      schema: {
        params: object({ workspace_id: UUID }),
        querystring: object({
          search: Type.Optional(Type.String({ maxLength: 254 })),
          site_id: Type.Optional(UUID),
          limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
          cursor: Type.Optional(Type.String({ maxLength: 2048 })),
        }),
      },
    },
    async (req) => inbox.contacts(await member(req), req.query),
  );
  app.patch<{
    Params: { workspace_id: string; id: string };
    Body: ContactInput & { expected_version: number };
  }>(
    `${prefix}/contacts/:id`,
    {
      schema: {
        params: object({ workspace_id: UUID, id: UUID }),
        body: memberContact,
      },
    },
    async (req) =>
      inbox.updateContact(
        await member(req),
        req.params.id,
        req.body,
        req.body.expected_version,
      ),
  );
  app.get<{ Params: { workspace_id: string; id: string } }>(
    `${prefix}/contacts/:id`,
    { schema: { params: object({ workspace_id: UUID, id: UUID }) } },
    async (req) => inbox.contact(await member(req), req.params.id),
  );
  app.post<{ Params: { workspace_id: string; id: string } }>(
    `${prefix}/sites/:id/identity-key`,
    {
      schema: {
        params: object({ workspace_id: UUID, id: UUID }),
        body: object({}),
      },
    },
    async (req, reply) =>
      reply
        .header("cache-control", "no-store")
        .send(
          await visitors.rotateIdentityKey(await member(req), req.params.id),
        ),
  );
  return { visitors, contacts, email };
}
