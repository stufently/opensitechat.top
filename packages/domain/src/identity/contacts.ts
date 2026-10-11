import type { Pool } from "pg";
import {
  DomainError,
  type Member,
  type Visitor,
} from "../../../contracts/src/common.js";
import {
  withTenant,
  type TenantTx,
} from "../../../db/src/tenant-transaction.js";
import { assertVisitor } from "./visitor.js";
import { memberTx, audit } from "../workspaces/service.js";
export type ContactInput = {
  display_name?: string | null;
  email?: string | null;
  phone?: string | null;
};
export function normalizeEmail(value: string): string {
  const email = value.trim().toLowerCase();
  if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email))
    throw new DomainError(422, "INVALID_EMAIL");
  return email;
}
function normalize(input: ContactInput): ContactInput {
  const result: ContactInput = {};
  for (const key of ["display_name", "email", "phone"] as const) {
    const value = input[key];
    if (value === undefined) continue;
    if (value === null) {
      result[key] = null;
      continue;
    }
    if (typeof value !== "string")
      throw new DomainError(422, "INVALID_CONTACT");
    const trimmed = value.trim();
    if (
      trimmed.length >
      (key === "display_name" ? 120 : key === "phone" ? 64 : 254)
    )
      throw new DomainError(422, "INVALID_CONTACT");
    result[key] = trimmed
      ? key === "email"
        ? normalizeEmail(trimmed)
        : trimmed
      : null;
  }
  return result;
}
export class ContactsService {
  constructor(private pool: Pool) {}
  private async update(tx: TenantTx, id: string, input: ContactInput) {
    const patch = normalize(input),
      keys = Object.keys(patch) as (keyof ContactInput)[];
    if (!keys.length) {
      const row = (
        await tx.query(
          "SELECT id,site_id,visitor_id,display_name,email,email_verified_at,phone FROM contacts WHERE id=$1",
          [id],
        )
      ).rows[0];
      if (!row) throw new DomainError(404, "NOT_FOUND");
      return row;
    }
    const values = keys.map((k) => patch[k]),
      sets = keys.map((k, i) => `${k}=$${i + 2}`);
    const emailIndex = keys.indexOf("email");
    if (emailIndex >= 0)
      sets.push(
        `email_verified_at=CASE WHEN email IS NOT DISTINCT FROM $${emailIndex + 2} THEN email_verified_at ELSE NULL END`,
      );
    const row = (
      await tx.query(
        `UPDATE contacts SET ${sets.join(",")},updated_at=now()WHERE id=$1 RETURNING id,site_id,visitor_id,display_name,email,email_verified_at,phone`,
        [id, ...values],
      )
    ).rows[0];
    if (!row) throw new DomainError(404, "NOT_FOUND");
    return row;
  }
  async getVisitorContact(actor: Visitor) {
    return withTenant(this.pool, actor.workspaceId, async (tx) => {
      await assertVisitor(tx, actor);
      return (
        await tx.query(
          "SELECT id,display_name,email,email_verified_at,phone FROM contacts WHERE visitor_id=$1 AND site_id=$2",
          [actor.visitorId, actor.siteId],
        )
      ).rows[0];
    });
  }
  async updateVisitorContact(actor: Visitor, input: ContactInput) {
    return withTenant(this.pool, actor.workspaceId, async (tx) => {
      await assertVisitor(tx, actor, true);
      const row = (
        await tx.query(
          "SELECT id FROM contacts WHERE visitor_id=$1 AND site_id=$2",
          [actor.visitorId, actor.siteId],
        )
      ).rows[0];
      if (!row) throw new DomainError(404, "NOT_FOUND");
      return this.update(tx, row.id, input);
    });
  }
  private async assertWorkspace(tx: TenantTx) {
    if (
      !(
        await tx.query(
          "SELECT id FROM workspaces WHERE id=$1 AND lifecycle='active'",
          [tx.workspaceId],
        )
      ).rowCount
    )
      throw new DomainError(404, "NOT_FOUND");
  }
  async list(actor: Member, search = "") {
    return memberTx(this.pool, actor, async (tx) => {
      await this.assertWorkspace(tx);
      return (
        await tx.query(
          "SELECT c.id,c.site_id,c.visitor_id,c.display_name,c.email,c.email_verified_at,c.phone FROM contacts c JOIN visitors v ON v.id=c.visitor_id AND v.site_id=c.site_id WHERE v.deleted_at IS NULL AND ($1='' OR strpos(lower(COALESCE(c.display_name,'')||' '||COALESCE(c.email,'')||' '||COALESCE(c.phone,'')),lower($1))>0)ORDER BY c.updated_at DESC,c.id LIMIT 100",
          [search.slice(0, 254)],
        )
      ).rows;
    });
  }
  async updateMemberContact(actor: Member, id: string, input: ContactInput) {
    return memberTx(this.pool, actor, async (tx, current) => {
      await this.assertWorkspace(tx);
      const visitor = (
        await tx.query(
          "SELECT v.* FROM visitors v JOIN contacts c ON c.visitor_id=v.id AND c.site_id=v.site_id WHERE c.id=$1 AND v.deleted_at IS NULL FOR UPDATE OF v",
          [id],
        )
      ).rows[0];
      if (!visitor) throw new DomainError(404, "NOT_FOUND");
      const result = await this.update(tx, id, input);
      await audit(tx, current, "contact.updated", id);
      return result;
    });
  }
}
