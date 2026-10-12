# API и исходящие вебхуки

Схема действующих HTTP-маршрутов: `GET /api/v1/openapi`. `W` ниже означает `/api/v1/workspaces/{workspace_id}`. API-токен передаётся как `Authorization: Bearer osc_api_…`. Токен привязан к workspace, выдавшему сотруднику и выбранным scopes; cookie не расширяет его права. Отозванный токен, неактивный issuer и понижение issuer до Agent прекращают доступ. Токены не работают для auth, настроек доступа, удаления, экспорта, биллинга, интеграций или WebSocket. Auto-HEAD также запрещён. Список разрешённых операций и scope каждой операции публикуется в OpenAPI через `x-api-token-scope`.

Создание токена и настройка получателя доступны Admin/Owner с обычной сессией; в SaaS требуется TOTP текущей сессии. `POST W/api-tokens` принимает `name`, непустой список `scopes` и необязательный `expires_in_days` от 1 до 365, по умолчанию 90. Секрет возвращается один раз. `GET W/api-tokens` возвращает только метаданные; `DELETE W/api-tokens/{id}` отзывает токен.

`POST W/webhooks` принимает публичный HTTPS-адрес, `event_types` и `include_body`, по умолчанию false. Поддерживаются только порт 443 и адреса, полностью разрешающиеся в публичные IP. Redirect не выполняется. DNS проверяется при настройке и перед отправкой, соединение привязывается к проверенному IP, TLS проверяет исходное имя. `PATCH`/`DELETE W/webhooks/{id}` требуют `expected_version`; устаревшая версия возвращает 409. `POST W/webhooks/{id}/rotate` также требует версию и возвращает новый секрет один раз; старый участвует в подписи 24 часа. Действительный срок `previous_valid_until` берётся из БД и становится null после истечения.

Каждый POST содержит JSON envelope версии 1:

```json
{
  "event_id": "a0e38a41-6a81-4865-8a08-0a2869f54f66",
  "type": "conversation.created",
  "schema_version": 1,
  "occurred_at": "2026-10-12T00:00:00.000Z",
  "data": {
    "conversation_id": "30328090-6a75-4515-862b-f330ce96e598",
    "site_id": "a4c5703c-bb10-4161-8f57-f770e336dd87",
    "created_at": "2026-10-12T00:00:00.000Z"
  }
}
```

| Событие | Поля `data` |
| --- | --- |
| `conversation.created` | conversation_id, site_id, created_at |
| `message.created` | conversation_id, message_id, sender_kind, created_at; body только при явном opt-in |
| `conversation.assigned` | conversation_id, assignee_membership_id; null означает снятие назначения |
| `conversation.resolved` | conversation_id, resolved_at |
| `conversation.handoff` | conversation_id, reason из конечного каталога; неизвестная причина становится OTHER |

Приватные notes, контакты, email, произвольные причины передачи и клиентские secrets в envelope не попадают. Источник схем — `packages/contracts/src/integrations.ts` (`WebhookEnvelopeSchema`). Получатель проверяет схему после подписи.

Заголовки: `X-OSC-Event-Id`, `X-OSC-Timestamp` (Unix seconds), `X-OSC-Signature`. Подпись — HMAC-SHA256 от байтов `timestamp + "." + raw_body`, ключ — полный выданный секрет. Значение: `v1=<64 hex>`. Во время смены секрета заголовок содержит две подписи, разделённые запятой; достаточно проверить одну известным действующим ключом. JSON нельзя разобрать и сериализовать заново перед проверкой.

Минимальная проверка на Node.js; HTTP-приложение должно предоставить исходный Buffer без преобразования body:

```js
import { createHmac, timingSafeEqual } from "node:crypto";

export function authentic(rawBody, timestamp, signature, secrets, now = Date.now()) {
  if (!Buffer.isBuffer(rawBody) || rawBody.length > 65536 ||
      typeof timestamp !== "string" || !/^\d{1,12}$/.test(timestamp) ||
      typeof signature !== "string" || signature.length > 140) return false;
  const seconds = Number(timestamp);
  if (!Number.isSafeInteger(seconds) || Math.abs(now / 1000 - seconds) > 300) return false;
  const values = signature.split(",");
  if (values.length < 1 || values.length > 2 || values.some(v => !/^v1=[a-f0-9]{64}$/.test(v))) return false;
  return secrets.some(secret => {
    const expected = createHmac("sha256", secret).update(timestamp + ".").update(rawBody).digest();
    return values.some(value => timingSafeEqual(expected, Buffer.from(value.slice(3), "hex")));
  });
}
```

Проверяйте окно ±5 минут, UUID `X-OSC-Event-Id` и его равенство `event_id` в проверенном body. Сохраняйте event_id в собственной БД с уникальным ограничением вместе с результатом обработки: повторная доставка не должна повторять действие. Верните 2xx после надёжного сохранения события; остальные коды, timeout и неизвестный результат учитываются отправителем. Exactly-once для удалённого HTTP-действия не обещается.

Отправитель делает до шести попыток с интервалами 1 минута, 5 минут, 30 минут, 2 часа и 12 часов; event_id остаётся прежним, timestamp и подпись обновляются. Финальные ошибки видны в `GET W/webhook-deliveries?endpoint_id=…` и панели интеграций. Только dead-доставку можно повторить через `POST W/webhook-deliveries/{id}/retry` с `idempotency_key` UUID. Сохраните этот UUID для повторения самого запроса. Отключение получателя, удаление/блокировка данных и maintenance проверяются перед физической отправкой.

Тесты используют настоящий локальный TLS-получатель с внедрённым DNS/transport; это проверка протокола и барьеров, а не свидетельство доступности внешнего production-получателя.
