thought
...
Ниже представлены выявленные дефекты в текущей реализации, сгруппированные по степени критичности (Severity: High / Medium / Low).

---

### 1. [HIGH] Нарушение инварианта фенсинга и дублирование внешних эффектов при сбое ACK
* **Файл:** `packages/adapters/src/queue/outbox.ts` (и `packages/db/migrations/0005-outbox-fencing.sql`)
* **Сценарий:** 
  1. В методе `OutboxDispatcher.dispatchBatch()` вызывается `SELECT acknowledge_outbox($1, $2)`. Хранимая процедура возвращает булево значение (`false`, если лиз истёк или `item.fence <> p_fence`).
  2. Код `dispatchBatch` не проверяет возвращаемое значение `acknowledge_outbox`: запрос выполняется успешно, транзакция фиксируется (`COMMIT`), исключение не выбрасывается. Устаревший воркер ошибочно считает обработку успешной, событие не переводится в `state='done'`, а лиз остаётся в неконсистентном состоянии.
  3. Внешние эффекты (`boss.send` и `pg_notify`) инициируются **до** коммита `acknowledge_outbox`. Если транзакция подтверждения завершится ошибкой, блок `catch` вернёт событие в `pending`, и при следующем проходе воркера эффекты будут отправлены повторно (нарушение требования исключения повторных эффектов). Если же событие не найдено (`!event`), выполняется `continue` без снятия/закрытия лиза, что приводит к зависанию события на 30 секунд и бесконечным повторным выборкам.
* **Исправление:** 
  Проверять результат функции подтверждения (`if (!res.rows[0]?.acknowledge_outbox) throw new Error('FENCE_MISMATCH')`). При отсутствии события (`!event`) снимать задачу с исполнения или переводить в `failed`. Публикацию в очередь/нотификацию выполнять строго после коммита ACK в БД, либо оформлять двухфазный переход.

---

### 2. [HIGH] Обход запрета публичной регистрации в self-hosted режиме через trailing slash
* **Файл:** `apps/api/src/plugins/auth.ts`
* **Сценарий:** 
  В роуте `/api/auth/*` проверка запрета регистрации выполнена через строгое сравнение строки:
  ```typescript
  if (req.url.split('?')[0] === '/api/auth/sign-up/email' && !c.signup) throw new DomainError(403, 'SIGNUP_DISABLED');
  ```
  Если клиент отправляет запрос с завершающим слэшем `POST /api/auth/sign-up/email/` (или с нормализуемым путём), проверка не срабатывает. Запрос передаётся в `auth.handler(new Request(...))`, где роутер `Better Auth` нормализует URL (отсекая слэш) и успешно создаёт новую учётную запись даже при `c.signup === false`.
* **Исправление:** 
  Нормализовать путь перед валидацией:
  ```typescript
  const pathname = new URL(req.url, c.publicUrl).pathname.replace(/\/+$/, '');
  if (pathname === '/api/auth/sign-up/email' && !c.signup) throw new DomainError(403, 'SIGNUP_DISABLED');
  ```
  Либо отключить регистрацию в конфигурации Better Auth (`emailAndPassword: { enabled: true, sendResetPassword: ... }`, хук на `before` создания пользователя).

---

### 3. [HIGH] Падение с ошибкой уникальности (500 Internal Error) и нежелательный reopen при ответе оператора в закрытый диалог
* **Файл:** `packages/domain/src/conversations/service.ts`
* **Сценарий:** 
  1. Посетитель завершил диалог A (`status = 'resolved'`) и создал новый активный диалог B (`status = 'open'`).
  2. Оператор (`current.kind === 'member'`) отправляет сообщение или внутреннюю заметку (`visibility: 'private'`) в старый диалог A.
  3. В `sendMessage` проверка наличия активного диалога выполняется **только** для `current.kind === 'visitor'`:
  ```typescript
  if (row.status === 'resolved') {
    if (current.kind === 'visitor') { ... }
    row = (await tx.query("UPDATE conversations SET status='open',resolved_at=NULL,handling_mode='human_queue',assignee_id=NULL... WHERE id=$1 RETURNING *", [id])).rows[0];
  }
  ```
  4. База данных пытается выполнить `UPDATE` диалога A в статус `open`. Срабатывает уникальный индекс `one_active_conversation ON conversations(workspace_id, site_id, visitor_id) WHERE status IN ('open', 'pending')`, так как диалог B уже открыт.
  5. Происходит аварийный откат транзакции с необработанной ошибкой PostgreSQL `23505 (unique_violation)` и ответом `500 INTERNAL_ERROR`. Кроме того, добавление приватной заметки оператором сбрасывает назначенного оператора (`assignee_id=NULL`) и открывает диалог в общую очередь.
* **Исправление:** 
  Проверять отсутствие открытого диалога перед открытием и для оператора. Не переводить диалог в `open` и не сбрасывать `assignee_id`, если добавляется приватная заметка (`input.visibility === 'private'`).

---

### 4. [HIGH] Отсутствие Row-Level Security (RLS) на таблице `realtime_heads`
* **Файл:** `packages/db/migrations/0004-conversations.sql`
* **Сценарий:** 
  В миграции `0004-conversations.sql` включение RLS (`ENABLE ROW LEVEL SECURITY`, `FORCE ROW LEVEL SECURITY`) и политика `tenant_isolation` накладываются динамическим блоком только на список таблиц:
  `'visitors'`, `'visitor_sessions'`, `'contacts'`, `'conversations'`, `'messages'`, `'message_dedup'`, `'command_idempotency'`, `'conversation_events'`, `'read_positions'`, `'outbox_events'`, `'event_consumptions'`, `'scheduler_due'`.
  Таблица `realtime_heads` в данный массив не включена. Хотя на неё выдан `GRANT SELECT TO osc_realtime`, таблица содержит `workspace_id`, `conversation_id` и счетчики последовательностей, не имея защиты RLS от утечки данных между тенантами при прямом доступе.
* **Исправление:** 
  Включить `realtime_heads` в массив защищаемых таблиц:
  ```sql
  ALTER TABLE realtime_heads ENABLE ROW LEVEL SECURITY;
  ALTER TABLE realtime_heads FORCE ROW LEVEL SECURITY;
  CREATE POLICY tenant_isolation ON realtime_heads TO osc_tenant USING(workspace_id=tenant_id()) WITH CHECK(workspace_id=tenant_id());
  ```

---

### 5. [MEDIUM] Заблокированный посетитель может проходить аутентификацию и обновлять сессию
* **Файл:** `packages/domain/src/identity/visitor.ts` (и `packages/db/migrations/0004-conversations.sql`)
* **Сценарий:** 
  1. Представление `auth_visitor_sessions` проверяет `v.deleted_at IS NULL`, но не проверяет `v.blocked_at IS NULL`.
  2. Метод `VisitorService.authenticate(token)` успешно аутентифицирует заблокированного посетителя.
  3. В `assertVisitor()` также нет проверки `row.blocked_at`. Более того, метод выполняет `UPDATE visitor_sessions SET last_seen_at=now(), expires_at=now()+interval'30 days'` — продлевая жизнь сессии заблокированного пользователя. Проверка `blocked_at` есть только локально в `ConversationsService.transaction()`, поэтому любой прямой потребитель `assertVisitor` пропустит заблокированного посетителя.
* **Исправление:** 
  В `0004-conversations.sql` в `auth_visitor_sessions` добавить условие `AND v.blocked_at IS NULL`. В `assertVisitor()` добавить явную проверку:
  ```typescript
  if (row.blocked_at) throw new DomainError(403, 'VISITOR_BLOCKED');
  ```

---

### 6. [MEDIUM] Необработанное исключение `TypeError` (HTTP 500) при невалидном `origin` в `createSite`
* **Файл:** `packages/domain/src/workspaces/service.ts`
* **Сценарий:** 
  В схеме `SiteInput` (`apps/api/src/routes/administration.ts`) поле `origin` валидируется как обычная строка: `Type.Optional(Type.String({maxLength:500}))`.
  В `WorkspacesService.createSite()` парсинг выполняется через `new URL(input.origin)`. Если клиент передает строку, не являющуюся валидным URL (например, `origin: "invalid_domain"`), конструктор `URL` выбрасывает нативный `TypeError: Invalid URL`.
  Так как ошибка не перехвачена и не является `DomainError`, Fastify `setErrorHandler` транслирует её в ответ с кодом `500 INTERNAL_ERROR` вместо ожидаемого клиентского `400` или `422`.
* **Исправление:** 
  Обернуть парсинг в блок `try/catch` и выбрасывать доменную ошибку:
  ```typescript
  if (input.origin) {
    let url: URL;
    try { url = new URL(input.origin); } catch { throw new DomainError(422, 'INVALID_ORIGIN'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      throw new DomainError(422, 'INVALID_ORIGIN');
    }
    // ...
  }
  ```

---

### 7. [LOW] Несовместимость типа `key uuid` в `command_idempotency` с произвольными ключами идемпотентности
* **Файл:** `packages/db/migrations/0004-conversations.sql` (и `packages/domain/src/conversations/service.ts`)
* **Сценарий:** 
  В схеме таблицы `command_idempotency` колонка `key` имеет тип `uuid NOT NULL`. В методе `createConversation(actor, input, key: string)` параметр типизирован как строка без предварительной валидации формата UUID.
  Если клиент отправляет произвольный строковый ключ (хэш, nano-id или текстовый идентификатор запроса), PostgreSQL не может привести строку к типу UUID и прерывает транзакцию ошибкой `22P02: invalid input syntax for type uuid`, что возвращает пользователю `500 Internal error`.
* **Исправление:** 
  В миграции объявить `key text NOT NULL`, либо валидировать входной `key` регулярным выражением формата UUID на уровне контракта и возвращать `400 VALIDATION_ERROR`.

---

### 8. [LOW] Аварийное падение `timingSafeEqual` с ошибкой `RangeError` (HTTP 500) при многобайтовом `x-setup-token`
* **Файл:** `apps/api/src/plugins/auth.ts`
* **Сценарий:** 
  При первичной установке в `/api/v1/setup`:
  ```typescript
  const provided = String(req.headers['x-setup-token'] ?? '');
  if (provided.length !== c.setupToken.length || !timingSafeEqual(Buffer.from(provided), Buffer.from(c.setupToken))) {
    throw new DomainError(403, 'INVALID_SETUP_TOKEN');
  }
  ```
  `provided.length` проверяет количество символов (UTF-16 code units). Если злоумышленник передает строку той же символьной длины, но содержащую многобайтовые символы UTF-8, размер `Buffer.from(provided)` в байтах будет отличаться от `Buffer.from(c.setupToken)`.
  Функция `crypto.timingSafeEqual` в Node.js выбрасывает фатальный `RangeError: Input buffers must have the same byte length`. Из-за отсутствия перехвата запрос завершается кодом `500 INTERNAL_ERROR` вместо `403 INVALID_SETUP_TOKEN`.
* **Исправление:** 
  Сравнивать байтовые длины буферов перед вызовом:
  ```typescript
  const bProvided = Buffer.from(provided);
  const bExpected = Buffer.from(c.setupToken);
  if (bProvided.length !== bExpected.length || !timingSafeEqual(bProvided, bExpected)) {
    throw new DomainError(403, 'INVALID_SETUP_TOKEN');
  }
  ```
