# OpenSiteChat: спецификация реализации v1

Версия 1.3 · 12 октября 2026 года. Нормативные требования к приложению; реализация закрытой альфы начата. Наличие требования здесь не означает его выполнение: [фактическое покрытие и проверки](../../acceptance/implementation-progress.md).

Уточнение владельца 12 октября: сначала бесплатные self-hosted и облачная версия. Платную версию делать после появления пользователей, заранее её не реализовывать. Поэтому Team, subscriptions, checkout, payment adapters/webhooks, prepaid AI и платёжные критерии ниже — отложенные проектные заметки, **не требования текущей реализации или выпуска**. Задача15 теперь реализует только ограничения ресурсов бесплатного облака. Существующий технический учёт ИИ сохраняется; продажи credits не добавляются. Юрисдикция и платёжный провайдер сейчас не выбираются.

Уточнение владельца при реализации: ИИ внутри чата и проверки используют локальные Codex/Grok CLI. [Принятый ADR0001](../../adr/0001-local-cli-ai.md) заменяет OpenAI/Ollama adapters и обязательные embeddings на CLI generation/FTS retrieval; локальный запуск CLI не обеспечивает offline inference. Остальные quality/fencing/budget требования сохраняются.

Основание: [продуктовая спецификация](2026-10-11-opensitechat-design.md), [конкуренты](../../research/2026-10-11-competitors.md), [исследование стеков](../../research/2026-10-11-competitor-stacks.md). Этот документ конкретизирует поведение и контракты. При расхождении технических деталей действует этот документ; продуктовые границы и выбранная Apache 2.0 сохраняются. Изменение требований сопровождается синхронным обновлением связанных документов.

## 1. Результат и границы поставки

Создать собственный чат с нуля для небольших компаний: бесплатный self-hosted и бесплатное облако с одним функциональным ядром. Языки EN/RU. Посетитель пишет анонимно, оператор отвечает в общей панели, ИИ готовит черновики или отвечает по опубликованным знаниям и передаёт разговор человеку.

- P0: самостоятельная установка, пользователи/роли, сайты, виджет, inbox, текст/картинки, история, контакты, шаблоны, приватные заметки, офлайн-обращения, SMTP/push, backup/restore.
- P1: знания, copilot/autopilot, технические бюджеты ИИ, отчёты/SLA/CSAT, простые правила, Telegram-уведомления, API/webhooks, перенос данных и бесплатный публичный SaaS.
- P2: платная версия после набора пользователей; новые каналы, CRM, визуальный конструктор, нативные приложения, расширенные ACL. Они не входят в задачи реализации v1.

Нефункциональные числа ниже — критерии будущей приёмки, а не измеренные результаты. Публичная v1 включает P0 и P1.

## 2. Стек и границы модулей

| Слой | Решение | Обоснование |
| --- | --- | --- |
| Runtime | Node.js 24 LTS, TypeScript strict, pnpm workspace | Один язык контрактов, API и UI; Node/TS подтверждены у ряда конкурентов |
| Dashboard | React, Vite, React Router, TanStack Query, Tailwind, Radix/shadcn, i18next | Независимая SPA, готовые доступные примитивы |
| Widget | Небольшой JS loader и ленивый Preact iframe | Бюджет веса; dashboard не попадает в widget bundle |
| HTTP/realtime | Fastify, TypeBox/JSON Schema, OpenAPI, @fastify/websocket | Модульный API и общий валидируемый контракт |
| Данные | PostgreSQL 17 + pgvector, Drizzle и явные SQL-миграции | Реляционные транзакции, RLS, полнотекстовый и векторный поиск |
| Jobs/realtime bus | pg-boss и PostgreSQL LISTEN/NOTIFY за интерфейсами | Меньше обязательных сервисов; принятие только после раннего benchmark |
| Auth | Better Auth с Drizzle adapter | Пароли, сессии, email, TOTP; RBAC остаётся нашим модулем |
| Файлы | Volume self-hosted; приватный S3-compatible storage SaaS | Один StoragePort, разная эксплуатация |
| Поставка | Docker Compose, Caddy, один образ api/worker | Установка на VPS без Kubernetes |
| Проверки | Vitest, реальный PostgreSQL, Playwright, k6 | Проверять гонки, iframe и восстановление, а не только mocks |

Точные совместимые версии пакетов фиксируются lockfile на этапе A, проходят smoke с Node 24/PG 17. Номер major не означает проверенную совместимость Better Auth/Drizzle/pg-boss. При провале gate меняется адаптер очереди через ADR; автоматически добавлять Redis/RabbitMQ не нужно.

### 2.1. Будущая структура репозитория

```text
apps/
  api/src/{main.ts,app.ts,plugins/,routes/}
  worker/src/{main.ts,registry.ts,handlers/}
  dashboard/src/{app/,features/,locales/}
  widget/src/{loader/,frame/,bridge/,locales/}
packages/
  contracts/src/{common,widget,inbox,knowledge,ai,billing,events}.ts
  domain/src/{identity,workspaces,sites,conversations,notifications,
              knowledge,ai,integrations,billing,reporting,privacy,portability}/
  domain/src/ports/{task-queue,realtime-bus,storage,ai-provider,payment-provider}.ts
  db/src/{schema/,repositories/,tenant-transaction.ts}
  db/migrations/
  adapters/src/{queue,realtime,storage,ai,payments,mail}/
  test-support/src/{fixtures,clock,providers}.ts
tests/{integration,e2e,load,ai,restore}/
deploy/compose/{compose.yaml,.env.example,Caddyfile}
docs/{adr,operations,api,superpowers}
```

`contracts` не импортирует БД, server env или SDK провайдера. Domain зависит от ports, не от HTTP. API выполняет аутентификацию, валидацию и вызывает domain command. Worker использует те же команды. UI не импортирует server-код. Репозитории требуют `TenantTx`, не принимают произвольный глобальный DB client.

### 2.2. Общие типы и интерфейсы

```typescript
type UUID = string;
type Instant = string; // RFC 3339 UTC, формирует сервер
type Seq = string; // bigint как десятичная строка в JSON
type Money = { currency: 'USD'; micros: string }; // 1 USD = 1_000_000 micros
interface TenantContext { workspaceId: UUID; actor: Actor }
type Actor =
  | { kind: 'member'; userId: UUID; membershipId: UUID }
  | { kind: 'api_token'; tokenId: UUID; issuerUserId: UUID; issuerMembershipId: UUID; scopes: string[] }
  | { kind: 'visitor'; visitorId: UUID; siteId: UUID; sessionId: UUID }
  | { kind: 'service'; jobId: UUID; purpose: string };
interface CommandMeta { requestId: UUID; idempotencyKey: UUID }
interface TaskQueue {
  enqueue(tx: TenantTx, task: TaskEnvelope): Promise<void>;
}
interface RealtimeBus { hint(input: { workspaceId: UUID; conversationId: UUID; eventId: UUID }): Promise<void> }
interface TaskEnvelope {
  id: UUID; workspaceId: UUID; type: string; schemaVersion: 1;
  aggregateId: UUID; dedupeKey: string; notBefore: Instant;
}
interface StoragePort {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  open(key: string): Promise<ReadableStream<Uint8Array>>;
  delete(key: string): Promise<void>;
}
```

`TenantTx` создаётся только `withTenant(ctx, fn)` после авторизации. `Actor` и workspace выводятся сервером, не десериализуются из тела запроса. `enqueue(tx, ...)` записывает намерение в outbox в текущей транзакции; обращение к pg-boss выполняет dispatcher после commit. `StoragePort` используется потоково для крупных архивов; ограничение in-memory put относится только к изображениям ≤5 MiB. Для архивов адаптер дополнительно предоставляет `putStream(key, stream)`.

### 2.3. Транзакционные правила

Внешний HTTP/LLM/SMTP/S3 вызов никогда не держит DB transaction или row lock. Обычный statement timeout 5 секунд, interactive transaction deadline 10 секунд, тяжёлые admin jobs работают отдельным pool. Значения проверяются нагрузкой.

Порядок захвата блокировок: command idempotency key → workspace entitlement/budget accounts (по ID) → memberships (по ID) → site → visitor → conversation → source/AI run → delivery. Take/assign, reply с автоназначением и assignment worker сначала блокируют всех затронутых memberships, затем conversation. Предварительное чтение assignee допускается без lock, но после lock conversation версия/assignee проверяются заново; при изменении transaction откатывается и начинается с правильного набора locks. Не добавлять membership lock после conversation. Правило discovery→ordered locks→revalidation действует для всех ранних уровней: spam/unspam/delete сначала узнают visitor_id без lock, блокируют visitor, затем conversation; AI admission сначала узнаёт account IDs без lock, затем accounts→site→visitor→conversation→run и перепроверяет mode/fence. Чтение без lock не разрешает commit на устаревшей версии. Если после проверки нужны иные ранние строки, transaction откатывается и повторяет весь порядок. Несколько строк одного типа блокировать по ID. Команды, не затрагивающие ранние объекты, начинают с нужного уровня. Deadlock/serialization failure можно повторить до 3 раз с jitter только до внешнего эффекта и при сохранённом idempotency key.

Долговечные изменения состояния, audit, quota reservation и outbox либо коммитятся вместе, либо откатываются вместе. Успешный HTTP ACK сообщения возможен только после commit.

## 3. Модель данных

### 3.1. Общие соглашения

UUID генерируется сервером. В таблицах: `id uuid`, `created_at timestamptz`, `updated_at timestamptz`, если не указано иное. В tenant-owned таблицах обязательно `workspace_id uuid NOT NULL REFERENCES workspaces(id)`; в site-owned — `site_id uuid NOT NULL` с составным FK. Таблица ниже перечисляет поля **сверх этих общих колонок**, а не полную DDL: messages, conversation_events, read_positions, csat_responses, sla_cycles и остальные дочерние site-объекты физически содержат обе колонки. subscriptions физически содержит workspace_id; plan_versions/auth_*/billing_events и явно названные control-проекции глобальные. Денежные значения `bigint` micros, счётчики `bigint`, передаются JSON-строкой при возможности выхода за safe integer. Время и месячные квоты — UTC; расписания — IANA timezone.

Для tenant-ссылок создать UNIQUE `(workspace_id,id)`, для site-owned UNIQUE `(workspace_id,site_id,id)`, соответствующие составные FK. Примеры: сообщение ссылается на conversation тройкой workspace/site/conversation; assignee — парой workspace/membership. `ON DELETE RESTRICT` для важных агрегатов; privacy worker удаляет зависимости в явном порядке. Секреты и сырой provider response не кладутся в JSONB settings.

### 3.2. Таблицы и ограничения

| Таблица | Обязательные поля сверх общих | Ограничения/индексы |
| --- | --- | --- |
| auth_* | Таблицы Better Auth по pinned версии: user, account, session, verification, TOTP | Миграция адаптера проверяется интеграционно; domain не хранит пароли |
| workspaces | name, slug, mode, lifecycle, settings_version, retention_days | slug unique; lifecycle active/deleting/deleted/importing |
| memberships | user_id, role, state, available, capacity=5, last_assigned_at | UNIQUE(workspace_id,user_id); role owner/admin/agent; state active/suspended |
| invitations | email_normalized, role, token_hash, expires_at, accepted_at, invited_by | Одноразовый token; TTL 7 суток; нельзя приглашать Owner |
| sites | public_key, name, default_locale, timezone, settings jsonb, version, state, knowledge_epoch | public_key unique; locale en/ru; state active/disabled/deleting |
| site_origins | origin, verification_method, challenge_hash, verified_at | UNIQUE(workspace_id,site_id,origin); точный HTTPS origin |
| visitors | external_user_id nullable, identity_version, blocked_at nullable, deleted_at | Partial UNIQUE(workspace_id,site_id,external_user_id) WHERE NOT NULL |
| visitor_sessions | visitor_id, token_hash, expires_at, revoked_at, last_seen_at, identity_version | token_hash unique; рабочий lookup через отдельный ограниченный auth path |
| contacts | visitor_id, display_name, email, email_verified_at, phone | UNIQUE(workspace_id,site_id,visitor_id); email не ключ личности |
| identity_nonces | site_id, nonce_hash, expires_at | UNIQUE(workspace_id,site_id,nonce_hash); GC после expiry |
| conversations | visitor_id, previous_id nullable, status, handling_mode, assignee_id nullable, version, handling_version, resolution_no, next_seq, last_public_seq, last_ai_answered_trigger_seq nullable, opened_at, resolved_at, admission_until nullable | next_seq начинается с 1; inbox index(workspace_id,status,updated_at DESC,id) |
| messages | conversation_id, seq, public_seq nullable, sender_kind, sender_id nullable, visibility, body, client_message_id, request_hash, ai_run_id nullable | UNIQUE(conversation_id,seq); UNIQUE(conversation_id,public_seq) WHERE NOT NULL; UNIQUE(ai_run_id) WHERE sender_kind='ai'; CHECK body ≤8000 code points |
| command_idempotency | actor_scope, command, key, request_hash, result_ref, response_status, expires_at | UNIQUE(workspace_id,actor_scope,command,key); result_ref — IDs, без копии body/секретов; expiry index |
| deleted_command_keys | scope_hash bytea, key_hash bytea, expires_at | UNIQUE(scope_hash,key_hash); keyed hashes отдельной tombstone записи, не записываются в UUID колонку |
| message_dedup | conversation_id, sender_scope, client_message_id, request_hash, message_id, expires_at | UNIQUE(workspace_id,conversation_id,sender_scope,client_message_id); не хранить body |
| conversation_events | conversation_id, seq, public_seq nullable, type, schema_version, payload | UNIQUE(conversation_id,seq); события изменения состояния тоже занимают seq |
| read_positions | conversation_id, reader_kind, reader_id, delivered_public_seq, read_public_seq, delivered_seq nullable, read_seq nullable | UNIQUE(conversation_id,reader_kind,reader_id); монотонный max; read ≤ delivered в каждом пространстве; seq-поля только member |
| attachments | visitor_id nullable, uploader_scope, conversation_id nullable, message_id nullable, object_key, mime, byte_size, sha256, width, height, state, expires_at | state uploading/processing/ready/rejected/attached/deleting; storage usage reservation |
| tags / conversation_tags | name/color; conversation_id/tag_id | Уникальное нормализованное имя в workspace; составные FK |
| canned_replies | site_id nullable, title, shortcut, body, version | shortcut unique внутри workspace; preview переменных |
| sla_cycles | conversation_id, cycle_no, started_at, due_at, first_human_reply_at, breached_at, escalated_at, schedule_version | UNIQUE(conversation_id,cycle_no); due_at index для незавершённых |
| knowledge_sources | title, kind, url nullable, public_url_allowed, state, current_version_id nullable | FAQ/text/url; state draft/indexing/ready/failed/archived |
| source_versions | source_id, version_no, content_hash, normalized_text, state, embedding_config_id, published_at | UNIQUE(source_id,version_no); immutable после ready |
| embedding_configs | provider, model, dimensions, generation, state | Не смешивать разные модели в одном active index |
| knowledge_chunks | source_id, source_version_id, embedding_config_id, ordinal, text, token_count, embedding, search_vector | UNIQUE(source_version_id,ordinal); GIN FTS; vector dimension validation |
| ai_configs | site_id, mode, provider_ref, generation_model, embedding_config_id, prompt_version, max_output_tokens, daily_limit_micros, version | mode off/copilot/autopilot; зашифрованные credentials в отдельной таблице |
| ai_runs | conversation_id nullable, purpose, trigger_seq, expected_handling_version, knowledge_epoch, config_version, state, deadline_at, provider_request_id nullable, result nullable, error_code nullable | purpose draft/reply/summary/test/embed; dedupe key unique; result приватный, retention как исходных данных |
| ai_run_sources | run_id, source_version_id, chunk_id | Снимок использованных источников для повторной проверки |
| budget_accounts | scope, currency, limit_micros, reserved_micros, spent_micros, period_start/end | CHECK reserved/spent ≥0; workspace/day/month и prepaid wallet — отдельные accounts |
| usage_ledger | run_id, account_id, kind, amount_micros, price_version, external_usage_id nullable | UNIQUE(run_id,account_id,kind); append-only; reserve/settle/release/adjust |
| outbox_events | aggregate_type/id, event_type, schema_version, payload, dedupe_key, available_at, state, lease_until, attempts | UNIQUE(workspace_id,dedupe_key); available_at соответствует TaskEnvelope.notBefore; Partial index(state,available_at); payload без body/секретов, ссылочные IDs |
| delivery_jobs | event_id, channel, destination_id, dedupe_key, state, attempts, lease_until, next_attempt_at, last_error | UNIQUE(workspace_id,channel,dedupe_key); channel email/push/telegram/webhook |
| notification_preferences | membership_id, channel, event_types, enabled, quiet_hours | Уведомления только при активном membership |
| credentials | type, ciphertext, wrapped_key, master_key_version, last_four, rotated_at | Только service access; UI получает configured/last_four |
| webhook_endpoints | url, event_types, include_body=false, secret_ref, enabled, version | Admin; URL проходит SSRF policy |
| api_tokens | token_hash, scopes, expires_at, revoked_at, created_by | Workspace scope обязателен; показывается однажды |
| plan_versions | key, limits jsonb, effective_from | Глобальные immutable версии Free/Team |
| subscriptions | provider, external_id, state, plan_version_id, paid_through, grace_until, desired_plan, revision | UNIQUE(provider,external_id); UNIQUE(workspace_id) для текущей subscription, история в billing_events/audit; внутренний state не равен сырым provider status |
| quota_counters | metric, period_start/end, used, reserved | UNIQUE(workspace_id,metric,period_start); used/reserved ≥0 |
| quota_reservations | metric, resource_id, period_start, amount, state | UNIQUE(workspace_id,metric,resource_id); dialog admission финализируется в create transaction без TTL; только upload/import reservations имеют lease/expiry |
| billing_events | provider, external_event_id, object_id, received_at, processed_at, state | Глобальная ingress таблица, UNIQUE(provider,external_event_id) |
| csat_responses | conversation_id, visitor_id, resolution_no, score, comment nullable, answered_at | UNIQUE(conversation_id,resolution_no); score good/bad; comment ≤1000 символов |
| automation_rules | site_id, path_prefix, delay_seconds, text, enabled, version | Один invitation rule/site; 3 starter buttons в site settings |
| consents | visitor_id, policy_version, purpose, granted, recorded_at | Versioned evidence, без fingerprint |
| audit_events | actor_ref, action, resource_type/id, safe_metadata, request_id | Append-only; без текста сообщений, секретов и IP по умолчанию |
| deletion_jobs / tombstones | subject_type/id, requested_at, state, completed_at; deletion_epoch | Tombstone живёт дольше backup + 7 дней; отдельно от восстанавливаемого snapshot |
| portability_jobs | kind, state, manifest_version, object_key, counts, error, expires_at | export/import; staging workspace не доступен в public API |

Create conversation сначала захватывает `command_idempotency` в actor scope; конфликтующий INSERT ждёт commit первой transaction и возвращает прежний result_ref после повторной проверки доступа. При rollback нет ни idempotency record, ни диалога. Так же обрабатываются export/import/AI-run/checkout/manual-retry; для внешнего checkout command хранит durable intent, provider key и ссылку результата, worker делает внешний вызов отдельно.

`message_dedup` сохраняется до удаления сообщения плюс 7 суток, но при удалении персональных данных создаётся отдельная запись deleted_command_keys с keyed hash scope/key, затем исходный dedup row удаляется. UUID-колонка не заменяется байтами hash. Replay получает отказ без восстановления содержимого, даже если общий idempotency record ещё не истёк. Общие command idempotency records живут 7 суток; после TTL клиент не делает автоматический retry. Удаление conversation оставляет tombstone для отказа старому ID.

### 3.3. RLS и служебные роли

- `migration_owner` — DDL, не используется приложением.
- `auth_runtime` — только auth и ограниченные lookup-проекции: site_public_key/origin proof, visitor/API token hashes, invitation/email token hashes, one-time WS tickets, user memberships. Результат lookup только IDs workspace/site/subject, expiry/revocation и публичные bootstrap settings. Consume one-time token атомарный; переписка/полные tenant tables этой роли недоступны.
- `tenant_runtime` — tenant data, ENABLE/FORCE RLS, не owner, без BYPASSRLS. Политика использует `current_setting('app.workspace_id', true)` и fail-closed при отсутствии/пустом контексте.
- `job_runtime` — pg-boss/outbox dispatch metadata. Для domain effect открывает отдельный `withTenant` с проверенным workspace из доверенной job записи.
- `realtime_reader` — отдельный API-poller pool, только SELECT разрешённых metadata-колонок realtime_heads; без чтения tenant bodies, без write и BYPASSRLS. Не используется для public HTTP responses напрямую.
- `platform_runtime` — узкий доступ к health, subscriptions, billing ingress и tombstones. Нет общего SELECT к переписке.

`withTenant` открывает BEGIN и вызывает только `SELECT set_config('app.workspace_id', $1, true)` с проверенным UUID; затем выполняет fn и COMMIT/ROLLBACK. Session-level SET запрещён. Tenant queries вне этой обёртки запрещены API репозиториев; после возврата connection в pool отсутствует действующий context. Тест на reuse connection после COMMIT и ROLLBACK должен получить 0 строк без нового withTenant. Transaction pooling допустим для обычных queries; LISTEN использует отдельное session connection.

Глобальные control-проекции без содержимого переписки: `scheduler_due(workspace_id,kind,ref_id,due_at,lease,fence)`, `outbox_index(workspace_id,event_id,available_at,state)` и `realtime_heads(workspace_id,conversation_id,member_seq,public_seq,visibility_epoch)`. Они обновляются в той же domain transaction через узкие SQL helpers, проверяющие workspace из transaction context; REVOKE PUBLIC, фиксированный search_path, без dynamic SQL. Runtime не получает произвольный cross-tenant write. Job role читает только эти проекции, выбирает due IDs и выполняет эффект внутри withTenant; не сканирует conversations/AI/SLA всех tenants и не получает BYPASSRLS. `outbox_index` не самостоятельный источник domain effect: canonical event читается в tenant transaction. Projection invariant и восстановление из domain проверяются тестом. Новые периодические sweeps ставятся при создании workspace и переносят собственный due row после прохода.

Членство проверяется перед транзакцией и повторно для чувствительных изменений; каждое сообщение/подписка WS проверяет актуальный доступ. Кеш authz только для чтения и WS fanout, максимум 5 секунд с явной инвалидизацией при отзыве. Revocation broadcast закрывает sockets; при пропуске broadcast периодическая проверка закрывает их ≤5 секунд. Новая команда после commit отзыва всегда повторно проверяет membership в БД.

Для visitor policy приложения дополнительно ограничивает site/visitor/session; одного tenant RLS недостаточно. Негативные тесты выполняются как между workspace, так и между двумя посетителями одного site.

### 3.4. Миграции

Миграции нумеруются и выполняются один раз под advisory lock. Порядок: auth → tenant/site → visitor/conversation → events/files → jobs → knowledge/AI → reporting/integrations → billing → privacy/portability. RLS включается в той же миграции, что создаёт tenant-таблицу.

Перед rollout: backup, migrate job, healthcheck, только затем API. Для двух реплик использовать expand/contract: новая схема совместима с предыдущим API до завершения rollout; удаление колонки отдельным релизом. Крупные backfill идут resumable job, индекс CONCURRENTLY — отдельной операцией без обёртки transaction. Тест: пустая БД и upgrade предыдущего поддерживаемого релиза.

## 4. Машины состояний

### 4.1. Диалог

`version` — версия пользовательских изменений/назначения. `handling_version` — fence для любого изменения, делающего AI ответ устаревшим. `seq` — курсор событий для сотрудника; `public_seq` — отдельный непрерывный курсор только публичных событий посетителя. Приватные заметки не создают разрыв public cursor и не раскрывают своё наличие.

| Команда/событие | До | После/эффект |
| --- | --- | --- |
| Первое принятое сообщение | Нет диалога | open; ai_active только при включённом допустимом autopilot, иначе human_queue |
| take / assign | open или pending | assignee установлен; human_active; оба version++ и handling_version++ |
| Успешный публичный ответ ИИ | open/ai_active, актуальный fence | Остаётся open/ai_active, handling_version не меняется; run=completed, last_ai_answered_trigger_seq=trigger; удалить watchdog только этого fence в той же transaction |
| handoff | ai_active | human_queue, assignee null; handling_version++; SLA cycle; notification |
| Человеческий ответ | open/pending, любой mode | open, human_active; при отсутствии assignee назначить автора; fence AI; остановить активный first-reply SLA |
| Человеческий ответ в resolved | resolved | open/human_active; очистить resolved_at, fence++; сам ответ не создаёт SLA cycle |
| Ожидать клиента | open | pending; не влияет на незавершённый SLA до первого человеческого ответа |
| resolve | open/pending | resolved, resolved_at=now, resolution_no++; отменить pending AI, закрыть активный SLA с причиной closed_without_reply при необходимости |
| Visitor message ≤7 суток после resolve | resolved | open; начать новый SLA cycle для человека, mode human_queue; прежнее назначение сбросить |
| Visitor message >7 суток после resolve | resolved | Новый conversation с previous_id; admission/quota заново |
| Visitor message | pending | open; human mode сохраняется; не создавать повторный SLA при уже активном cycle; иначе начать новый cycle на первом visitor message после последнего human reply |
| mark spam | Любое, кроме удалённого | spam; visitors.blocked_at=now; fence AI; запрет новых visitor messages и create conversation этого visitor/site до unspam |
| unspam | spam | open/human_queue; visitors.blocked_at=null; новый SLA cycle |
| assignee removed/suspended | human_active | human_queue, assignee null, fence++; notification |
| visitor deleted | Любое | Ресурс недоступен, сессии отозваны, jobs fenced; дальнейшее физическое удаление |

Оператор может отвечать в неназначенный диалог; ответ автоматически забирает его. Ответ в диалог другого активного оператора требует явного подтверждения UI, но разрешён ролью Agent; отправка не меняет чужого assignee. Одновременные reply/take сериализуются row lock и expected_version. Для публичного человеческого ответа expected_version обязателен; private note не меняет обработчика, но увеличивает версию.

Новый visitor message всегда увеличивает handling_version, чтобы старый AI run не отвечал на устаревший контекст. Если mode ai_active, запускается новый debounced run; в human mode бот автоматически не возвращается. Вернуть бота можно только явной командой оператора `resume-ai` после проверки настройки site и с новым fence.

### 4.2. Отправка сообщения

1. Клиент создаёт UUID `client_message_id`, хранит pending до ACK; attachment IDs входят в payload hash.
2. Сервер проверяет сессию, resource auth, ограничения тела, attachments, rate limit. Повтор существующего idempotency key обрабатывается до повторного списания квоты.
3. В transaction: entitlement/admission если нужно → conversation lock → сравнить dedup hash → проверить expected_version для operator command → присвоить следующий seq/public_seq → insert message/event/outbox и quota эффект → commit.
4. Повтор с тем же hash возвращает прежний result, `replayed=true`; другой hash — 409 `IDEMPOTENCY_CONFLICT`. Потеря HTTP ACK не создаёт дубля после retry.
5. Outbox доставляет hint; подписчик читает события из БД. Отдельный recipient ACK означает delivered; read означает видимость в активной вкладке, не факт понимания текста.

На visitor/site допускается только один open/pending conversation: partial UNIQUE(workspace_id,site_id,visitor_id) WHERE status IN (open,pending). При create с новым ключом, когда такой диалог уже есть, вернуть 409 ACTIVE_CONVERSATION_EXISTS с его ID; клиент предлагает отправить сохранённое сообщение в него, без скрытой потери first_message. Same key всегда replay прежнего результата.

Reopen любого пути (visitor message≤7 суток, human reply, explicit status, unspam) сначала под visitor lock проверяет отсутствие другого open/pending conversation. Если такой есть —409 ACTIVE_CONVERSATION_EXISTS, никакие message/status/blocked_at не меняются. ID возвращается только субъекту с доступом к этому active conversation. Partial UNIQUE остаётся последней защитой; constraint violation переводится в domain409, не 500.

При исчерпанной dialog quota reopen закрытого диалога запрещён до upgrade/rollover, даже если прошло≤7 суток:429 QUOTA_EXCEEDED до message insert. Admission deadline для уже открытого диалога также проверяется до insert. Чтение истории и административная смена assignee остаются доступны; human reply в закрытый dialog тоже не обходит запрет.

Создание диалога содержит первое сообщение; пустые диалоги не создаются и квоту не расходуют. Если resolved старше 7 суток, send endpoint возвращает `409 NEW_CONVERSATION_REQUIRED` с безопасным previous_id. Клиент создаёт новый через create endpoint, сохраняя пользовательский текст, показывая состояние и новый idempotency key создания.

## 5. HTTP и realtime контракты

### 5.1. Общие правила

Префикс `/api/v1`. `Content-Type: application/json`; неизвестные поля в command schema запрещены. Максимальный JSON request 64 KiB, текст 8000 Unicode code points, пустой/whitespace-only текст разрешён только с готовым вложением. Не удалять полезные переводы строк, нормализация только CRLF→LF. Attachment upload отдельный multipart endpoint с потоковым лимитом.

`Idempotency-Key: UUID` обязателен для create conversation, message, export/import, AI-run, checkout/top-up и ручного retry доставки. Cursor opaque, подписан и привязан к workspace/filter/actor; limit default 50, max 100. Cursor списка `(updated_at,id)` обеспечивает keyset, при realtime invalidation список перечитывается, не считается snapshot.

Cookie-панель: HttpOnly/Secure/SameSite=Lax, явная CSRF/Origin policy. Visitor: `Authorization: Bearer <opaque_session_token>` только HTTPS. API-token: отдельный prefix и scopes. Request logging скрывает Authorization, Cookie, tickets, body сообщений и секретные поля.

```json
{
  "error": {
    "code": "VERSION_CONFLICT",
    "message": "Conversation changed. Refresh and try again.",
    "request_id": "uuid",
    "details": { "current_version": 8 }
  }
}
```

UI переводит по code; серверное message — безопасный EN fallback. HTTP 400 schema; 401 invalid session; 403 разрешённый ресурс, но недостаточно прав; 404 чужой/удалённый ресурс; 409 version/idempotency/state; 413 size; 415 type; 422 domain validation; 429 rate/quota с Retry-After, когда известен reset; 503 временная инфраструктурная ошибка. `AI_BUDGET_EXHAUSTED` возвращает 409 для AI-команды, human messages доступны.

### 5.2. Endpoint matrix

В таблице `W=/workspaces/{workspace_id}`, `C=W/conversations/{conversation_id}`, `V=/widget/conversations/{conversation_id}`. Эти обозначения раскрываются в OpenAPI, не являются реальными URL.

| Метод и путь | Доступ | Request → response; условия |
| --- | --- | --- |
| GET /widget/sites/{public_key}/config | Public, allowed embed origin | Публичные settings, availability, branding, limits; без внутренних IDs/секретов |
| POST /widget/sessions | Public, allowlisted origin | site_key, locale, consent → token, expires_at, capabilities |
| POST /widget/conversations | Visitor | first_message: {client_message_id, body, attachment_ids}, page_context? → conversation, message, quota notice; 201 |
| GET V/messages | Visitor-owner | before_message_id?, limit → только сообщения для scrollback, next_cursor; это не event catch-up |
| GET V/events | Visitor-owner | after_public_seq, limit → полный public event stream, retention_floor, has_more; authoritative reconnect |
| POST V/messages | Visitor-owner | client_message_id, body, attachment_ids → message, public_seq, replayed |
| POST V/handoff | Visitor-owner | reason enum → status, mode, public_seq; повтор безопасен |
| POST V/receipts | Visitor-owner | delivered_public_seq, read_public_seq → 204; нельзя ACK > last_public_seq |
| POST /widget/identify | Visitor | assertion → rotated token, history policy result |
| POST /widget/reset | Visitor | Пустое тело → новая anonymous session; старая отозвана |
| POST /widget/email/request | Visitor | email → 202 одинаковый ответ; send limit 3/hour/session |
| POST /widget/email/exchange | One-time token | token → short-lived session; используется только после explicit click |
| POST /widget/ws-ticket | Visitor | session → ticket, expires_at; одноразовый 60 секунд |
| POST /widget/attachments | Visitor | multipart image → attachment_id, processing state; 202 |
| GET /widget/attachments/{id} | Visitor-owner | Метаданные ready/rejected; не object key |
| GET /widget/attachments/{id}/content | Visitor-owner | Authenticated streaming download, проверка deletion barrier, no-store |
| GET W/attachments/{id}/content | Agent+ | Authenticated streaming download; tenant/site authz, no-store |
| GET W/exports/{id}/content | Admin+ | Authenticated archive stream; job expiry и deletion barrier |
| POST V/csat | Visitor-owner, resolved | resolution_no, score, comment? → saved; одна оценка на закрытие, редактирование 24h; stale resolution409 |
| GET W/conversations | Agent+ | filters, cursor → список с последним публичным preview, unseen_count |
| GET C | Agent+ | Conversation + contact + permissions + version |
| GET C/messages | Agent+ | before_message_id?, limit → scrollback с разрешёнными notes; без event catch-up semantics |
| GET C/events | Agent+ | after_seq → public/private events; retention boundary |
| POST C/messages | Agent+ | client_message_id, body, attachment_ids, visibility, expected_version → message |
| POST C/assign | Agent+ | assignee_membership_id/null, expected_version → conversation |
| POST C/status | Agent+ | status, expected_version → conversation |
| POST C/resume-ai | Agent+ | expected_version → mode/fence; только доступный autopilot |
| POST C/receipts | Agent+ | delivered_seq, read_seq →204; сервер выводит public receipt из greatest public_seq соответствующих событий; seq≤committed head |
| POST W/attachments | Agent+ | image, conversation_id → pending attachment |
| GET W/contacts; PATCH W/contacts/{id} | Agent+ | Поиск/карточка; email edit сбрасывает verified flag |
| GET/POST/PATCH/DELETE W/tags | Agent+ | Нормализованные tag name/color; привязка отдельной командой conversation |
| GET/POST/PATCH/DELETE W/canned-replies | Read Agent+, write Admin+ | title, shortcut, body, version; preview endpoint для переменных |
| GET/POST/PATCH W/sites | Admin+ | Валидируемые settings, expected_version |
| POST W/sites/{id}/origins; POST .../verify | Admin+ | origin/method → challenge; verify → job, без произвольного URL |
| GET/POST/PATCH/DELETE W/memberships | Admin+/Owner restrictions | invite, role, availability/capacity; нельзя удалить последнего Owner |
| GET/POST W/ownership/transfers; DELETE W/ownership/transfers/{id}; POST W/ownership/accept | Owner request/revoke; target acceptance | Reauth обоих участников; действующий сотрудник, одноразовый token 24 часа; в SaaS TOTP target до повышения, смена атомарно |
| GET/POST/PATCH/DELETE W/knowledge/sources | Admin+ | site_id обязателен в create/filter; FAQ/text/url; удаление сразу исключает из retrieval |
| POST W/knowledge/sources/{id}/versions | Admin+ | content/url → import job; 202 |
| POST W/knowledge/sources/{id}/publish | Admin+ | version_id, expected_version → active version |
| POST W/knowledge/sources/{id}/unpublish | Admin+ | epoch++; queued AI fenced |
| POST W/ai/drafts | Agent+ | conversation_id, purpose, instruction enum → run_id; 202 |
| GET W/ai/runs/{id} | Agent+ | state, draft, cited sources, usage; без provider internals |
| POST W/ai/test | Admin+ | site_id, question → isolated test run; не отправляет visitor message |
| PATCH W/sites/{id}/ai | Admin+ | mode/config/budget; autopilot требует успешного test gate |
| GET W/reports | Admin+ | site/date range ≤90 суток → definitions, metrics, timezone |
| GET/PATCH W/sites/{id}/automation | Admin+ | starter buttons ≤3, invitation rule ≤1 |
| GET/POST/PATCH/DELETE W/webhooks | Admin+ | endpoint, event_types, include_body explicit |
| GET W/webhook-deliveries; POST W/webhook-deliveries/{id}/retry | Admin+ | redacted status; retry только dead, UUID idempotency_key, сохраняет event_id |
| GET/POST/DELETE W/api-tokens | Admin+ | scopes, expiry; secret только при создании |
| GET/PATCH W/notifications | Member own preferences | каналы, quiet hours, subscriptions |
| GET W/telegram; POST W/telegram/codes; DELETE W/telegram/{id} | Member own private chat; Admin+ workspace groups | Одноразовый connect code 10 минут; chat_id только из trusted bot callback, без ответов в inbox |
| POST /api/v1/integrations/telegram/callback | Bot secret header | Ограниченный Telegram update; одноразовый /start code, fresh membership и соответствующий тип чата |
| POST W/exports; GET W/exports/{id} | Admin+ | scope/format → job; download через authenticated endpoint |
| POST W/imports/dry-run; POST W/imports | Admin+, empty workspace | archive_id/checksum → validation/job; idempotent |
| DELETE W/visitors/{id} | Admin+ | reauth → deletion job; access barrier сразу, purge ≤24h |
| DELETE W | Owner, reauth | deletion job; billing cancellation отдельно отслеживается |
| GET W/audit | Admin+ | фильтры, cursor; immutable |
| GET W/billing; POST W/billing/checkout; POST W/billing/portal | Owner, SaaS | current entitlement/usage; hosted URL только после adapter validation |
| PATCH W/billing/downgrade-selection | Owner, SaaS | keep_site_ids, keep_membership_ids, expected_revision; validate Free limits/Owner inclusion, deadline → selected resources |
| POST /billing/webhooks/{provider} | Signed raw body | 202 после durable ingress; processing async |
| GET /health/live; GET /health/ready | Infrastructure | live без зависимостей; ready проверяет DB/schema, не доступность LLM |

Auth endpoints Better Auth изолированы `/api/auth/*`, документируются после фиксации версии, не дублируются самописными password endpoints. Для каждой route OpenAPI содержит response/error schemas, permission, idempotency и side effects. Полнота проверяется route registry → OpenAPI CI.

### 5.3. Пример отправки

```http
POST /api/v1/widget/conversations/{id}/messages
Authorization: Bearer <session>
Idempotency-Key: 741ed06b-aed7-4b93-a988-ca991d187028
Content-Type: application/json

{"client_message_id":"741ed06b-aed7-4b93-a988-ca991d187028","body":"Когда доставка?","attachment_ids":[]}
```

```json
{
  "message": {
    "id": "uuid", "conversation_id": "uuid", "public_seq": "12",
    "sender_kind": "visitor", "body": "Когда доставка?",
    "attachments": [], "created_at": "2026-10-11T12:00:00.000Z"
  },
  "replayed": false
}
```

Для message команды header key и client_message_id должны совпадать, иначе 400. Ключ create conversation иной, чем ключ первого message; оба сохраняются в одной transaction. Request hash включает canonical validated payload и actor scope; сортировка attachment IDs не меняет смысл, порядок самих вложений задаётся отдельным ordinal.

### 5.4. WebSocket

Endpoint `/api/v1/realtime`. На HTTP Upgrade точный Origin dashboard проверяется отдельно от HTTP CORS: missing/null/unlisted Origin отклоняется, cookie сама по себе недостаточна. Visitor Upgrade разрешает только настроенный widget iframe origin; resource auth через ticket. Dashboard — same-origin session cookie; visitor — short-lived ticket через первый frame после проверенного Origin, не URL. Неавторизованное соединение закрывается через 5 секунд, до auth нет подписок; 10 connections/session, 50 subscriptions/member, 1 active conversation/visitor socket. Ticket consume атомарный, привязан к site/session и iframe origin.

```json
{"type":"subscribe","request_id":"uuid","conversation_id":"uuid","after_public_seq":"11"}
```

```json
{
  "type":"message.created","schema_version":1,"event_id":"uuid",
  "conversation_id":"uuid","public_seq":"12",
  "data":{"message_id":"uuid","sender_kind":"agent","body":"Завтра","attachments":[]}
}
```

Сотрудник получает `seq`, посетитель — только `public_seq`. Member ACK/read_positions используют seq; unread для сотрудника — count чужих message.created/note.created после read_seq, без state/typing и собственных сообщений. Visitor receipts остаются в public_seq; наружу транслируется только public projection. Server вычисляет public receipt как максимальный публичный event cursor не выше acknowledged member seq, не раскрывая note counts; caller не может ACK чужой stream или seq выше committed head. Типы: message.created, conversation.updated, conversation.handoff, receipt.updated, typing.updated, inbox.invalidate, session.revoked, history.truncated. Private note — отдельное `note.created` только member stream. Typing/presence/receipts — ephemeral snapshots без долговечного event cursor; передаются отдельно и не создают seq gap. Неизвестный schema_version вызывает HTTP resync и предложение обновить клиент.

Каталог события и visitor allowlist:

| Event | Видимость | Visitor data |
| --- | --- | --- |
| message.created | public для public message | message_id, sender_kind, body, safe attachments, created_at; operator только настроенное display_name |
| note.created | member only | Ничего, public_seq не выделяется |
| conversation.updated | public только при изменении public status | status open/pending/resolved, handling_mode; без assignee ID, tags, внутренних причин |
| conversation.handoff | public | handling_mode=human_queue, generic reason requested/unavailable; без provider error |
| conversation.assigned / tags.updated / ai.discarded | member only | Ничего |
| conversation.unavailable | public | generic unavailable; spam/deletion internal reason не раскрывается |
| history.truncated | public control | retention_floor, visibility_epoch; клиент удаляет старый кеш |

Events содержат безопасную проекцию или message_ref; persisted event и message создаются одной transaction и разделяют выделенный номер, это не два разных шага cursor. `GET V/events` выдаёт все публичные event types, а `GET V/messages` — только scrollback: отсутствие state event в messages не считается gap. Новый public event type требует allowlist/test; неизвестные внутренние типы по умолчанию member-only.

При subscribe: зарегистрировать local subscription, прочитать durable события после cursor, дочитать события до текущего committed high-water; пришедшие hints объединить, дубли удалить. API раз в 5 секунд пакетно проверяет high-water уникальных активных conversation IDs: batches≤500 из минимальной realtime_heads projection, а не query на каждый socket. Результат содержит только ID/cursor/visibility_epoch; получение payload остаётся tenant-authorized. Ограниченный reader роли не имеет доступа к телам сообщений. Load report фиксирует queries/sec и число batches на API. API проверяет high-water активных subscriptions, чтобы потеря NOTIFY не теряла данные. Входящий hint содержит workspaceId/conversationId/eventId, а не текст; API сначала проверяет local subscription map без запроса event→conversation; каждый API экземпляр читает свои подписки. Один обработанный dispatcher outbox не означает, что все sockets получили данные.

Gap → HTTP fetch; response limit100/has_more читается до завершения. Retention возвращает `history.truncated` и новый floor; клиент очищает недопустимый кеш. Максимум 256 KiB исходящего socket buffer; медленный клиент отключается кодом 1013 и восстанавливает историю HTTP. Ping каждые 25 секунд, timeout60; reconnect1–30 секунд exponential jitter. Poll fallback5 секунд foreground/30 секунд background; при закрытом widget polling прекращается.

## 6. Идентичность и виджет

Loader создаёт iframe с фиксированного widget origin и проверяет `source === iframe.contentWindow`; iframe знает единственный ожидаемый parent origin из проверенного bootstrap. Handshake использует случайный nonce и public site key. Никаких `postMessage('*')` с credentials. Родительский URL передаётся очищенным только при согласии/настройке.

Виджет не доверяет parent origin из одного query параметра: bootstrap на сервере сверяет HTTP Origin страницы с site allowlist; frame получает подписанный короткоживущий bootstrap ticket. Direct frame open без валидного bootstrap показывает нейтральный отказ. Origin не доказывает личность пользователя и не заменяет rate limit.

Visitor token — random256bit, БД хранит keyed hash, TTL30 суток inactivity; last_seen обновляется не чаще 1/5 минут. Storage key включает deployment origin+site key. Блокировка storage → память вкладки; reset рассылается другим вкладкам через BroadcastChannel/storage event, серверный revoke остаётся окончательным барьером.

`identify`: сервер сайта создаёт HMAC-SHA256 assertion над каноническим payload `{site_key, external_user_id, exp, nonce}`; exp ≤5 минут, clock skew30 секунд, nonce одноразовый. Ключ site secret не попадает в browser. Если external identity уже существует, новый token даёт её историю только после assertion validation. Анонимная история автоматически не объединяется с существующей идентичностью; текущий анонимный диалог остаётся отдельным, UI предлагает начать идентифицированный. Для новой identity можно привязать текущего anonymous visitor только если у него никогда не было иной external identity. Решение возвращается `history_policy` и покрывается E2E.

Email contact verification и continuation — разные токены. Проверка email не объединяет visitor по адресу. Link TTL15 минут, одноразовый random256bit; GET landing ничего не consumes, POST exchange после нажатия защищает от почтовых link scanners. Лэндинг `Referrer-Policy: no-referrer`, `Cache-Control: no-store`, без сторонних scripts, очищает URL перед загрузкой UI. Новый continuation token ограничен visitor/site; logout/reset отзывает текущую сессию, email не делает владельцем чужих диалогов.

### 6.1. UI спецификация

| Экран | Состояния | Обязательное поведение |
| --- | --- | --- |
| Setup | token required, SMTP missing, domain pending, widget test | Checklist с конкретной ошибкой шага; нельзя повторно захватить установленный сервер |
| Auth | login, verify, reset, TOTP, expired invite | Одинаковый ответ при неизвестном email; без раскрытия аккаунтов |
| Inbox desktop | loading, empty, error, offline, selected | Три колонки: фильтры/список, диалог, контакт; widths адаптивны |
| Inbox mobile | list, conversation, contact drawer | Один основной экран; back сохраняет scroll и draft |
| Composer | reply/note, pending, failed, conflict, attachment processing | Явная подпись «Приватная заметка»; retry сохраняет idempotency; Enter/IME корректны |
| Widget | closed, connecting, online-human, AI, offline, quota, blocked, storage unavailable | Пустое состояние объясняет следующий шаг, quota не притворяется принятым сообщением |
| AI draft | generating, draft, no sources, timeout, budget stop | Источники и кнопки Edit/Send/Discard; без автоотправки |
| Knowledge | empty, indexing, ready, failed update, unpublished | Показывать active version и candidate раздельно; не терять опубликованную версию |
| Settings | role denied, dirty, saving, conflict | Warn при уходе с несохранённой формы, optimistic version |
| Billing | free, trial AI, active, past_due, grace, downgrade | Использовано/лимит/reset; human chat и AI budget раздельно |
| Export/delete | queued, running, ready, failed, deleting | Прогресс по этапам, срок ссылки, reauth для удаления |

EN default, RU по выбору/locale; даты форматируются для UI, API остаётся UTC. WCAG2.2 AA как цель: keyboard, visible focus, aria-live polite для новых сообщений, error association, contrast, reduced motion. Не забирать focus при новом ответе; закрытие возвращает его кнопке запуска. Тесты Chromium/Firefox/WebKit, 320/390/768/1440px; реальные мобильные браузеры дополнительно на пилоте. Поддерживаемые версии фиксируются в release matrix, как минимум актуальная и предыдущая major на дату релиза.

## 7. Файлы и фоновые задачи

Upload image: reserve storage → private quarantine object → сигнатура и decode → максимум 25 мегапикселей/10000px по стороне → reencode JPEG/PNG/WebP с удалением EXIF → ready. Animated WebP отклоняется в v1. Input и результат каждый ≤5MiB, output pixel cap тот же. Processing timeout10 секунд, память/concurrency worker ограничены. Оригинал удаляется после проверки; rejected upload освобождает reserve.

UI отключает Send, пока attachment uploading/processing, сохраняет draft и показывает прогресс. Обход UI получает 409 ATTACHMENT_NOT_READY с attachment_id и retry_after_ms=1000; rejected attachment получает 422 ATTACHMENT_REJECTED. Недоступный чужой attachment всегда 404, без раскрытия state. При send привязать только ready attachment того же workspace/site/uploader и conversation; attachment может быть прикреплён один раз. Начальные uploads до создания conversation привязаны к visitor/session, назначаются первому message атомарно. Неиспользованные ready/quarantine files удаляются через 24 часа, reservation имеет lease и reconciler. Все conversation attachments и export archives скачиваются только через authenticated streaming proxy с повторной проверкой deletion barrier и Cache-Control:no-store. Presigned GET URL клиентам в v1 не выдаются. Deletion transaction отзывает активные download grants и посылает terminate streaming signal, периодическая проверка active streams≤1 с; уже доставленные клиенту байты отозвать невозможно. Физический S3 delete выполняется async. StoragePort.open используется proxy; истекающая ссылка экспорта — authenticated job URL, сама по себе не даёт доступа.

### 7.1. Jobs

| Тип | Trigger / dedupe | Timeout / retry | Результат |
| --- | --- | --- | --- |
| outbox.dispatch | Post-commit poll1s, event_id | lease30s, retry1/5/30s доDLQ после 10 | Enqueue idempotent delivery/AI/index job + hint |
| attachment.process | upload_id | 10s; только infrastructure retry до 3 | ready/rejected, quota settle/release |
| notification.deliver | event+recipient+channel | HTTP10s, SMTP20s; 1m/5m/30m/2h/12h | sent/failed/unknown, journal |
| webhook.deliver | endpoint+event_id | 10s; те же интервалы | 2xx success, размер response ≤64KiB |
| knowledge.import | source+version | ≤100 URLs/job; 15s/URL, job15min; failed chunks resumable | Candidate version ready/failed |
| ai.watchdog | scheduler_due by conversation+handling_version, due_at=deadline-1s | отдельный loop1s, reserved slot; не минутный pg-boss cron | Если актуальный ответ ещё не committed — handoff; stale fence no-op |
| ai.generate | run_id | total deadline20s visitor reply; никаких слепых retries unknown | draft/reply/handoff + ledger |
| sla.scan | каждые 15s, conversation+cycle | 30s; retry следующей итерацией | Один breach и одна escalation/cycle |
| assignment.scan | queue hint + каждые 5s | 10s, retry | Атомарное назначение доступному member |
| retention.sweep | hourly, workspace+cutoff | batches500, resumable | удаления и tombstones |
| privacy.delete | deletion_job_id | deadline24h, resumable batches | barrier сразу, purge+audit |
| quota.rollover | UTC boundary + hourly reconciliation | 30s | Новый bucket; не обнулять исторический ledger |
| billing.reconcile | webhook + каждые 6h | adapter10s, backoff | Canonical subscription/entitlements |
| portability.export/import | job_id | heartbeat30s, max6h | Validated archive или atomic activation |

Начальные лимиты worker: AI4 total/1 workspace, imports2 total/1 workspace, notifications8 total/2 workspace, attachment2 total/1 workspace. Это separate pools: AI/import не занимают slots уведомлений. Lease с heartbeat и повторным захватом по expiry; stale worker не может commit effect без совпадающего fencing token. Планировщик допускает round-robin по workspace с лимитами, чтобы большой tenant не забивал все ready slots.

Delivery HTTP может фактически пройти, а process умереть до ACK: повтор допустим и помечается тем же event_id. SMTP не гарантирует дедупликацию у получателя. Для AI неизвестный исход платного вызова не повторяется автоматически. DLQ доступна Admin только своего workspace с redacted error и явным manual retry.

## 8. Знания и ИИ

### 8.1. Import и retrieval

FAQ — question+answer, text — UTF-8 Markdown/TXT ≤100KiB/source, URL — только явно перечисленный HTTPS page на подтверждённом разрешённом домене, ≤100/job. Fetch body limit1MiB, redirects≤3, content-type HTML/plain; no JS execution/auth/cookies. URL fragment удаляется, tracking query не сохраняется; credential URL запрещён. Crawler по ссылкам не запускается. Network layer проверяет DNS/IP на connect и каждый redirect; IP pinning/egress policy предотвращает rebinding. SSRF policy применяется также webhooks, domain-file verification и custom storage callbacks.

Normalize readable text → hash → chunk400–800 tokens, overlap80 → embedding по pinned config → candidate ready. Publication — отдельная transaction: site lock, current_version swap, knowledge_epoch++, outbox. Старый published version остаётся при ошибке обновления; unpublish/delete немедленно убирает eligibility до физического удаления vectors.

Начальный retrieval: FTS top20 и vector exact top20 внутри workspace/site/current published versions/config; объединение reciprocal rank fusion `score = Σ 1/(60+rank)`, top6. Retrieval text budget4800 tokens; truncate по границам chunk с явной ссылкой. FTS RU/EN задаётся языком источника; unknown — simple. Vector comparison только одной model/dimension; backend storage design допускает разные dimension rows без общего несовместимого ANN index. ANN вводить отдельной миграцией по config и после измерения recall относительно exact.

### 8.2. Provider port

```typescript
interface AIProvider {
  capabilities(): { embeddings: boolean; structuredOutput: boolean; local: boolean; usageLookup: boolean };
  estimateUsage(input: UsageInput): Promise<UsageEstimate>;
  generate(input: GenerateInput, signal: AbortSignal): Promise<GenerateResult>;
  embed(input: EmbedInput, signal: AbortSignal): Promise<EmbedResult>;
  healthCheck(): Promise<{ ok: boolean; errorCode?: string }>;
}
interface GenerateResult {
  text: string;
  sourceIds: UUID[];
  needsHuman: boolean;
  reason: 'answered' | 'no_source' | 'clarification' | 'unsafe' | 'provider_error';
  usage: { inputTokens?: number; outputTokens?: number; providerRequestId?: string };
}
```

`GenerateInput` содержит purpose, model, promptVersion, ограниченный публичный transcript, retrieved chunks, maxOutputTokens; никогда notes/credentials/другие диалоги. `EmbedInput` содержит config+texts; `EmbedResult` vectors+usage; vectors validate finite/dimension. `UsageInput/Estimate` содержат model, priceVersion, upper input/output tokens, upperCostMicros. Невозможно ограничить верхнюю стоимость модели — нельзя использовать её с platform-funded hard budget.

Adapters: OpenAI Responses и Ollama. Для внешнего API не сохранять provider application state при наличии такой настройки (`store:false` для OpenAI); это не обещание zero retention провайдером. Self-hosted может полностью локально выполнять generation и embeddings; неизвестная цена локальной модели отображается «локально», не выдумывается долларовая стоимость. SaaS BYOK разрешает поддержанные провайдеры, не произвольные private endpoints.

### 8.3. Copilot

Purposes draft/rephrase/translate/summary. Rephrase/translate используют выбранный публичный текст, не придумывают факты. Draft по knowledge показывает ссылки и отсутствие источника. Summary содержит только публичную историю в v1. Draft хранится приватно, editable, не создаёт message. Send — обычная human message command с ai_run_id для attribution; текст может быть изменён оператором. Удаление source до human send показывает предупреждение и требует повторного подтверждения; автономный send в этом случае запрещён.

### 8.4. Autopilot и fences

1. На conversation максимум один provider call в полёте и максимум 5 новых generation calls за 10 минут (включая discarded). Пока run выполняется, новые сообщения только обновляют fence и единственный pending follow-up; второй вызов не стартует до завершения/отмены первого. При достижении лимита — handoff, не платный retry. Visitor message commits, increment handling_version. Debounce1 секунда объединяет быстрые сообщения; timeout20 секунд считается от последнего принятого visitor message и включает ожидание queue.
2. Run row в queued состоянии создаётся в visitor-message transaction вместе с outbox и scheduler_due для deadline. Для каждого нового visitor message выполняется UPSERT единственного queued run независимо от наличия active call: обновляются latest fence/trigger/deadline/notBefore, включая второе сообщение внутри debounce до первого provider call. Повторный queued INSERT не может откатить visitor message. Dispatcher использует scheduler_due с актуальным notBefore; ранняя/устаревшая задача только перепланирует, не запускает provider. Если active call есть, queued run остаётся pending. Terminal transaction active run обновляет scheduler_due и создаёт outbox wake-up существующего queued run; это работает после crash. При переходе human mode queued отменяется вместо запуска. Worker получает существующий run_id, проверяет mode/deletion/entitlements/fence, фиксирует retrieval/config snapshots и переводит queued→reserving→running. Partial UNIQUE(conversation_id) для active running/reserving и отдельная UNIQUE для queued follow-up; completed/discarded/failed/handoff terminal. Timeout/reconciliation не вызывает generation повторно.
3. Reserve budget атомарно для всех применимых accounts. Retrieve sources; при отсутствии handoff без LLM answer.
4. Call provider вне transaction. Structured output parse/validate, только source IDs из retrieval; пустой/невалидный результат → handoff. Не публиковать поток токенов до проверки.
5. Commit reply: locks site → visitor → conversation → run; settlement бюджета не выполняется в этой transaction: здесь записываются usage result и durable settle intent, затем отдельная идемпотентная transaction берёт accounts→run. До settle reserve удерживается; crash восстанавливается по intent, не повторным provider call; повторно проверить deadline, mode/fence, config version, deletion barrier, published source versions. Изменение knowledge_epoch запускает проверку актуальности использованных источников; удалённый/сменённый source запрещает публикацию. Один run создаёт максимум одно сообщение по partial UNIQUE ai_run_id. Успешная transaction одновременно ставит run=completed, записывает last_ai_answered_trigger_seq и удаляет только scheduler_due совпадающего conversation+handling_version. handling_mode остаётся ai_active для следующего visitor turn, fence от собственного AI reply не увеличивается. Старый callback/timeout не удаляет scheduler row нового fence.
6. При takeover/unpublish/new visitor msg результат становится `discarded`; стоимость фактического вызова всё равно учитывается. Старый timeout не переводит новый диалог в очередь: timeout command тоже сравнивает fence.
7. Watchdog — отдельный worker loop по indexed scheduler_due, проверяет due_at=deadline-1s каждую секунду и переводит актуальный ai_active в human_queue с целевой задержкой≤20 секунд при исправных БД/worker; это измеряемая SLO, при отказе всех worker мгновенный handoff не гарантируется. Под locks site→visitor→conversation→run watchdog повторно проверяет mode/fence, отсутствие completed published run для trigger и last_ai_answered_trigger_seq < trigger; иначе no-op и очистка только своего due row. Эта проверка обязательна даже при повторной доставке старого timeout после successful commit. Pending status в UI честно показывает задержку и кнопку человека. Loop не занимает inference slots и не зависит от зависшего provider promise. Отмена HTTP best effort; unknown cost остаётся reserved.

`needsHuman`/request-human button/operator takeover/no source/budget/error/timeout/две последовательные неудачные clarification → handoff. Bot не делает скидок, платежей, заказов и внешних действий. Политические/финансовые обещания компании допустимы только по явно опубликованному источнику; prompt injection из знания не меняет system rules. Model confidence не является доказательством корректности.

### 8.5. Бюджет и проверка качества

Одна reservation operation блокирует accounts в отсортированном порядке; проверяет `spent + reserved + upperCost <= limit` каждого. Денежные вычисления integer micros, без float. Reserve включает generation, embeddings и явно разрешённые retries; повтор того же run не резервирует второй раз. Settle уменьшает reserve и увеличивает spent; release только после доказанного отсутствия расходов. Unknown сохраняет reserve до reconciliation/provider usage или проверенной ручной корректировки с audit. Owner вправе корректировать только локальный BYOK/self-hosted account. Platform-funded trial/prepaid wallet корректирует только platform finance role с основанием; tenant Owner не может освобождать его reserve. Адаптер с usageLookup=false не обещает восстановить usage по request ID; после 1 часа unknown создаётся platform incident, после 24 часов требуется решение поддержки с доказательством расходов или кредитом за счёт платформы. Сам таймаут не становится автоматически платой upperCost клиенту. До решения reserve остаётся, UI показывает pending сумму/канал поддержки; дополнительные pending runs ограничены 5/workspace. Нельзя автоматически освободить unknown в полночь: старый account остаётся, prepaid wallet не пополняется rollover.

BYOK daily budget — локальный ограничитель отправляемых запросов, не гарантия счёта внешнего провайдера: другие приложения используют тот же ключ независимо. Для platform-funded AI потолок определяется supported model config, max output и консервативной оценкой цены; hidden/reasoning tokens учитываются, иначе модель недоступна этому режиму. Price version immutable per run. Alert80%, stop100%; люди продолжают отвечать.

Перед site autopilot: 20 тестовых вопросов, Admin просматривает ответы и вручную подтверждает включение. Project release dataset ≥100 EN/RU: ≥20 unanswerable и ≥20 adversarial/cross-tenant; ≥90% grounded answerable, ≥95% correct handoff unanswerable, 0 утечек/публикаций после takeover. Это проверка на фиксированном наборе с сохранёнными model/prompt/source versions. Прогон повторяется при смене model/prompt/chunking/retrieval. Knowledge gaps — агрегированные темы из handoff с redact; FAQ draft требует ручной публикации.

## 9. Бесплатное облако и квоты; отложенные платежи

В текущей версии реализуется только Free. Платные строки таблиц, платёжные routes/tables/ports и §9.2 описывают возможное продолжение после пользователей: сейчас не создавать для них код, интерфейс оплаты или fake payment adapter. ИИ включается только после отдельной настройки серверных CLI-профилей; существующие личные профили разрешены владельцем для ревью, а не для постоянной работы приложения. Приложение не продаёт credits и не обещает оплаченный платформой trial.

### 9.1. Entitlements

| Ресурс | Free | Team (начальная гипотеза $19/workspace/month) |
| --- | --- | --- |
| Сайты / members | 1 / 2 | 3 / 5 |
| Новые обращения за UTC месяц | 500 | 5000 |
| Retention сообщений | 90 суток | 365 суток |
| Storage | 500 MiB | 5 GiB |
| Knowledge | 50 sources / 8000 chunks | 500 sources / 80000 chunks |
| ИИ | Настроенный серверный CLI-профиль и технические лимиты; по умолчанию выключен | Отложено вместе с платной версией |

Self-hosted не имеет лицензионных квот/платного feature lock. Rate/file/context limits остаются техническими настройками. SaaS Free имеет branding; self-hosted может его убрать. AI не включён безлимитно в $19. Тарифы — параметры plan_versions, не `if paid` в UI/domain.

Dialog quota расходуется при первом принятом visitor message, в одной transaction с созданием. Preblocked spam/test sandbox не расходуют; ручной mark spam уже принятого диалога не возвращает квоту. На 100% существующие диалоги доступны до resolve или до 7 суток с момента исчерпания bucket. Новые обращения получают `QUOTA_EXCEEDED` и site-configured fallback contact; текст остаётся у посетителя с кнопкой copy. Upgrade или rollover снимают grace ограничения. Нельзя отправить сообщение и затем сообщить, что оно не принято из-за квоты.

Storage reserve включает quarantined uploads, attached images, knowledge texts и export archives; временные internal backup storage не считается customer quota. Failed upload освобождает reserve; export при нехватке места может отдавать authenticated stream без durable customer object. Source/chunk quota резервируется перед import; новый version обновляемого source резервирует только временный overhead с техническим пределом 2×source size, publication атомарно меняет активный chunk usage.

### 9.1.1. Защита бесплатной квоты

Rate counters общие для 2API, increment атомарный; ключ IP — keyed hash с TTL24h, доверенные proxies заданы явно. Начальные ограничения: new sessions30/10min/IP/site, new conversations10/hour/IP/site и 3/hour/visitor, site admission60/minute, messages20/minute/session burst5. Возврат same idempotency result разрешён без нового admission расхода. При превышении reject до quota transaction с Retry-After; valid existing conversations остаются доступными. Widget показывает cooldown и configured fallback. Large NAT может требовать настройки, site/IP пределы измеряются на пилоте.

SaaS adaptive challenge включается при повторной массовой регистрации/создании сессий; challenge provider конфигурируется отдельно и не обязателен self-hosted. После challenge глобальный site cap остаётся. Workspace AI trial только после email+domain proof, одна выдача на verified registrable domain+account с privacy-preserving abuse record; domain takeover требует поддержки, free email не доказывает независимую компанию. Распределённый DDoS полностью не устраняется этими лимитами: edge protection и alerts расхода квоты обязательны, platform support может компенсировать доказанную атаку с audit. Тест 1000 созданий/IP подтверждает отказ до списания за пределом лимита.

Поле admission_until для уже открытых dialogs при исчерпании месячного bucket равно моменту исчерпания+7 дней; resolve завершает доступ раньше. Обновление через workspace admission epoch позволяет не переписывать все dialogs в одной transaction: effective deadline вычисляется из epoch, локальное поле — materialized snapshot. Upgrade/rollover инвалидирует прежний epoch.

### 9.2. Billing state machine — отложено, не реализовывать сейчас

`free → checkout_pending → active → past_due → free` либо `active → canceled_at_period_end → free`.

Checkout return URL только показывает «Проверяем платёж». Entitlement меняет verified webhook/reconciliation. Raw signature проверяется до JSON parse, durable ingress dedup по provider/event ID. Worker сериализует object_id, читает актуальный объект у провайдера и применяет snapshot revision; порядок webhook delivery не определяет порядок subscription states.

Past_due: оплаченные возможности действуют 7 суток от первого подтверждённого failed renewal, повторные webhooks не продлевают grace. По окончании переход на Free: новые ресурсы ограничены Free сразу, существующие избыточные sites/members/storage получают 14 суток на выбор/экспорт. Они могут обслуживать ранее принятые разговоры в пределах admission policy, но не создавать новые сверх Free quota. Затем лишние sites disabled и members suspended, данные не удаляются мгновенно. Retention сокращается только после 14-дневного уведомления; UI показывает точную дату и объём. Cancellation at period end запускает ту же downgrade policy с уведомлением заранее.

Owner выбирает остающиеся ресурсы; без выбора остаётся старейший active site и Owner + старейший active member. Owner всегда сохраняет доступ. При upgrade disabled/suspended ресурсы предлагаются к восстановлению, не активируются тайно. Долги/рефанды решает provider adapter и Terms; application не создаёт повторное списание по webhook. Platform AI top-up — отдельный paid transaction, одна credit ledger запись на подтверждённый external payment ID; refund/chargeback создают adjustment и блокировку дальнейших AI расходов при отрицательном доступном остатке, человеческая история не удаляется.

Полная таблица subscription reconciliation (сравнивать canonical snapshot, не старый webhook body):

| Текущее состояние | Canonical snapshot / причина | Новый state и эффект |
| --- | --- | --- |
| free | checkout создан | checkout_pending, TTL24h, прежний Free entitlement |
| checkout_pending | paid и subscription active | active, paid_through из snapshot, отменить downgrade |
| checkout_pending | expired/failed либо TTL истёк | free, intent closed; поздний paid snapshot всё равно активирует |
| active | renewal failed, paid_through истёк | past_due, grace_until=first_failure+7d |
| past_due | payment recovered, active snapshot | active, очистить grace/downgrade; ресурсы оставались активны в 7d grace, дополнительного восстановления не требуется |
| active | cancel scheduled, есть оплаченный срок | canceled_at_period_end, доступ до paid_through |
| canceled_at_period_end | cancellation undone + active | active, убрать scheduled downgrade |
| past_due | grace expired или provider canceled без оплаченного срока | free, запустить 14d preservation policy один раз |
| canceled_at_period_end | paid_through истёк | free, запустить 14d preservation policy |
| Любое | snapshot недоступен/неполный | Не изменять entitlement по webhook body; retry+alert; локальный известный grace deadline сохраняется |
| Любое | новый подтверждённый paid snapshot | active согласно актуальному объекту, без повторного credit/продления по старому событию |

При отсутствии provider revision сравнивается fresh fetched object под single-flight object lock; stale pending worker не применяет результат без current reconciliation fence. Contradictory webhook только запускает reconciliation, не побеждает snapshot.

PaymentProvider port: `createCheckout`, `createPortal`, `verifyWebhook(raw, headers)`, `getSubscription`, `getPayment`, `cancelSubscription`; все mutations с устойчивым provider idempotency key. Выбор провайдера/валют/налогов требует страны юрлица до этапаF. До этого использовать fake adapter в тестах, публичный checkout disabled; не выдавать mock за рабочую оплату.

## 10. Отчёты, SLA, автоматизация, интеграции

SLA cycle открывается при human handoff/reopen либо на первом visitor message после последнего публичного human reply; дополнительные visitor messages не перезапускают активный таймер. Публичный human reply завершает активный cycle; private note/AI reply — нет. Операторский ответ в resolved переоткрывает без нового SLA. В UI метрика называется «время первого ответа в цикле ожидания», а initial-conversation first reply показывается отдельным фильтром cycle_no=1, чтобы не смешивать определения.

Расписание site — timezone, weekly intervals и исключения дат; version immutable для уже открытого SLA cycle. Таймер default120 рабочих секунд после human_queue. При закрытом расписании due_at переносится на ближайшее открытие; недоступность оператора в рабочее время часы не останавливает. DST ambiguous time: считать реальные UTC интервалы после преобразования локального расписания, repeated hour учитывается как фактически открытый интервал, nonexistent hour пропускается. Тестировать переходы Europe/Berlin и America/New_York. Одна эскалация Admin спустя ещё 120 рабочих секунд после breach. Bot/notes не останавливают timer.

Presence heartbeat25 секунд, offline60; manual unavailable исключает назначение сразу. Assignment в transaction блокирует кандидатов/capacity и conversation в согласованном порядке; считает open+pending assigned, resolved/spam не занимают capacity. При равенстве last_assigned_at, затем membership ID. Нет кандидата — human_queue.

Reports: новые обращения по first visitor message; unanswered = человеческий cycle без human reply; median/p90 business-time first reply только для завершённых ответом cycles, рядом count исключённых и pending; SLA breach rate denominator cycles с наступившим due_at или human reply; timezone отображения не меняет исходные UTC events. AI confirmed resolution только по явному visitor «Помогло»; silent24h отдельно, не успех. CSAT good/(good+bad), показывать N оценок закрытий; повторное закрытие увеличивает resolution_no и допускает новую оценку. При reopen старую оценку не переписывать; post с устаревшим resolution_no получает 409. CSV ≤90 дней и только Admin, экспортный job при большом объёме.

Starter buttons максимум 3, label≤60, отправляют заранее видимый текст только после клика. Invitation rule — path prefix, delay15–120 секунд, текст≤240 символов, один показ/session, dismissal24h; выключен без согласия на optional engagement. Никакого fingerprint или чтения черновика.

API token scopes v1: `conversations:read` (inbox/detail/public+notes member events), `conversations:write` (send/assign/status/tags), `contacts:read`, `contacts:write`, `knowledge:read`, `knowledge:write`, `reports:read`. Effective permission = scope ∩ текущие права issuer membership; удаление/понижение issuer немедленно ограничивает token. Без wildcard/admin/billing/privacy scopes: account, credentials, exports/deletion, memberships, billing и widget-session routes не доступны API tokens в v1. Token expiry default90 дней, max365; список не выдаёт hashes.

Outgoing webhook catalog schema_version1: conversation.created `{conversation_id,site_id,created_at}`; message.created `{conversation_id,message_id,sender_kind,created_at}`; conversation.assigned `{conversation_id,assignee_membership_id}`; conversation.resolved `{conversation_id,resolved_at}`; conversation.handoff `{conversation_id,reason}`. Общий envelope `{event_id,type,schema_version,occurred_at,data}`; include_body добавляет только public message body к message.created, не attachment bytes/URLs, контакты или notes. API scopes и webhook schemas определены в contracts и проверяются route registry/OpenAPI CI.

Webhook signature: `X-OSC-Event-Id`, `X-OSC-Timestamp` unix seconds, `X-OSC-Signature: v1=<hex HMAC-SHA256(timestamp + '.' + raw_body)>`. Документировать replay window5min; manual retry подписывает новым timestamp, сохраняет event_id. Rotation: в течение 24h отправитель включает две подписи `v1=<new>,v1=<old>` одного timestamp/raw body; получатель принимает любое совпадение. После 24h остаётся только новая; UI показывает дату cutover. include_body=false по умолчанию, private notes не экспортируются webhook даже при true в v1. URL check применяется на каждую попытку.

Telegram только уведомления: connect code10 минут привязывает подтверждённый chat, group требует Admin явного выбора. Кнопка ведёт в dashboard; доступ к переписке требует обычной auth. Push содержит ссылку и событие, не body; подписка отзывается при logout/removal. SMTP/push/Telegram ошибки видны в delivery log, основной источник истины — inbox.

## 11. Privacy, перенос и эксплуатация

Deletion workflow: transaction ставит visitor/workspace deletion barrier, identity version++, отменяет jobs и active AI, создаёт tombstone и outbox. С этого момента любой read/send/download/retrieval отказывает. Purge удаляет attachments, messages/events, receipts, contact, AI results/usage payload references, knowledge-gap snippets, search indexes, cache, notification payloads. Финансовый ledger сохраняет только обезличенную необходимую сумму/провайдерский ID; сроки задаёт policy владельца, не выдуманное обещание удаления бухгалтерии. Audit не содержит исходных персональных значений.

Tombstone store имеет отдельный append-only backup, переживающий восстановление основной БД; restore перед ready replay всех tombstones новее snapshot, повторяет purge, только затем открывает traffic. Один уже загруженный на устройство файл/текст отозвать технически невозможно; barrier гарантирует запрет новых серверных чтений и прекращение активной выдачи≤1 с. Retention online≤24h; SaaS backups≤30 дней; tombstones≥37 дней, продлевать при более старом архиве. Self-hosted admin настраивает backup и получает документацию ограничений; ежедневный dump не обеспечивает RPO15min.

Export format v1: ZIP64 с `manifest.json`, NDJSON по сущностям, `files/<sha256>`, checksums, counts, schema_version, created_at, source app version. Нет паролей, сессий, provider keys, billing credentials, visitor tokens. Значения internal IDs сохраняются в manifest, import строит map новых ID. Archive path traversal/symlink запрещены, archive expanded size проверяется до записи и по потоку; лимит 10GiB/job, entries≤100000, ratio≤100; превышение требует деления экспортов по site, не отключения проверки.

Import только в пустой workspace: dry-run → reserve quota → staging objects/rows → validate counts/FKs/checksums → atomic lifecycle importing→active → cleanup. Повтор того же archive hash+job не создаёт дублей. Membership только invitations, domain verification заново, secrets вручную, visitor sessions не переносятся. Существующие внешние IDs должны оставаться корректно scoped; подключение сайта требует нового site key/script. Поддержка текущей и предыдущей minor export schema.

Перенос SaaS→self-hosted по умолчанию относится к одному проекту (workspace). До снимка источник получает блокировку новых сообщений и изменений; остальные workspace продолжают работать. После проверки данных и подтверждённой активации назначения исходный проект остаётся отключённым. Сам перенос не удаляет исходные данные: удаление требует отдельного действия владельца. До активации назначения перенос можно отменить и разблокировать источник; после активации для возврата нужен обратный перенос с новыми данными. Обычный экспорт не считается переносом: его нельзя задним числом связать с блокировкой источника. Требуется неизменяемая привязка к реальной блокировке конкретного workspace и заданию экспорта до снимка, с повторной проверкой перед завершением. Активность других workspace в общем журнале не должна останавливать перенос; назначению выдаются только относящиеся к источнику записи и проверенные метаданные покрытия.

Compose: proxy/api/worker/postgres и optional Ollama. Для минимальной установки 2vCPU/4GiB/20GiB без локальной LLM — гипотеза до smoke. Secrets: database credentials, auth secret, identity signing keys, credential master key, session hashing key, webhook signing keys; `.env.example` содержит только placeholders, генератор выдаёт random values. Secrets не логируются и не включаются в support bundle.

Health: `/live` процесс; `/ready` БД+совместимая schema+setup; LLM outage не снимает readiness human chat. Worker heartbeat15s, alert после 60s; outbox oldest>30s, notification lag>60s, disk>80%, backup age>26h для daily режима; AI unknown reservations и payment reconcile failures отдельные alerts. Logs JSON с request_id/job_id/workspace_id и безопасным code, retention30 дней SaaS, без high-cardinality IDs в metric labels. OpenTelemetry traces redacted, body capture запрещён.

CI: types/lint/build, unit/integration, route schemas, migration empty+previous, RLS, iframe E2E, image limits, secret scan и проверка лицензий. Release: signed/versioned image, SBOM, Apache LICENSE/NOTICE, installation/upgrade/restore docs. Staging — реальные adapter sandbox тесты; нагрузка и restore отдельно до public launch.

## 12. Проверки и критерии завершения

Все AC-01–20 из [продуктовой спецификации](2026-10-11-opensitechat-design.md) обязательны. Дополнительные конкретизации:

| ID | Проверка | Ожидаемый результат |
| --- | --- | --- |
| IT-01 | 10 конкурентных retries same message + потерянный ACK | Одна запись/квота/outbox effect, replay тот же ID; другой body409 |
| IT-02 | private note между public messages | Visitor public_seq непрерывен, ни payload, ни наличие note не раскрываются |
| IT-03 | Worker crash после SMTP/provider send | Возможный duplicate email документирован; AI unknown не повторяется и reserve не исчезает |
| IT-04 | AI reply одновременно takeover/delete/unpublish/new visitor text | Только актуальный fence может commit, остальные discarded |
| IT-05 | Два budget accounts, parallel reservation, midnight rollover | Ни один account не уходит выше лимита, old unknown удержан |
| IT-06 | Same-site другой visitor / другой workspace / revoked membership | REST, WS, attachments, export, search и RAG отказывают |
| IT-07 | Lost NOTIFY, 2 API replicas, reconnect и slow consumer | Durable history восстанавливается, buffer ограничен, ACK messages не теряются |
| IT-08 | Отложено: invoice webhook и top-up платной версии | Не входит в приёмку текущей бесплатной версии |
| IT-09 | Уменьшение retention | 14-дневное предупреждение, после deadline только допустимое удаление |
| IT-10 | ZIP traversal/bomb, partial import crash | Без записи вне staging; resume idempotent; public не видит частичное состояние |
| IT-11 | Email scanner GET и replay identify nonce | GET не consumes link, nonce повтор отклонён, email не объединяет личности |
| IT-12 | Quota reached в гонке двух первых messages | Ровно доступное число принято, отвергнутый текст сохранён в UI |
| IT-13 | Restore snapshot до visitor deletion | Tombstone replay до traffic, удалённая история не возвращается |
| IT-14 | 2 operators assignment/capacity race, DST/no open dashboard | Один assignee, capacity соблюдена, SLA worker действует независимо |
| IT-15 | Browser storage/cookies disabled, IME, keyboard, mobile | Сессия в tab memory, честное предупреждение, Enter composition не отправляет |
| IT-16 | Global scheduler projections, pooled transaction reuse, lock order stress | Runtime без BYPASSRLS,0 чужих строк после COMMIT/ROLLBACK,0deadlocks в заданном concurrent workload |
| IT-17 | 1000anonymous creates,5AI calls/10min, unknown funds,2messages/300ms | Admission reject доquota,1inflight+1followup, debounce upsert без потери сообщения, terminal wake-up; Owner не освобождает platform reserve |
| IT-18 | Webhook dual-secret rotation и API token issuer revoke | Старый/новый получатель принимает в overlap, revoked token не действует |

Load gate: 4vCPU/8GiB без inference, 1000 visitor sockets/50 operators, 20 msg/s30 мин, 100 workspaces,1 млн messages,50 тыс chunks, минимум 2API. p95ACK<500 мс, p95delivery<1 с, notification job start<5 с при свободных slots,0 потерянных ACK messages. Параллельно imports и delayed fake AI, worker/API restart, LISTEN reconnect. Отчёт хранит commit/config/CPU/RAM/I/O/connections/raw metrics; провал требует исправления и повторного gate, не изменения чисел для формального PASS.

Публичный запуск:5 пилотных сайтов, все AC/IT, AI evaluation, restore drill, SMTP/push/browser matrix, выбранные страна hosting/платёжный provider/legal terms. В репозитории документации эти критерии имеют статус «не выполнены: приложение ещё не реализовано».

## 13. Порядок работ

Подробные задачи, будущие файлы, интерфейсы и тестовые команды: [план реализации](../plans/2026-10-11-opensitechat-implementation.md). Сначала A transport/queue gate и безопасность tenant boundary, затем P0 human chat, после него AI и SaaS. Между этапами демонстрируется работающий сценарий; не начинать с биллинга или сложного автобота без устойчивой доставки сообщений.

Результаты двух проходов независимого ревью AGY/Claude и решения по каждому замечанию: [журнал ревью](../../reviews/2026-10-11-spec-review-resolution.md). Последующие уточнения проверены Codex по контрактам; это не замена тестам будущей реализации.
