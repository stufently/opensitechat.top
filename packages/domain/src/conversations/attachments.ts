import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import sharp, { type Metadata } from "sharp";
import { DomainError, type Actor } from "../../../contracts/src/common.js";
import {
  withTenant,
  type TenantTx,
} from "../../../db/src/tenant-transaction.js";
import { memberTx } from "../workspaces/service.js";
import { assertVisitor } from "../identity/visitor.js";
import type { StoragePort } from "../ports/storage.js";
const MAX = 5 * 1024 * 1024;
const scope = (a: Actor) =>
  a.kind === "visitor" ? `visitor:${a.visitorId}` : `member:${a.membershipId}`;
const safe = (r: any) => ({
  id: r.id,
  state: r.state,
  mime: r.mime,
  byte_size: r.byte_size,
  width: r.width,
  height: r.height,
  sha256: r.sha256,
  filename: r.filename,
  rejection_code: r.rejection_code,
});
type Job = { workspace_id: string; attachment_id: string; fence: number };
function ready(r: any) {
  if (r.state === "uploading" || r.state === "processing")
    throw new DomainError(409, "ATTACHMENT_NOT_READY", {
      attachment_id: r.id,
      retry_after_ms: 1000,
    });
  if (r.state === "rejected")
    throw new DomainError(422, "ATTACHMENT_REJECTED", { attachment_id: r.id });
  if (!["ready", "attached"].includes(r.state))
    throw new DomainError(404, "NOT_FOUND");
}
async function owner(tx: TenantTx, r: any) {
  const row = (
    await tx.query(
      "SELECT v.*,s.state AS site_state,w.lifecycle FROM visitors v JOIN sites s ON s.id=v.site_id JOIN workspaces w ON w.id=v.workspace_id WHERE v.id=$1 AND v.site_id=$2 FOR UPDATE OF v",
      [r.visitor_id, r.site_id],
    )
  ).rows[0];
  if (
    !row ||
    row.deleted_at ||
    row.site_state !== "active" ||
    row.lifecycle !== "active"
  )
    return false;
  if (r.uploader_scope.startsWith("visitor:")) {
    if (row.blocked_at || row.identity_version !== r.uploader_identity_version)
      return false;
    return !!(
      await tx.query(
        "SELECT id FROM visitor_sessions WHERE id=$1 AND visitor_id=$2 AND site_id=$3 AND identity_version=$4 AND revoked_at IS NULL AND expires_at>now()",
        [
          r.uploader_session_id,
          r.visitor_id,
          r.site_id,
          r.uploader_identity_version,
        ],
      )
    ).rowCount;
  }
  return !!(
    await tx.query(
      "SELECT id FROM memberships WHERE id=$1 AND state='active'",
      [r.uploader_scope.slice(7)],
    )
  ).rowCount;
}
async function readRow(tx: TenantTx, actor: Actor, id: string) {
  const r = (
    await tx.query(
      "SELECT a.*,v.deleted_at,s.state AS site_state,m.visibility FROM attachments a JOIN visitors v ON v.id=a.visitor_id AND v.site_id=a.site_id JOIN sites s ON s.id=a.site_id LEFT JOIN messages m ON m.id=a.message_id WHERE a.id=$1",
      [id],
    )
  ).rows[0];
  if (
    !r ||
    r.deleted_at ||
    r.site_state !== "active" ||
    ["deleting", "deleted"].includes(r.state)
  )
    throw new DomainError(404, "NOT_FOUND");
  if (actor.kind === "visitor") {
    if (
      r.site_id !== actor.siteId ||
      r.visitor_id !== actor.visitorId ||
      (r.message_id
        ? r.visibility !== "public"
        : r.uploader_scope !== scope(actor) ||
          r.uploader_session_id !== actor.sessionId ||
          r.uploader_identity_version !== actor.identityVersion)
    )
      throw new DomainError(404, "NOT_FOUND");
  } else if (!r.message_id && r.uploader_scope !== scope(actor))
    throw new DomainError(404, "NOT_FOUND");
  return r;
}
async function settle(tx: TenantTx, r: any, bytes: number | null) {
  const reservation = (
    await tx.query(
      "SELECT * FROM storage_reservations WHERE attachment_id=$1 FOR UPDATE",
      [r.id],
    )
  ).rows[0];
  if (!reservation) return;
  if (reservation.state === "reserved") {
    await tx.query(
      "UPDATE storage_accounts SET reserved_bytes=reserved_bytes-$2,used_bytes=used_bytes+$3 WHERE workspace_id=$1",
      [tx.workspaceId, reservation.amount, bytes ?? 0],
    );
    await tx.query(
      "UPDATE storage_reservations SET state=$2,amount=$3 WHERE attachment_id=$1",
      [r.id, bytes === null ? "released" : "settled", bytes ?? 0],
    );
  } else if (reservation.state === "settled" && bytes === null) {
    await tx.query(
      "UPDATE storage_accounts SET used_bytes=used_bytes-$2 WHERE workspace_id=$1",
      [tx.workspaceId, reservation.amount],
    );
    await tx.query(
      "UPDATE storage_reservations SET state='released',amount=0 WHERE attachment_id=$1",
      [r.id],
    );
  }
}
export async function attachReadyImages(
  tx: TenantTx,
  actor: Actor,
  conversation: any,
  messageId: string,
  ids: string[],
) {
  if (ids.length > 3 || new Set(ids).size !== ids.length)
    throw new DomainError(422, "INVALID_ATTACHMENTS");
  if (!ids.length) return [];
  if (actor.kind === "visitor") await assertVisitor(tx, actor);
  else {
    const current = (
      await tx.query(
        "SELECT id FROM memberships WHERE id=$1 AND user_id=$2 AND state='active'",
        [actor.membershipId, actor.userId],
      )
    ).rows[0];
    if (!current) throw new DomainError(404, "NOT_FOUND");
  }
  const rows = (
    await tx.query(
      "SELECT * FROM attachments WHERE id=ANY($1::uuid[])ORDER BY id FOR UPDATE",
      [ids],
    )
  ).rows;
  const map = new Map(rows.map((r) => [r.id, r]));
  for (const id of ids) {
    const r = map.get(id);
    if (
      !r ||
      r.site_id !== conversation.site_id ||
      r.visitor_id !== conversation.visitor_id ||
      r.uploader_scope !== scope(actor) ||
      (r.conversation_id && r.conversation_id !== conversation.id) ||
      (actor.kind === "visitor" &&
        (r.uploader_session_id !== actor.sessionId ||
          r.uploader_identity_version !== actor.identityVersion))
    )
      throw new DomainError(404, "NOT_FOUND");
    if (r.message_id)
      throw new DomainError(409, "ATTACHMENT_ALREADY_ATTACHED", {
        attachment_id: id,
      });
    ready(r);
  }
  const result = [];
  for (const [id, ordinal] of ids.map((id, i) => [id, i] as const)) {
    const r = (
      await tx.query(
        "UPDATE attachments SET state='attached',conversation_id=$2,message_id=$3,ordinal=$4,updated_at=now()WHERE id=$1 RETURNING *",
        [id, conversation.id, messageId, ordinal],
      )
    ).rows[0];
    result.push(safe(r));
  }
  return result;
}
export class AttachmentService {
  private stopped = false;
  private active = new Map<AbortController, Promise<unknown>>();
  private writers = new Set<Promise<unknown>>();
  constructor(
    private pool: Pool,
    private storage: StoragePort,
    private privacyWriter?: {
      writerOriginId: string;
      storageKind: "local" | "remote";
    },
  ) {}
  private transaction<T>(
    actor: Actor,
    fn: (tx: TenantTx) => Promise<T>,
    lock = false,
  ) {
    if (actor.kind === "member") return memberTx(this.pool, actor, fn, lock);
    return withTenant(this.pool, actor.workspaceId, async (tx) => {
      if (lock)
        await tx.query("SELECT id FROM workspaces WHERE id=$1 FOR UPDATE", [
          actor.workspaceId,
        ]);
      await assertVisitor(tx, actor, lock);
      return fn(tx);
    });
  }
  get(actor: Actor, id: string) {
    return this.transaction(actor, async (tx) =>
      safe(await readRow(tx, actor, id)),
    );
  }
  authorizeContent(actor: Actor, id: string) {
    return this.transaction(actor, async (tx) => {
      const r = await readRow(tx, actor, id);
      ready(r);
      return {
        key: r.ready_key as string,
        mime: r.mime as string,
        byte_size: r.byte_size as number,
      };
    });
  }
  async upload(
    actor: Actor,
    input: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>,
    metadata: { mime: string; conversation_id?: string; filename?: string },
  ) {
    if (this.stopped) throw new DomainError(503, "ATTACHMENTS_UNAVAILABLE");
    const controller = new AbortController();
    return this.track(controller, () =>
      this.uploadWork(actor, input, metadata, controller),
    );
  }
  private async uploadWork(
    actor: Actor,
    input: AsyncIterable<Uint8Array> | ReadableStream<Uint8Array>,
    metadata: { mime: string; conversation_id?: string; filename?: string },
    abort: AbortController,
  ) {
    if (this.stopped) throw new DomainError(503, "ATTACHMENTS_UNAVAILABLE");
    if (!["image/jpeg", "image/png", "image/webp"].includes(metadata.mime))
      throw new DomainError(422, "INVALID_IMAGE");
    if (actor.kind === "member" && !metadata.conversation_id)
      throw new DomainError(422, "CONVERSATION_REQUIRED");
    const id = randomUUID(),
      key = `quarantine/${actor.workspaceId}/${id}/${randomUUID()}`;
    const r = await this.transaction(
      actor,
      async (tx) => {
        let visitorId = actor.kind === "visitor" ? actor.visitorId : null,
          siteId = actor.kind === "visitor" ? actor.siteId : null;
        if (metadata.conversation_id) {
          const c = (
            await tx.query(
              "SELECT c.* FROM conversations c JOIN visitors v ON v.id=c.visitor_id AND v.site_id=c.site_id JOIN sites s ON s.id=c.site_id WHERE c.id=$1 AND v.deleted_at IS NULL AND s.state='active'FOR UPDATE OF c",
              [metadata.conversation_id],
            )
          ).rows[0];
          if (
            !c ||
            (actor.kind === "visitor" &&
              (c.visitor_id !== actor.visitorId || c.site_id !== actor.siteId))
          )
            throw new DomainError(404, "NOT_FOUND");
          visitorId = c.visitor_id;
          siteId = c.site_id;
        }
        await tx.query(
          "INSERT INTO storage_accounts(workspace_id)VALUES($1)ON CONFLICT DO NOTHING",
          [tx.workspaceId],
        );
        const account = (
          await tx.query(
            "SELECT * FROM storage_accounts WHERE workspace_id=$1 FOR UPDATE",
            [tx.workspaceId],
          )
        ).rows[0];
        if (
          account.limit_bytes !== null &&
          BigInt(account.used_bytes) +
            BigInt(account.reserved_bytes) +
            BigInt(MAX) >
            BigInt(account.limit_bytes)
        )
          throw new DomainError(409, "STORAGE_QUOTA");
        const row = (
          await tx.query(
            "INSERT INTO attachments(id,workspace_id,site_id,visitor_id,uploader_scope,uploader_session_id,uploader_identity_version,conversation_id,declared_mime,filename,quarantine_key)VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)RETURNING *",
            [
              id,
              tx.workspaceId,
              siteId,
              visitorId,
              scope(actor),
              actor.kind === "visitor" ? actor.sessionId : null,
              actor.kind === "visitor" ? actor.identityVersion : null,
              metadata.conversation_id ?? null,
              metadata.mime,
              metadata.filename
                ?.split("")
                .filter(
                  (char) =>
                    char.charCodeAt(0) >= 32 &&
                    char.charCodeAt(0) !== 127 &&
                    char !== "/" &&
                    char !== "\\",
                )
                .join("")
                .slice(0, 160) ?? null,
              key,
            ],
          )
        ).rows[0];
        await tx.query(
          "INSERT INTO attachment_objects(workspace_id,attachment_id,object_key)VALUES($1,$2,$3)",
          [tx.workspaceId, id, key],
        );
        await tx.query(
          "INSERT INTO storage_reservations(workspace_id,attachment_id,amount)VALUES($1,$2,$3)",
          [tx.workspaceId, id, MAX],
        );
        await tx.query(
          "UPDATE storage_accounts SET reserved_bytes=reserved_bytes+$2 WHERE workspace_id=$1",
          [tx.workspaceId, MAX],
        );
        return row;
      },
      true,
    );
    const timer = setTimeout(
      () => abort.abort(new Error("Upload timed out")),
      10000,
    );

    const reader = "getReader" in input ? input.getReader() : null;
    const iterator: AsyncIterator<Uint8Array> = reader
      ? {
          next: () => reader.read(),
          return: async () => {
            await reader.cancel();
            reader.releaseLock();
            return { done: true, value: undefined };
          },
        }
      : (input as AsyncIterable<Uint8Array>)[Symbol.asyncIterator]();
    const cancelInput = () => {
      void iterator.return?.().catch(() => {});
    };
    abort.signal.addEventListener("abort", cancelInput, { once: true });
    try {
      abort.signal.throwIfAborted();
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      for (;;) {
        const next = await this.bounded(iterator.next(), abort.signal);
        if (next.done) break;
        bytes += next.value.byteLength;
        if (bytes > MAX) {
          void iterator.return?.().catch(() => {});
          throw new DomainError(422, "IMAGE_TOO_LARGE");
        }
        chunks.push(next.value);
      }
      const buffer = Buffer.concat(chunks);
      await this.write(r, key, buffer, metadata.mime, abort.signal);

      return await this.transaction(
        actor,
        async (tx) => {
          const row = (
            await tx.query(
              "UPDATE attachments SET state='processing',updated_at=now()WHERE id=$1 AND state='uploading' RETURNING *",
              [id],
            )
          ).rows[0];
          if (!row) throw new DomainError(404, "NOT_FOUND");
          return safe(row);
        },
        true,
      );
    } catch (error) {
      let clean = false;
      const cleanup = AbortSignal.timeout(5000);
      try {
        await this.bounded(
          this.storage.delete(key, { signal: cleanup }),
          cleanup,
        );
        clean = true;
      } catch {}
      await withTenant(this.pool, actor.workspaceId, async (tx) => {
        await tx.query(
          "SELECT workspace_id FROM storage_accounts WHERE workspace_id=$1 FOR UPDATE",
          [tx.workspaceId],
        );
        await tx.query(
          "UPDATE attachments SET state='deleting',rejection_code=$2 WHERE id=$1",
          [id, error instanceof DomainError ? error.code : "UPLOAD_FAILED"],
        );
        if (clean) {
          await settle(tx, r, null);
          await tx.query("UPDATE attachments SET state='deleted'WHERE id=$1", [
            id,
          ]);
        }
      });
      throw error;
    } finally {
      clearTimeout(timer);
      abort.signal.removeEventListener("abort", cancelInput);
      void iterator.return?.().catch(() => {});
    }
  }
  private track<T>(controller: AbortController, fn: () => Promise<T>) {
    const work = Promise.resolve().then(fn);
    this.active.set(controller, work);
    return work.finally(() => this.active.delete(controller));
  }
  private bounded<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
    if (signal.aborted) {
      void promise.catch(() => {});
      return Promise.reject(signal.reason);
    }
    return new Promise((resolve, reject) => {
      const abort = () =>
        reject(signal.reason ?? new Error("Attachment processing stopped"));
      signal.addEventListener("abort", abort, { once: true });
      promise.then(
        (value) => {
          signal.removeEventListener("abort", abort);
          resolve(value);
        },
        (error) => {
          signal.removeEventListener("abort", abort);
          reject(error);
        },
      );
    });
  }
  private async write(
    source: { id: string; workspace_id: string },
    key: string,
    bytes: Uint8Array,
    mime: string,
    signal: AbortSignal,
  ) {
    signal.throwIfAborted();
    const writerId = randomUUID();
    await withTenant(this.pool, source.workspace_id, async (tx) => {
      const workspace = (
        await tx.query(
          "SELECT lifecycle FROM workspaces WHERE id=$1 FOR UPDATE",
          [source.workspace_id],
        )
      ).rows[0];
      if (workspace?.lifecycle !== "active")
        throw new DomainError(404, "NOT_FOUND");
      const fresh = (
        await tx.query("SELECT * FROM attachments WHERE id=$1", [source.id])
      ).rows[0];
      if (
        !fresh ||
        (fresh.state !== "uploading" && fresh.state !== "processing")
      )
        throw new DomainError(404, "NOT_FOUND");
      const site = (
        await tx.query("SELECT id FROM sites WHERE id=$1 FOR UPDATE", [
          fresh.site_id,
        ])
      ).rows[0];
      if (!site || !(await owner(tx, fresh)))
        throw new DomainError(404, "NOT_FOUND");
      await tx.query("SELECT id FROM attachments WHERE id=$1 FOR UPDATE", [
        source.id,
      ]);
      await tx.query(
        "INSERT INTO attachment_writers(id,workspace_id,attachment_id,object_key,state,deadline,storage_kind,writer_origin_id)VALUES($1,$2,$3,$4,'writing',now()+interval '10 seconds',$5,$6)",
        [
          writerId,
          source.workspace_id,
          source.id,
          key,
          this.privacyWriter?.storageKind ?? "unknown",
          this.privacyWriter?.writerOriginId ?? null,
        ],
      );
    });
    const writing = Promise.resolve().then(() =>
      this.storage.put(key, bytes, mime, { signal }),
    );
    const tracked = (async () => {
      let state: "settled" | "unknown" = "settled";
      try {
        await writing;
        if (signal.aborted) {
          try {
            await this.storage.delete(key, {
              signal: AbortSignal.timeout(5000),
            });
          } catch {
            /* settled: writer finished; privacy retries the object */
          }
        }
      } catch {
        state =
          this.privacyWriter?.storageKind === "local" ? "settled" : "unknown";
      }
      try {
        await withTenant(this.pool, source.workspace_id, (tx) =>
          tx.query(
            "UPDATE attachment_writers SET state=$2 WHERE id=$1 AND state='writing'",
            [writerId, state],
          ),
        );
      } catch {
        /* leave writing until a later durable pass */
      }
    })();
    this.writers.add(tracked);
    void tracked.then(
      () => this.writers.delete(tracked),
      () => this.writers.delete(tracked),
    );
    await this.bounded(writing, signal);
    signal.throwIfAborted();
    await tracked;
  }
  async process(job: Job) {
    if (this.stopped) return;
    const controller = new AbortController();
    return this.track(controller, () => this.run(job, controller));
  }
  private async run(job: Job, controller: AbortController) {
    const signal = controller.signal,
      timer = setTimeout(
        () => controller.abort(new Error("Attachment processing timed out")),
        10000,
      );
    let heartbeat: Promise<void> | null = null;
    const heartbeatTimer = setInterval(() => {
      if (heartbeat || signal.aborted) return;
      heartbeat = withTenant(this.pool, job.workspace_id, async (tx) => {
        const result = (
          await tx.query("SELECT heartbeat_attachment_job($1,$2)AS ok", [
            job.attachment_id,
            job.fence,
          ])
        ).rows[0];
        if (!result.ok) controller.abort(new Error("Attachment lease lost"));
      })
        .catch((error) => controller.abort(error))
        .finally(() => {
          heartbeat = null;
        });
    }, 5000);
    let outputKey: string | undefined;
    let source: any;
    try {
      source = await withTenant(this.pool, job.workspace_id, async (tx) => {
        const row = (
          await tx.query("SELECT * FROM attachments WHERE id=$1", [
            job.attachment_id,
          ])
        ).rows[0];
        source = row;
        if (
          row?.state !== "processing" ||
          !(await owner(tx, row)) ||
          !(
            await tx.query("SELECT attachment_fence_current($1,$2)AS ok", [
              job.attachment_id,
              job.fence,
            ])
          ).rows[0].ok
        )
          throw new DomainError(404, "NOT_FOUND");
        return row;
      });
      const orphanKeys = (
        await withTenant(this.pool, job.workspace_id, (tx) =>
          tx.query(
            "SELECT object_key FROM attachment_objects WHERE attachment_id=$1 AND object_key<>$2",
            [source.id, source.quarantine_key],
          ),
        )
      ).rows;
      for (const item of orphanKeys)
        await this.bounded(
          this.storage.delete(item.object_key, { signal }),
          signal,
        );
      const stream = await this.bounded(
        this.storage.open(source.quarantine_key, { signal }),
        signal,
      );
      const reader = stream.getReader(),
        chunks: Uint8Array[] = [];
      let length = 0;
      try {
        for (;;) {
          const next = await this.bounded(reader.read(), signal);
          if (next.done) break;
          length += next.value.byteLength;
          if (length > MAX) throw new DomainError(422, "IMAGE_TOO_LARGE");
          chunks.push(next.value);
        }
      } finally {
        await reader.cancel().catch(() => {});
        reader.releaseLock();
      }
      signal.throwIfAborted();
      const bytes = Buffer.concat(chunks),
        signature = bytes.subarray(0, 12);
      const mime = signature
        .subarray(0, 8)
        .equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
        ? "image/png"
        : signature[0] === 255 && signature[1] === 216 && signature[2] === 255
          ? "image/jpeg"
          : signature.subarray(0, 4).toString() === "RIFF" &&
              signature.subarray(8, 12).toString() === "WEBP"
            ? "image/webp"
            : null;
      if (!mime || mime !== source.declared_mime)
        throw new DomainError(422, "INVALID_IMAGE");
      const decoder = sharp(bytes, {
        limitInputPixels: 25000000,
        animated: true,
      }).timeout({ seconds: 10 });
      const abortDecode = () => decoder.destroy(signal.reason);
      signal.addEventListener("abort", abortDecode, { once: true });
      let metadata: Metadata, encoded: Buffer;
      try {
        try {
          metadata = await this.bounded(decoder.metadata(), signal);
        } catch (error) {
          if (signal.aborted) throw error;
          throw new DomainError(422, "INVALID_IMAGE");
        }
        if (
          !metadata.width ||
          !metadata.height ||
          metadata.width > 10000 ||
          metadata.height > 10000 ||
          metadata.width * metadata.height > 25000000 ||
          (mime === "image/webp" && (metadata.pages ?? 1) > 1)
        )
          throw new DomainError(422, "INVALID_IMAGE");
        const pipeline =
          mime === "image/png"
            ? decoder.png()
            : mime === "image/jpeg"
              ? decoder.jpeg()
              : decoder.webp();
        try {
          encoded = await this.bounded(pipeline.toBuffer(), signal);
        } catch (error) {
          if (signal.aborted) throw error;
          throw new DomainError(422, "INVALID_IMAGE");
        }
      } finally {
        signal.removeEventListener("abort", abortDecode);
        decoder.destroy();
      }
      if (encoded.byteLength > MAX)
        throw new DomainError(422, "IMAGE_TOO_LARGE");
      outputKey = `images/${job.workspace_id}/${source.id}/${job.fence}-${randomUUID()}`;
      await withTenant(this.pool, job.workspace_id, async (tx) => {
        if (!(await owner(tx, source))) throw new DomainError(404, "NOT_FOUND");
        const row = (
          await tx.query(
            "SELECT state FROM attachments WHERE id=$1 FOR UPDATE",
            [source.id],
          )
        ).rows[0];
        if (
          row?.state !== "processing" ||
          !(
            await tx.query("SELECT attachment_fence_current($1,$2)AS ok", [
              source.id,
              job.fence,
            ])
          ).rows[0].ok
        )
          throw new DomainError(404, "NOT_FOUND");
        signal.throwIfAborted();
        await tx.query(
          "INSERT INTO attachment_objects(workspace_id,attachment_id,object_key)VALUES($1,$2,$3)",
          [job.workspace_id, source.id, outputKey],
        );
      });
      await this.write(source, outputKey, encoded, mime, signal);

      signal.throwIfAborted();
      await withTenant(this.pool, job.workspace_id, async (tx) => {
        if (!(await owner(tx, source))) throw new DomainError(404, "NOT_FOUND");
        const row = (
          await tx.query("SELECT * FROM attachments WHERE id=$1 FOR UPDATE", [
            source.id,
          ])
        ).rows[0];
        if (
          row?.state !== "processing" ||
          !(
            await tx.query("SELECT attachment_fence_current($1,$2)AS ok", [
              source.id,
              job.fence,
            ])
          ).rows[0].ok
        )
          throw new DomainError(404, "NOT_FOUND");
        signal.throwIfAborted();
        await tx.query(
          "SELECT workspace_id FROM storage_accounts WHERE workspace_id=$1 FOR UPDATE",
          [job.workspace_id],
        );
        await settle(tx, row, encoded.length);
        await tx.query(
          "UPDATE attachments SET state='ready',ready_key=$2,mime=$3,byte_size=$4,width=$5,height=$6,sha256=$7,updated_at=now()WHERE id=$1",
          [
            source.id,
            outputKey,
            mime,
            encoded.length,
            metadata.width,
            metadata.height,
            createHash("sha256").update(encoded).digest("hex"),
          ],
        );
      });
      outputKey = undefined;
      const cleanup = AbortSignal.timeout(5000);
      try {
        await this.bounded(
          this.storage.delete(source.quarantine_key, { signal: cleanup }),
          cleanup,
        );
      } catch {
        await withTenant(this.pool, job.workspace_id, (tx) =>
          tx.query("SELECT release_attachment_job($1,$2,1)", [
            source.id,
            job.fence,
          ]),
        );
      }
    } catch (error) {
      if (outputKey) {
        const cleanup = AbortSignal.timeout(5000);
        await this.bounded(
          this.storage.delete(outputKey, { signal: cleanup }),
          cleanup,
        ).catch(() => {});
      }
      if (source) {
        const current = (
          await withTenant(this.pool, job.workspace_id, (tx) =>
            tx.query("SELECT attachment_fence_current($1,$2)AS ok", [
              source.id,
              job.fence,
            ]),
          )
        ).rows[0].ok;
        if (!current) return;
        const invalid = error instanceof DomainError;
        let clean = false;
        if (invalid || source.attempts >= 3) {
          const cleanup = AbortSignal.timeout(5000);
          try {
            const keys = (
              await withTenant(this.pool, job.workspace_id, (tx) =>
                tx.query(
                  "SELECT object_key FROM attachment_objects WHERE attachment_id=$1",
                  [source.id],
                ),
              )
            ).rows;
            for (const item of keys)
              await this.bounded(
                this.storage.delete(item.object_key, { signal: cleanup }),
                cleanup,
              );
            clean = true;
          } catch {}
        }
        await withTenant(this.pool, job.workspace_id, async (tx) => {
          const row = (
            await tx.query("SELECT * FROM attachments WHERE id=$1 FOR UPDATE", [
              source.id,
            ])
          ).rows[0];
          if (
            row?.state !== "processing" ||
            !(
              await tx.query("SELECT attachment_fence_current($1,$2)AS ok", [
                source.id,
                job.fence,
              ])
            ).rows[0].ok
          )
            return;
          if (invalid || row.attempts >= 3) {
            if (!clean) {
              await tx.query(
                "UPDATE attachments SET state='deleting',rejection_code=$2,attempts=attempts+1 WHERE id=$1",
                [
                  row.id,
                  invalid ? (error as DomainError).code : "PROCESSING_FAILED",
                ],
              );
            } else {
              await tx.query(
                "SELECT workspace_id FROM storage_accounts WHERE workspace_id=$1 FOR UPDATE",
                [job.workspace_id],
              );
              await settle(tx, row, null);
              await tx.query(
                "UPDATE attachments SET state='rejected',rejection_code=$2,attempts=attempts+1 WHERE id=$1",
                [
                  row.id,
                  invalid ? (error as DomainError).code : "PROCESSING_FAILED",
                ],
              );
            }
          } else {
            await tx.query(
              "UPDATE attachments SET attempts=attempts+1 WHERE id=$1",
              [row.id],
            );
            await tx.query("SELECT release_attachment_job($1,$2,1)", [
              row.id,
              job.fence,
            ]);
          }
        });
      }
    } finally {
      clearTimeout(timer);
      clearInterval(heartbeatTimer);
      await heartbeat;
    }
  }
  async tick(jobPool: Pool) {
    if (this.stopped) return;
    const work = [];
    for (let i = 0; i < 2; i++) {
      const job = (
        await jobPool.query("SELECT * FROM claim_attachment_job('process')")
      ).rows[0];
      if (job) work.push(this.process(job));
    }
    await Promise.all(work);
  }
  async gc(jobPool: Pool) {
    if (this.stopped) return;
    const controller = new AbortController();
    return this.track(controller, () => this.gcWork(jobPool, controller));
  }
  private async gcWork(jobPool: Pool, controller: AbortController) {
    const timer = setTimeout(
      () => controller.abort(new Error("Attachment cleanup timed out")),
      10000,
    );
    try {
      for (let i = 0; i < 2; i++) {
        controller.signal.throwIfAborted();
        const job = (
          await jobPool.query("SELECT * FROM claim_attachment_job('gc')")
        ).rows[0];
        if (!job) break;
        const row = await withTenant(
          this.pool,
          job.workspace_id,
          async (tx) => {
            const r = (
              await tx.query(
                "SELECT * FROM attachments WHERE id=$1 FOR UPDATE",
                [job.attachment_id],
              )
            ).rows[0];
            if (
              !r ||
              !(
                await tx.query("SELECT attachment_fence_current($1,$2)AS ok", [
                  job.attachment_id,
                  job.fence,
                ])
              ).rows[0].ok
            )
              return null;
            const deleted = !(
              await tx.query(
                "SELECT v.id FROM visitors v JOIN sites s ON s.id=v.site_id JOIN workspaces w ON w.id=v.workspace_id WHERE v.id=$1 AND v.deleted_at IS NULL AND s.state='active'AND w.lifecycle='active'",
                [r.visitor_id],
              )
            ).rowCount;
            r.object_keys = (
              await tx.query(
                "SELECT object_key FROM attachment_objects WHERE attachment_id=$1",
                [r.id],
              )
            ).rows.map((item) => item.object_key);
            if (
              !deleted &&
              (r.state === "attached" ||
                (r.state === "ready" &&
                  new Date(r.expires_at).getTime() > Date.now()))
            ) {
              r.keep = true;
              r.object_keys = r.object_keys.filter(
                (key: string) => key !== r.ready_key,
              );
              return r;
            }
            if (
              !deleted &&
              r.state !== "deleting" &&
              new Date(r.expires_at).getTime() > Date.now()
            ) {
              await tx.query("SELECT release_attachment_job($1,$2,86400)", [
                r.id,
                job.fence,
              ]);
              return null;
            }
            await tx.query(
              "UPDATE attachments SET state='deleting'WHERE id=$1",
              [r.id],
            );
            return r;
          },
        );
        if (!row) continue;
        try {
          for (const key of [
            ...new Set(
              [
                ...row.object_keys,
                row.quarantine_key,
                ...(row.keep ? [] : [row.ready_key]),
              ].filter(Boolean),
            ),
          ])
            await this.bounded(
              this.storage.delete(key, { signal: controller.signal }),
              controller.signal,
            );
          await withTenant(this.pool, job.workspace_id, async (tx) => {
            if (row.keep) {
              await tx.query("SELECT release_attachment_job($1,$2,86400)", [
                row.id,
                job.fence,
              ]);
              return;
            }
            const r = (
              await tx.query(
                "SELECT * FROM attachments WHERE id=$1 AND state='deleting'FOR UPDATE",
                [row.id],
              )
            ).rows[0];
            if (
              !r ||
              !(
                await tx.query("SELECT attachment_fence_current($1,$2)AS ok", [
                  row.id,
                  job.fence,
                ])
              ).rows[0].ok
            )
              return;
            controller.signal.throwIfAborted();
            await tx.query(
              "SELECT workspace_id FROM storage_accounts WHERE workspace_id=$1 FOR UPDATE",
              [job.workspace_id],
            );
            await settle(tx, r, null);
            await tx.query(
              "UPDATE attachments SET state='deleted',ready_key=NULL WHERE id=$1",
              [row.id],
            );
          });
        } catch {
          await withTenant(this.pool, job.workspace_id, (tx) =>
            tx.query("SELECT release_attachment_job($1,$2,1)", [
              row.id,
              job.fence,
            ]),
          );
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }
  async stop() {
    this.stopped = true;
    for (const c of this.active.keys())
      c.abort(new Error("Attachment service stopped"));
    await Promise.allSettled([...this.active.values()]);
    await this.bounded(
      Promise.allSettled([...this.writers]),
      AbortSignal.timeout(10000),
    );
  }
}
