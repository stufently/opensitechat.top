import type { Pool } from "pg";
import {
  DomainError,
  requireRole,
  type Member,
} from "../../../contracts/src/common.js";
import { memberTx, audit } from "../workspaces/service.js";
import type { TenantTx } from "../../../db/src/tenant-transaction.js";
type Input = {
  site_id?: string | null;
  title: string;
  shortcut: string;
  body: string;
};
function fields(input: Partial<Input>) {
  const patch: Record<string, unknown> = {};
  for (const key of ["title", "shortcut", "body"] as const) {
    if (input[key] === undefined) continue;
    if (typeof input[key] !== "string")
      throw new DomainError(422, "INVALID_TEMPLATE");
    const value = input[key]!.trim();
    if (
      !value ||
      [...value].length > (key === "body" ? 8000 : key === "title" ? 120 : 80)
    )
      throw new DomainError(422, "INVALID_TEMPLATE");
    patch[key] = value;
  }
  if (input.site_id !== undefined) patch.site_id = input.site_id;
  return patch;
}
async function site(tx: TenantTx, id?: string | null) {
  if (
    id !== undefined &&
    id !== null &&
    (typeof id !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(
        id,
      ))
  )
    throw new DomainError(422, "INVALID_TEMPLATE");
  if (
    id &&
    !(
      await tx.query("SELECT id FROM sites WHERE id=$1 AND state='active'", [
        id,
      ])
    ).rowCount
  )
    throw new DomainError(404, "NOT_FOUND");
}
export class TemplatesService {
  constructor(private pool: Pool) {}
  list(actor: Member, filter: { site_id?: string } = {}) {
    return memberTx(this.pool, actor, async (tx) => {
      await site(tx, filter.site_id);
      return (
        await tx.query(
          "SELECT * FROM canned_replies WHERE ($1::uuid IS NULL OR site_id IS NULL OR site_id=$1)ORDER BY lower(title),id",
          [filter.site_id ?? null],
        )
      ).rows;
    });
  }
  create(actor: Member, input: Input) {
    return memberTx(this.pool, actor, async (tx, current) => {
      requireRole(current, "admin");
      const p = fields(input);
      if (!p.title || !p.shortcut || !p.body)
        throw new DomainError(422, "INVALID_TEMPLATE");
      await site(tx, input.site_id);
      try {
        const row = (
          await tx.query(
            "INSERT INTO canned_replies(workspace_id,site_id,title,shortcut,body)VALUES($1,$2,$3,$4,$5)RETURNING *",
            [
              tx.workspaceId,
              input.site_id ?? null,
              p.title,
              p.shortcut,
              p.body,
            ],
          )
        ).rows[0];
        await audit(tx, current, "template.created", row.id);
        return row;
      } catch (e) {
        if ((e as { code?: string }).code === "23505")
          throw new DomainError(409, "TEMPLATE_EXISTS");
        throw e;
      }
    });
  }
  update(actor: Member, id: string, input: Partial<Input>, expected: number) {
    return memberTx(this.pool, actor, async (tx, current) => {
      requireRole(current, "admin");
      const old = (
        await tx.query("SELECT * FROM canned_replies WHERE id=$1 FOR UPDATE", [
          id,
        ])
      ).rows[0];
      if (!old) throw new DomainError(404, "NOT_FOUND");
      if (old.version !== expected)
        throw new DomainError(409, "VERSION_CONFLICT", {
          current_version: old.version,
        });
      const p = fields(input),
        keys = Object.keys(p);
      await site(tx, input.site_id);
      if (!keys.length) return old;
      try {
        const row = (
          await tx.query(
            `UPDATE canned_replies SET ${keys.map((k, i) => `${k}=$${i + 2}`).join(",")},version=version+1,updated_at=now()WHERE id=$1 RETURNING *`,
            [id, ...keys.map((k) => p[k])],
          )
        ).rows[0];
        await audit(tx, current, "template.updated", id);
        return row;
      } catch (e) {
        if ((e as { code?: string }).code === "23505")
          throw new DomainError(409, "TEMPLATE_EXISTS");
        throw e;
      }
    });
  }
  delete(actor: Member, id: string, expected: number) {
    return memberTx(this.pool, actor, async (tx, current) => {
      requireRole(current, "admin");
      const row = (
        await tx.query("SELECT * FROM canned_replies WHERE id=$1 FOR UPDATE", [
          id,
        ])
      ).rows[0];
      if (!row) throw new DomainError(404, "NOT_FOUND");
      if (row.version !== expected)
        throw new DomainError(409, "VERSION_CONFLICT", {
          current_version: row.version,
        });
      await tx.query("DELETE FROM canned_replies WHERE id=$1", [id]);
      await audit(tx, current, "template.deleted", id);
    });
  }
  preview(actor: Member, id: string, conversationId: string) {
    return memberTx(this.pool, actor, async (tx) => {
      const row = (
        await tx.query(
          "SELECT t.body,ct.display_name,s.default_locale FROM canned_replies t JOIN conversations c ON c.id=$2 JOIN visitors v ON v.id=c.visitor_id AND v.site_id=c.site_id JOIN sites s ON s.id=c.site_id LEFT JOIN contacts ct ON ct.visitor_id=c.visitor_id AND ct.site_id=c.site_id WHERE t.id=$1 AND(t.site_id IS NULL OR t.site_id=c.site_id)AND v.deleted_at IS NULL AND s.state='active'",
          [id, conversationId],
        )
      ).rows[0];
      if (!row) throw new DomainError(404, "NOT_FOUND");
      const name =
        row.display_name || (row.default_locale === "ru" ? "друг" : "there");
      const body = row.body.replace(/\{\{\s*name\s*\}\}/g, () => name);
      if ([...body].length > 8000)
        throw new DomainError(422, "INVALID_TEMPLATE_PREVIEW");
      return { body };
    });
  }
}
