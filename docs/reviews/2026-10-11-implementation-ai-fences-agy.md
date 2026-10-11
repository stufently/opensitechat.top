### Два бага в предикате

1. **Не проверяется жизненный цикл воркспейса (`lifecycle`)**:
   Запрос `SELECT id FROM workspaces WHERE id=$1 FOR UPDATE` только блокирует строку, но не выбирает `lifecycle`, а результат `tx.query` вовсе игнорируется. Если воркспейс находится в состоянии `importing`, `deleting` или `deleted` (или отсутствует), предикат всё равно может вернуть `true`.

2. **Не проверяется статус сайта (`state`) и его привязка к диалогу**:
   Запрашивается только `site_ai_settings`, но состояние самого сайта (`sites.state: active/disabled/deleting`) не проверяется. Если сайт выключен (`disabled`) или удаляется (`deleting`), предикат пропускает ответ копайлота. Кроме того, `run.site_id` не валидируется на совпадение с `conv.site_id`.

*(Примечание: в запросе диалога `v.deleted_at` коллизит и затирает `c.deleted_at` в объекте строки, поэтому для надежности `v.deleted_at` стоит алиасить).*

---

### Исправленный код

```typescript
  private async lock(tx: TenantTx, run: any) {
    const ws = (
      await tx.query(
        "SELECT lifecycle FROM workspaces WHERE id=$1 FOR UPDATE",
        [tx.workspaceId],
      )
    ).rows[0];

    const conv = (
      await tx.query(
        "SELECT c.*, v.deleted_at AS visitor_deleted_at, v.blocked_at FROM conversations c JOIN visitors v ON v.id=c.visitor_id AND v.workspace_id=c.workspace_id WHERE c.id=$1 FOR UPDATE OF c",
        [run.conversation_id],
      )
    ).rows[0];

    // Проверяем site_ai_settings вместе со статусом сайта (s.state)
    const siteSettings = (
      await tx.query(
        "SELECT sas.*, s.state AS site_state FROM site_ai_settings sas JOIN sites s ON s.id=sas.site_id WHERE sas.site_id=$1 FOR UPDATE OF sas, s",
        [run.site_id],
      )
    ).rows[0];

    const trigger = (
      await tx.query(
        "SELECT max(seq) AS seq FROM messages WHERE conversation_id=$1 AND sender_kind='visitor' AND visibility='public'",
        [run.conversation_id],
      )
    ).rows[0]?.seq;

    const requester = (
      await tx.query(
        "SELECT 1 FROM memberships WHERE id=$1 AND state='active'",
        [run.requested_by],
      )
    ).rows[0];

    return Boolean(
      ws?.lifecycle === "active" &&
        conv &&
        conv.site_id === run.site_id &&
        siteSettings?.site_state === "active" &&
        siteSettings?.enabled &&
        requester &&
        !conv.deleted_at &&
        !conv.visitor_deleted_at &&
        !conv.blocked_at &&
        ["open", "pending"].includes(conv.status) &&
        siteSettings.provider === run.provider &&
        siteSettings.knowledge_version === run.knowledge_version &&
        conv.handling_version === run.handling_version &&
        trigger != null &&
        String(trigger) === String(run.trigger_seq),
    );
  }
```
