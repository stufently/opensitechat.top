import {
  createHash,
  createHmac,
  timingSafeEqual,
  randomUUID,
} from "node:crypto";
import type { Pool } from "pg";
import { DomainError, type Member } from "../../../contracts/src/common.js";
import { memberTx, audit } from "../workspaces/service.js";
import { normalizeEmail } from "../identity/contacts.js";
import { enqueueEvent } from "../../../adapters/src/queue/outbox.js";
export type InboxFilters = {
  site_id?: string;
  status?: string;
  assignee_id?: string | null;
  tag_ids?: string[];
  search?: string;
  limit?: number;
  cursor?: string;
};
export type ContactFilters = {
  site_id?: string;
  search?: string;
  limit?: number;
  cursor?: string;
};
const contactProjection = (r: any) =>
  r
    ? {
        id: r.id,
        version: r.version,
        site_id: r.site_id,
        name: r.display_name,
        email: r.email,
        phone: r.phone,
        email_verified: !!r.email_verified_at,
      }
    : null;
const contactSql =
  "jsonb_build_object('id',ct.id,'version',ct.version,'site_id',ct.site_id,'name',ct.display_name,'email',ct.email,'phone',ct.phone,'email_verified',ct.email_verified_at IS NOT NULL)";
const detailSql = `SELECT c.*,${contactSql} AS contact,COALESCE((SELECT jsonb_agg(jsonb_build_object('id',t.id,'name',t.name,'color',t.color)ORDER BY t.name,t.id)FROM conversation_tags b JOIN tags t ON t.id=b.tag_id WHERE b.conversation_id=c.id),'[]'::jsonb)AS tags,
 (SELECT jsonb_build_object('id',m.id,'body',m.body,'created_at',m.created_at,'sender_kind',m.sender_kind)FROM messages m WHERE m.conversation_id=c.id AND m.visibility='public'ORDER BY m.seq DESC LIMIT 1)AS latest_public_preview,
 (SELECT count(*)::integer FROM messages m WHERE m.conversation_id=c.id AND m.seq>COALESCE(rp.read_seq,0)AND NOT(m.sender_kind='agent'AND m.sender_id IS NOT DISTINCT FROM $1))AS unseen_count,
 to_char(c.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')AS cursor_updated_at
 FROM conversations c JOIN visitors v ON v.id=c.visitor_id AND v.site_id=c.site_id JOIN sites s ON s.id=c.site_id LEFT JOIN contacts ct ON ct.visitor_id=c.visitor_id AND ct.site_id=c.site_id LEFT JOIN read_positions rp ON rp.conversation_id=c.id AND rp.reader_kind='member'AND rp.reader_id=$1 WHERE v.deleted_at IS NULL AND s.state='active'`;
const uuid = (value: unknown) =>
  typeof value === "string" &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
function limit(value?: number) {
  if (
    value !== undefined &&
    (!Number.isInteger(value) || value < 1 || value > 100)
  )
    throw new DomainError(422, "INVALID_LIMIT");
  return value ?? 50;
}
function tagInput(input: { name: string; color: string }) {
  if (typeof input.name !== "string" || typeof input.color !== "string")
    throw new DomainError(422, "INVALID_TAG");
  const name = input.name.trim().normalize("NFKC");
  if (!name || [...name].length > 80 || !/^#[0-9a-fA-F]{6}$/.test(input.color))
    throw new DomainError(422, "INVALID_TAG");
  return {
    name,
    normalized: name.toLowerCase(),
    color: input.color.toLowerCase(),
  };
}
function version(row: any, expected: number) {
  if (row.version !== expected)
    throw new DomainError(409, "VERSION_CONFLICT", {
      current_version: row.version,
    });
}
export class InboxService {
  constructor(
    private pool: Pool,
    private cursorKey: string,
  ) {
    if (cursorKey.length < 32)
      throw new Error("Cursor signing key must contain at least 32 characters");
  }
  private binding(actor: Member, kind: string, filter: unknown) {
    return createHash("sha256")
      .update(
        JSON.stringify([actor.workspaceId, actor.membershipId, kind, filter]),
      )
      .digest("hex");
  }
  private decode(cursor: string | undefined, binding: string) {
    if (!cursor) return null;
    try {
      if (cursor.length > 2048) throw new Error();
      const [body, sig, ...extra] = cursor.split(".");
      if (extra.length || !body || !sig) throw new Error();
      const expected = createHmac("sha256", this.cursorKey)
        .update(body)
        .digest();
      const actual = Buffer.from(sig, "base64url");
      if (
        actual.length !== expected.length ||
        !timingSafeEqual(actual, expected)
      )
        throw new Error();
      const data = JSON.parse(Buffer.from(body, "base64url").toString());
      if (
        data.b !== binding ||
        typeof data.t !== "string" ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(data.t) ||
        !Number.isFinite(Date.parse(data.t)) ||
        !uuid(data.id)
      )
        throw new Error();
      return data as { t: string; id: string };
    } catch {
      throw new DomainError(400, "INVALID_CURSOR");
    }
  }
  private encode(binding: string, row: any) {
    const body = Buffer.from(
      JSON.stringify({ b: binding, t: row.cursor_updated_at, id: row.id }),
    ).toString("base64url");
    return `${body}.${createHmac("sha256", this.cursorKey).update(body).digest("base64url")}`;
  }
  private project(row: any, current: Member) {
    const { cursor_updated_at, ...safe } = row;
    return {
      ...safe,
      permissions: {
        reply: row.status !== "spam",
        note: row.status !== "spam",
        assign_other: current.role !== "agent",
        manage_templates: current.role !== "agent",
        manage_tags: true,
      },
    };
  }
  async list(actor: Member, filters: InboxFilters = {}) {
    if (
      (filters.search !== undefined && typeof filters.search !== "string") ||
      (filters.site_id !== undefined && !uuid(filters.site_id)) ||
      ("assignee_id" in filters &&
        filters.assignee_id !== null &&
        filters.assignee_id !== undefined &&
        !uuid(filters.assignee_id)) ||
      ("tag_ids" in filters &&
        filters.tag_ids !== undefined &&
        (!Array.isArray(filters.tag_ids) || !filters.tag_ids.every(uuid)))
    )
      throw new DomainError(422, "INVALID_FILTER");
    const f = {
      site_id: filters.site_id?.toLowerCase() ?? null,
      status: filters.status ?? null,
      assignee_present: filters.assignee_id !== undefined,
      assignee_id: filters.assignee_id?.toLowerCase() ?? null,
      tag_ids: [
        ...new Set((filters.tag_ids ?? []).map((id) => id.toLowerCase())),
      ].sort(),
      search: (filters.search ?? "").trim().toLowerCase(),
      limit: limit(filters.limit),
    };
    if (
      f.search.length > 254 ||
      f.tag_ids.length > 50 ||
      (f.status && !["open", "pending", "resolved", "spam"].includes(f.status))
    )
      throw new DomainError(422, "INVALID_FILTER");
    const binding = this.binding(actor, "inbox", f),
      cursor = this.decode(filters.cursor, binding);
    return memberTx(this.pool, actor, async (tx, current) => {
      const rows = (
        await tx.query(
          `${detailSql} AND($2::uuid IS NULL OR c.site_id=$2)AND($3::text IS NULL OR c.status=$3)AND(NOT $4::boolean OR c.assignee_id IS NOT DISTINCT FROM $5::uuid)AND NOT EXISTS(SELECT 1 FROM unnest($6::uuid[])AS requested(tag_id) WHERE NOT EXISTS(SELECT 1 FROM conversation_tags b WHERE b.conversation_id=c.id AND b.tag_id=requested.tag_id))AND($7='' OR strpos(lower(COALESCE(ct.display_name,'')||' '||COALESCE(ct.email,'')||' '||COALESCE(ct.phone,'')),$7)>0 OR EXISTS(SELECT 1 FROM messages m WHERE m.conversation_id=c.id AND strpos(lower(m.body),$7)>0))AND($8::timestamptz IS NULL OR(c.updated_at,c.id)<($8,$9::uuid))ORDER BY c.updated_at DESC,c.id DESC LIMIT $10`,
          [
            current.membershipId,
            f.site_id,
            f.status,
            f.assignee_present,
            f.assignee_id,
            f.tag_ids,
            f.search,
            cursor?.t ?? null,
            cursor?.id ?? null,
            f.limit + 1,
          ],
        )
      ).rows;
      const more = rows.length > f.limit,
        items = rows.slice(0, f.limit);
      return {
        items: items.map((r) => this.project(r, current)),
        next_cursor: more ? this.encode(binding, items.at(-1)) : null,
      };
    });
  }
  get(actor: Member, id: string) {
    return memberTx(this.pool, actor, async (tx, current) => {
      const row = (
        await tx.query(`${detailSql}AND c.id=$2`, [current.membershipId, id])
      ).rows[0];
      if (!row) throw new DomainError(404, "NOT_FOUND");
      return this.project(row, current);
    });
  }
  async contacts(actor: Member, filters: ContactFilters = {}) {
    if (
      (filters.search !== undefined && typeof filters.search !== "string") ||
      (filters.site_id !== undefined && !uuid(filters.site_id)) ||
      ("assignee_id" in filters &&
        filters.assignee_id !== null &&
        filters.assignee_id !== undefined &&
        !uuid(filters.assignee_id)) ||
      ("tag_ids" in filters &&
        filters.tag_ids !== undefined &&
        (!Array.isArray(filters.tag_ids) || !filters.tag_ids.every(uuid)))
    )
      throw new DomainError(422, "INVALID_FILTER");
    const f = {
      site_id: filters.site_id?.toLowerCase() ?? null,
      search: (filters.search ?? "").trim().toLowerCase(),
      limit: limit(filters.limit),
    };
    if (f.search.length > 254) throw new DomainError(422, "INVALID_FILTER");
    const binding = this.binding(actor, "contacts", f),
      cursor = this.decode(filters.cursor, binding);
    return memberTx(this.pool, actor, async (tx) => {
      const rows = (
        await tx.query(
          `SELECT ct.*,to_char(ct.updated_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"')AS cursor_updated_at FROM contacts ct JOIN visitors v ON v.id=ct.visitor_id AND v.site_id=ct.site_id JOIN sites s ON s.id=ct.site_id WHERE v.deleted_at IS NULL AND s.state='active'AND($1::uuid IS NULL OR ct.site_id=$1)AND($2='' OR strpos(lower(COALESCE(ct.display_name,'')||' '||COALESCE(ct.email,'')||' '||COALESCE(ct.phone,'')),$2)>0)AND($3::timestamptz IS NULL OR(ct.updated_at,ct.id)<($3,$4::uuid))ORDER BY ct.updated_at DESC,ct.id DESC LIMIT $5`,
          [
            f.site_id,
            f.search,
            cursor?.t ?? null,
            cursor?.id ?? null,
            f.limit + 1,
          ],
        )
      ).rows;
      const items = rows.slice(0, f.limit);
      return {
        items: items.map(contactProjection),
        next_cursor:
          rows.length > f.limit ? this.encode(binding, items.at(-1)) : null,
      };
    });
  }
  contact(actor: Member, id: string) {
    return memberTx(this.pool, actor, async (tx) => {
      const row = (
        await tx.query(
          "SELECT ct.* FROM contacts ct JOIN visitors v ON v.id=ct.visitor_id AND v.site_id=ct.site_id JOIN sites s ON s.id=ct.site_id WHERE ct.id=$1 AND v.deleted_at IS NULL AND s.state='active'",
          [id],
        )
      ).rows[0];
      if (!row) throw new DomainError(404, "NOT_FOUND");
      return contactProjection(row);
    });
  }
  updateContact(
    actor: Member,
    id: string,
    input: {
      name?: string | null;
      display_name?: string | null;
      email?: string | null;
      phone?: string | null;
    },
    expected: number,
  ) {
    return memberTx(this.pool, actor, async (tx, current) => {
      const visitor = (
        await tx.query(
          "SELECT v.id FROM visitors v JOIN contacts ct ON ct.visitor_id=v.id AND ct.site_id=v.site_id JOIN sites s ON s.id=ct.site_id WHERE ct.id=$1 AND v.deleted_at IS NULL AND s.state='active'FOR UPDATE OF v",
          [id],
        )
      ).rows[0];
      if (!visitor) throw new DomainError(404, "NOT_FOUND");
      const old = (
        await tx.query("SELECT * FROM contacts WHERE id=$1 FOR UPDATE", [id])
      ).rows[0];
      version(old, expected);
      const patch: Record<string, unknown> = {};
      for (const key of ["display_name", "email", "phone"] as const) {
        const value =
          key === "display_name"
            ? input.name !== undefined
              ? input.name
              : input.display_name
            : input[key];
        if (value === undefined) continue;
        if (value !== null && typeof value !== "string")
          throw new DomainError(422, "INVALID_CONTACT");
        const normalized = value?.trim() || null;
        if (
          normalized &&
          normalized.length >
            (key === "display_name" ? 120 : key === "phone" ? 64 : 254)
        )
          throw new DomainError(422, "INVALID_CONTACT");
        patch[key] =
          key === "email" && normalized
            ? normalizeEmail(normalized)
            : normalized;
      }
      const keys = Object.keys(patch);
      if (!keys.length) return contactProjection(old);
      const sets = keys.map((k, i) => `${k}=$${i + 2}`);
      const e = keys.indexOf("email");
      if (e >= 0)
        sets.push(
          `email_verified_at=CASE WHEN email IS NOT DISTINCT FROM $${e + 2} THEN email_verified_at ELSE NULL END`,
        );
      const row = (
        await tx.query(
          `UPDATE contacts SET ${sets.join(",")} WHERE id=$1 RETURNING *`,
          [id, ...keys.map((k) => patch[k])],
        )
      ).rows[0];
      await audit(tx, current, "contact.updated", id);
      await enqueueEvent(tx, {
        type: "contact.updated",
        aggregate_id: id,
        payload: { contact_id: id },
        dedupe_key: randomUUID(),
      });
      return contactProjection(row);
    });
  }
  tags(actor: Member) {
    return memberTx(
      this.pool,
      actor,
      async (tx) =>
        (
          await tx.query(
            "SELECT id,name,color,version FROM tags ORDER BY normalized_name,id",
          )
        ).rows,
    );
  }
  async createTag(actor: Member, input: { name: string; color: string }) {
    const p = tagInput(input);
    return memberTx(
      this.pool,
      actor,
      async (tx, current) => {
        try {
          const row = (
            await tx.query(
              "INSERT INTO tags(workspace_id,name,normalized_name,color)VALUES($1,$2,$3,$4)RETURNING id,name,color,version",
              [tx.workspaceId, p.name, p.normalized, p.color],
            )
          ).rows[0];
          await audit(tx, current, "tag.created", row.id);
          return row;
        } catch (e) {
          if ((e as { code?: string }).code === "23505")
            throw new DomainError(409, "TAG_EXISTS");
          throw e;
        }
      },
      true,
    );
  }
  async updateTag(
    actor: Member,
    id: string,
    input: { name: string; color: string },
    expected: number,
  ) {
    const p = tagInput(input);
    return memberTx(
      this.pool,
      actor,
      async (tx, current) => {
        const old = (
          await tx.query("SELECT * FROM tags WHERE id=$1 FOR UPDATE", [id])
        ).rows[0];
        if (!old) throw new DomainError(404, "NOT_FOUND");
        version(old, expected);
        try {
          const row = (
            await tx.query(
              "UPDATE tags SET name=$2,normalized_name=$3,color=$4,version=version+1 WHERE id=$1 RETURNING id,name,color,version",
              [id, p.name, p.normalized, p.color],
            )
          ).rows[0];
          await audit(tx, current, "tag.updated", id);
          return row;
        } catch (e) {
          if ((e as { code?: string }).code === "23505")
            throw new DomainError(409, "TAG_EXISTS");
          throw e;
        }
      },
      true,
    );
  }
  deleteTag(actor: Member, id: string, expected: number) {
    return memberTx(
      this.pool,
      actor,
      async (tx, current) => {
        const old = (
          await tx.query("SELECT * FROM tags WHERE id=$1 FOR UPDATE", [id])
        ).rows[0];
        if (!old) throw new DomainError(404, "NOT_FOUND");
        version(old, expected);
        const bound = (
          await tx.query(
            "SELECT c.id FROM conversations c JOIN conversation_tags b ON b.conversation_id=c.id WHERE b.tag_id=$1 ORDER BY c.id FOR UPDATE OF c",
            [id],
          )
        ).rows;
        await tx.query("DELETE FROM tags WHERE id=$1", [id]);
        for (const conversation of bound) {
          await tx.query(
            "UPDATE conversations SET version=version+1,updated_at=now()WHERE id=$1",
            [conversation.id],
          );
          await enqueueEvent(tx, {
            type: "conversation.tags_updated",
            aggregate_id: conversation.id,
            payload: { conversation_id: conversation.id },
            dedupe_key: randomUUID(),
          });
        }
        await audit(tx, current, "tag.deleted", id);
        await enqueueEvent(tx, {
          type: "tag.deleted",
          aggregate_id: id,
          payload: { tag_id: id },
          dedupe_key: randomUUID(),
        });
      },
      true,
    );
  }
  async setTags(actor: Member, id: string, ids: string[], expected: number) {
    if (
      !Array.isArray(ids) ||
      ids.length > 50 ||
      new Set(ids).size !== ids.length ||
      !ids.every(uuid)
    )
      throw new DomainError(422, "INVALID_TAGS");
    return memberTx(
      this.pool,
      actor,
      async (tx, current) => {
        const row = (
          await tx.query(
            "SELECT c.* FROM conversations c JOIN visitors v ON v.id=c.visitor_id JOIN sites s ON s.id=c.site_id WHERE c.id=$1 AND v.deleted_at IS NULL AND s.state='active'FOR UPDATE OF c",
            [id],
          )
        ).rows[0];
        if (!row) throw new DomainError(404, "NOT_FOUND");
        version(row, expected);
        if (
          (
            await tx.query("SELECT id FROM tags WHERE id=ANY($1::uuid[])", [
              ids,
            ])
          ).rowCount !== ids.length
        )
          throw new DomainError(404, "NOT_FOUND");
        await tx.query(
          "DELETE FROM conversation_tags WHERE conversation_id=$1",
          [id],
        );
        for (const tagId of ids)
          await tx.query(
            "INSERT INTO conversation_tags(workspace_id,conversation_id,tag_id)VALUES($1,$2,$3)",
            [tx.workspaceId, id, tagId],
          );
        const updated = (
          await tx.query(
            "UPDATE conversations SET version=version+1,updated_at=now()WHERE id=$1 RETURNING *",
            [id],
          )
        ).rows[0];
        await audit(tx, current, "conversation.tags_updated", id);
        await enqueueEvent(tx, {
          type: "conversation.tags_updated",
          aggregate_id: id,
          payload: { conversation_id: id },
          dedupe_key: randomUUID(),
        });
        return updated;
      },
      true,
    );
  }
}
