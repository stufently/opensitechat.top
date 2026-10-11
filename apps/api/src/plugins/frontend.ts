import type { Pool } from "pg";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import staticFiles from "@fastify/static";
import type { FastifyInstance } from "fastify";
import type { AppConfig } from "../../../../packages/contracts/src/config.js";
export async function registerFrontend(
  app: FastifyInstance,
  c: AppConfig,
  authPool: Pool,
) {
  const dashboard = resolve("dist/dashboard"),
    widget = resolve("dist/widget");
  if (!existsSync(`${dashboard}/index.html`)) return;
  app.addHook("onSend", async (req, reply, payload) => {
    reply
      .header("X-Content-Type-Options", "nosniff")
      .header("Referrer-Policy", "no-referrer");
    if (req.url.startsWith("/api/")) reply.header("Cache-Control", "no-store");
    if (
      !reply.hasHeader("Content-Security-Policy") &&
      !req.url.startsWith("/api/") &&
      reply.getHeader("Content-Type")?.toString().includes("text/html")
    ) {
      let ancestors = "'none'";
      if (req.url.startsWith("/widget/")) {
        if (
          new URL(req.url, "http://localhost").searchParams.get(
            "continuation",
          ) === "1"
        )
          ancestors = "'self'";
        const key = new URL(req.url, "http://localhost").searchParams.get(
          "site",
        );
        if (key && /^[a-f0-9]{48}$/.test(key)) {
          const rows = (
            await authPool.query(
              "SELECT origin FROM auth_site_lookup WHERE public_key=$1 AND state='active'AND verified_at IS NOT NULL",
              [key],
            )
          ).rows;
          const origins = rows
            .map((x) => x.origin)
            .filter((x) => {
              try {
                return (
                  new URL(x).origin === x &&
                  ["http:", "https:"].includes(new URL(x).protocol)
                );
              } catch {
                return false;
              }
            });
          if (origins.length) ancestors = origins.join(" ");
        }
        reply.header("Cache-Control", "no-store");
      }
      reply.header(
        "Content-Security-Policy",
        `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; connect-src 'self' ${new URL(c.publicUrl).origin.replace(/^http/, "ws")}; object-src 'none'; base-uri 'none'; form-action 'self'; ${`frame-ancestors ${ancestors};`}`,
      );
    }
    return payload;
  });
  if (existsSync(widget))
    await app.register(staticFiles, {
      root: widget,
      prefix: "/widget/",
      decorateReply: false,
    });
  await app.register(staticFiles, {
    root: dashboard,
    prefix: "/",
    wildcard: false,
  });
  app.setNotFoundHandler((req, reply) => {
    if (
      req.url.startsWith("/api/") ||
      req.url.startsWith("/widget/") ||
      req.url.includes(".")
    )
      return reply.code(404).send({ error: { code: "NOT_FOUND" } });
    return reply.sendFile("index.html");
  });
}
