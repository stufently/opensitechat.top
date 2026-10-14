# OpenSiteChat v1 Implementation Plan

> Final local implementation/acceptance status (2026-10-14): see the [completion plan](2026-10-13-opensitechat-completion.md) and [final evidence](../../acceptance/task17-final/report.md). The original task lists below are retained as planning history. Dedicated production CLI authorization, live quality/pilots, external infrastructure/legal declarations and public publishing remain owner-deferred; final Grok review timed out and is not approval.


> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Реализовать свой чат с бесплатной самостоятельной установкой и SaaS, общей панелью, ИИ и переносом данных.

**Architecture:** Модульный монолит API + отдельный worker, PostgreSQL как источник истины, transactional outbox. Одна domain-модель для self-hosted и SaaS; внешние сервисы за ports. Widget изолирован от dashboard.

**Tech Stack:** TypeScript strict, Node 24, pnpm, Fastify, React/Vite, Preact, PostgreSQL17/pgvector, Drizzle, Better Auth, pg-boss после gate, Docker Compose.

**Spec:** [Подробная спецификация реализации](../specs/2026-10-11-opensitechat-implementation.md) и [продуктовые требования/AC](../specs/2026-10-11-opensitechat-design.md). Исполнитель читает оба документа; этот план определяет последовательность, файлы и проверяемые результаты, а значения и правила берёт из подробной спеки.

## Global Constraints

- Self-hosted бесплатный, без лицензирования через SaaS; Apache 2.0; реализация с нуля.
- Уточнение владельца12октября: текущая реализация только бесплатные self-hosted и облако. Task15 — только Free quotas/usage; подписки, checkout, payment adapters/webhooks и prepaid AI не реализовывать заранее. Серверную CLI-авторизацию владелец настроит позже; личные профили только для ревью.
- P0 human chat — закрытая альфа. Публичная v1 включает AI и SaaS из P1.
- Node.js24, PostgreSQL17; совместимые версии остальных зависимостей закрепляются lockfile в задаче 01.
- EN/RU, текст≤8000 Unicode code points, JPEG/PNG/WebP≤5MiB, максимум 3 вложения/message.
- Все tenant-таблицы с FORCE RLS и составными FK; visitor isolation дополнительно внутри tenant.
- ACK после commit; outbox/jobs at-least-once; неизвестный исход AI call не вызывает автоматический платный retry.
- Любой итог AI повторно проверяет handling_version, identity/deletion barriers и публикацию источников.
- Незавершённый тест и пример команды в документе не считаются результатом проверки.
- Владелец отдельно поручил реализацию. Фактические завершённые порции и оставшиеся gates фиксируются в [журнале реализации](../../acceptance/implementation-progress.md); сам checkbox в плане не является evidence.
- Уточнение владельца о Codex/Grok CLI применяется к задачам10/11/17 по [ADR0001](../../adr/0001-local-cli-ai.md), включая отсутствие обязательного offline inference и embedding adapter.

## Review Focus

- Потерянный ACK и повтор после удаления: один эффект, удалённое содержимое не восстанавливается — задачи 04/14.
- Скрытое событие между публичными: visitor cursor не раскрывает note и не зацикливается — задачи 04/05.
- Остановка процесса между внешним эффектом и commit: уведомления допускают дубль, AI неизвестную стоимость удерживает — задачи 08/10.
- Смена identity во второй вкладке и email scanner: токен не отдаёт историю следующему человеку — задача 06.
- Полночь UTC, DST и переставленные платежи: budget не освобождается, SLA/entitlements не откатываются — задачи 10/12/15.

---

## Правила исполнения и тестовые команды

Пути ниже описывают целевую структуру; часть foundation уже реализована, окончательные filenames могут отличаться. Наличие command example не означает выполненную проверку. Созданные package scripts выполняются из корня:

```bash
pnpm lint
pnpm typecheck
pnpm build
pnpm exec vitest run tests/integration/<suite>.test.ts
pnpm exec playwright test tests/e2e/<suite>.spec.ts
pnpm test:ai
pnpm test:load
pnpm test:restore
```

`test:ai`, `test:load`, `test:restore` добавляются в соответствующей задаче, раньше не считаются доступными. Integration harness поднимает отдельный PostgreSQL17/pgvector с миграциями и реальными runtime roles. Tests получают свой disposable database/schema; запрещено использовать production DSN. Тесты, требующие API keys/provider sandbox, явные release jobs, не скрытые обращения unit test suite.

Каждая задача: написать проверку поведения → увидеть осмысленный FAIL → реализовать → получить PASS → review diff → commit task-scoped files. Git push текущей ветки после законченной проверенной порции по рабочим соглашениям, без force push. Если API/library несовместима, сначала ADR и адаптация контракта, а не обход требований.

## Этап A. Основа и ранняя проверка архитектуры

### 01. Запускаемый monorepo и миграции

**Files:** создать `package.json`, `pnpm-workspace.yaml`, `tsconfig.base.json`, `vitest.config.ts`, `apps/api/src/{app,main}.ts`, `apps/worker/src/main.ts`, `packages/db/src/migrate.ts`, `deploy/compose/{compose.yaml,.env.example,Caddyfile}`, `tests/integration/bootstrap.test.ts`, `LICENSE`, `NOTICE`.

**Interfaces:** `buildApp(config: AppConfig): Promise<FastifyInstance>`; `migrate(config: DatabaseConfig): Promise<void>`; `AppConfig` валидируется на startup, secrets не сериализуются.

- [ ] Написать bootstrap test: пустая БД → migrate → `/health/live=200`, `/health/ready=200`; неподдерживаемая schema → ready503, live200.
- [ ] Запустить `pnpm exec vitest run tests/integration/bootstrap.test.ts`, подтвердить FAIL из-за отсутствия implementation.
- [ ] Создать workspace scripts, минимальные API/worker, pinned dependencies/images, migrate advisory lock; разделить runtime/migration credentials.
- [ ] Повторить test; запустить `pnpm typecheck && pnpm build`; выполнить `docker compose -f deploy/compose/compose.yaml config` без секретов в артефакте.
- [ ] Зафиксировать `chore: bootstrap application workspace and database lifecycle`.

### 02. Auth, workspace, роли и RLS

**Files:** `packages/domain/src/identity/{service,policies}.ts`, `packages/domain/src/workspaces/service.ts`, `packages/db/src/{tenant-transaction.ts,schema/identity.ts}`, `apps/api/src/plugins/auth.ts`, `tests/integration/tenant-access.test.ts`, `tests/integration/auth.test.ts`.

**Interfaces:** `withTenant<T>(ctx: TenantContext, fn: (tx: TenantTx)=>Promise<T>): Promise<T>`; `authorize(ctx, action, resource): Promise<void>`; `createWorkspace(userId, input): Promise<Workspace>`; types из spec§2.

- [ ] Tests: tenantA SELECT/INSERT чужого tenant → denied; отсутствующий context fail-closed; Agent не меняет Admin/Owner; последний Owner защищён; invite exp/replay rejected; reset отзывает sessions.
- [ ] Запустить обе suites, зафиксировать ожидаемый FAIL.
- [ ] Подключить Better Auth pinned adapter, email verification/reset, собственный RBAC, SQL roles/FORCE RLS/composite FK; authz не доверяет body.workspaceId.
- [ ] Получить PASS с реальной runtime role и прямым SQL, отдельно проверить pooled connection не сохраняет previous tenant context.
- [ ] Commit `feat: add authentication and isolated workspaces`.

### 03. Outbox, jobs, realtime prototype и gate pg-boss

**Files:** `packages/domain/src/ports/{task-queue,realtime-bus}.ts`, `packages/db/src/schema/outbox.ts`, `packages/adapters/src/{queue/pg-boss,realtime/postgres}.ts`, `apps/worker/src/{registry,handlers/outbox}.ts`, `tests/integration/outbox.test.ts`, `tests/load/transport.js`, `docs/adr/0001-queue-and-realtime.md`.

**Interfaces:** `TaskQueue.enqueue(tx, envelope): Promise<void>` — transactional outbox intention; `RealtimeBus.hint({workspaceId,conversationId,eventId}): Promise<void>`; `dispatchBatch(limit: number): Promise<DispatchResult>`.

- [ ] Test rollback→0jobs, crash после enqueue→повтор без второго domain effect, lease expiry/reclaim, lost NOTIFY→HTTP catch-up; scheduler/outbox/head projection isolation без BYPASSRLS, batch queries≤ceil(activeConversations/500) per5s tick.
- [ ] Запустить `pnpm exec vitest run tests/integration/outbox.test.ts`, подтвердить FAIL.
- [ ] Реализовать outbox claims/fences, separate pools и queue adapters, минимальные append/read events +2API transport harness; fixture endpoint только в test build.
- [ ] Получить PASS, затем `pnpm test:load`: профиль spec§12, fake delayed AI и concurrent imports, 30 минут; сохранить raw metrics.
- [ ] Записать ADR: pg-boss accepted с измерениями или rejected с новым benchmark выделенной очереди. Не переходить к задачам зависимым от адаптера без решения.
- [ ] Commit `feat: add durable jobs and validate realtime architecture`.

## Этап B. Сообщения и интерфейсы

### 04. Conversation commands, состояния и идемпотентность

**Files:** `packages/contracts/src/{common,inbox,events}.ts`, `packages/domain/src/conversations/{service,state-machine,idempotency}.ts`, `packages/db/src/{schema/conversations.ts,repositories/conversations.ts}`, `apps/api/src/routes/conversations.ts`, `tests/integration/conversation-commands.test.ts`.

**Interfaces:** `createConversation(ctx, input, meta): Promise<ConversationCreated>`; `sendMessage(ctx, input, meta): Promise<MessageResult>`; `assignConversation(ctx, {id,assigneeId,expectedVersion}): Promise<Conversation>`; `changeStatus(ctx,input): Promise<Conversation>`.

- [ ] Tests IT-01/02/12: 10retries→1message; diffbody409; public/private cursors раздельны; два take→один assignee; deadlock stress reply/assignment/budget даёт 0deadlocks; concurrent create samekey одиндиалог/квота; reopen≤7 дней и >7 дней; invalid transitions; reopen A при активномB→409, reopen при исчерпаннойquota→429 безinsert; пустой dialog не создаётся.
- [ ] Запустить `pnpm exec vitest run tests/integration/conversation-commands.test.ts`, подтвердить FAIL.
- [ ] Реализовать locks/constraints/dedup/hash, статус/handling/version, events+outbox в transaction; предусмотреть entitlement port, self-hosted unrestricted adapter на этом этапе.
- [ ] Получить PASS с конкурентными connections и rollback injection; проверить human reply fences AI без настоящего провайдера.
- [ ] Commit `feat: implement transactional conversations and messages`.

### 05. Widget transport, REST/WS и восстановление

**Files:** `packages/contracts/src/widget.ts`, `apps/api/src/routes/{widget,realtime}.ts`, `apps/widget/src/{loader/index,bridge/handshake,frame/app,frame/transport}.ts`, `tests/integration/realtime.test.ts`, `tests/e2e/widget-transport.spec.ts`.

**Interfaces:** `subscribeConversation(ctx,id,cursor): Promise<Subscription>`; `getPublicEvents(ctx,id,afterPublicSeq,limit): Promise<EventPage>`; browser `OpenSiteChat.open/close/setLocale/prefill/setConsent`.

- [ ] Tests: invalid parent/source/bootstrap/WS Origin rejected; no third-party cookies работает; drop30s+restart2API восстанавливает всё; slow consumer ограничен 256KiB; note не видна посетителю; member read_seq очищает unread заметки, наружу только public receipts; retention purges cached history.
- [ ] Запустить Vitest realtime и Playwright widget suite, увидеть FAIL.
- [ ] Реализовать async loader, Preact iframe, bearer session handshake, one-time WS ticket, subscribe catch-up/high-water5s, polling/backoff, receipts, typing bool TTL; добавить `/widget/conversations/{id}/events` в OpenAPI.
- [ ] Получить PASS; build gzip budgets loader≤10KiB/UI≤100KiB; assert dashboard code отсутствует в widget graph.
- [ ] Commit `feat: add embeddable widget and reconnecting transport`.

### 06. Идентичность, контакты, email continuation

**Files:** `packages/domain/src/identity/{visitor,assertions,email-links}.ts`, `packages/domain/src/conversations/contacts.ts`, `apps/widget/src/bridge/identity.ts`, `apps/api/src/routes/visitor-identity.ts`, `tests/integration/visitor-identity.test.ts`, `tests/e2e/identity.spec.ts`.

**Interfaces:** `identifyVisitor(ctx, assertion): Promise<IdentityResult>`; `resetVisitor(ctx): Promise<VisitorSession>`; `requestEmailLink(ctx,email): Promise<void>`; `exchangeEmailLink(token): Promise<VisitorSession>`.

- [ ] Tests IT-06/11/15: forged assertion, repeated nonce, expired token, same-site different visitor, known email не даёт историю, scannerGET не consumes, logout в другой вкладке отзывает старую session.
- [ ] Запустить identity integration/E2E, подтвердить FAIL.
- [ ] Реализовать token hashing/rotation, nonce store, explicit merge policy, BroadcastChannel reset, optional contact fields/verification и safe landing.
- [ ] Получить PASS в WebKit с blocked storage; no token в URL/access logs после exchange; assert token actor + issuer permission в audit.
- [ ] Commit `feat: add verified visitor identity and contact continuity`.

### 07. Inbox, private notes, templates и изображения

**Files:** `apps/dashboard/src/features/{inbox,contacts,templates}/`, `packages/domain/src/conversations/{attachments,templates}.ts`, `packages/adapters/src/storage/{local,s3}.ts`, `apps/worker/src/handlers/attachments.ts`, `tests/integration/attachments.test.ts`, `tests/e2e/inbox.spec.ts`.

**Interfaces:** `uploadImage(ctx,stream,metadata): Promise<UploadResult>`; `processAttachment(job): Promise<void>`; `renderCannedReply(ctx,id,conversationId): Promise<{body:string}>`; StoragePort из spec§2.

- [ ] Tests: pending/failed/retry preserves draft+key; expected_version conflict; note не попадает visitor/AI/mail; file MIME spoof,25MP/5MiB/3files limits; foreign upload ID rejected; processing409 ATTACHMENT_NOT_READY; content proxy denies deleted object even with prior URL; шаблон без имени имеет fallback.
- [ ] Запустить attachment suite и inbox E2E, подтвердить FAIL.
- [ ] Реализовать desktop/mobile inbox, filters/search/contacts/tags, reply/note UI, template preview, image quarantine/reencode, private authenticated download и GC.
- [ ] Получить PASS Chromium/Firefox/WebKit; проверить keyboard/focus/IME,EN/RU,320px, empty/loading/error/offline.
- [ ] Commit `feat: add operator inbox and safe image attachments`.

## Этап C. Рабочая самостоятельная установка P0

### 08. Уведомления, расписание и доступность

**Files:** `packages/domain/src/notifications/{service,schedule,preferences}.ts`, `packages/adapters/src/mail/smtp.ts`, `apps/worker/src/handlers/notifications.ts`, `apps/dashboard/src/features/notifications/`, `tests/integration/notifications.test.ts`, `tests/integration/schedule.test.ts`.

**Interfaces:** `scheduleNotification(tx,event,recipient): Promise<void>`; `deliverNotification(job): Promise<DeliveryResult>`; `addBusinessSeconds(start,schedule,seconds): Instant`; `updatePresence(ctx,{available,heartbeatAt}): Promise<void>`.

- [ ] Tests: offline60s, quiet hours, DST Europe/Berlin/New_York, dedup event+recipient+channel, SMTP delivered-before-crash possible duplicate documented, revoked membership stops send, payload без body.
- [ ] Запустить notification/schedule suites, подтвердить FAIL.
- [ ] Реализовать SMTP и Web Push/VAPID adapters, browser permission UX, schedules/versioning, independent worker pools, retry journal/DLQ.
- [ ] Получить PASS с fakeSMTP/push transport, проверить реальный тестовый email/push на staging без персональных данных.
- [ ] Commit `feat: add schedules and reliable operator notifications`.

### 09. Installer, upgrade, backup/restore для P0

**Files:** `apps/api/src/cli/setup.ts`, `apps/dashboard/src/features/setup/`, `deploy/compose/`, `scripts/{backup,restore,upgrade}.sh`, `tests/restore/p0.test.ts`, `docs/operations/{install,backup,upgrade}.md`.

**Interfaces:** `initializeOwner(setupToken,input): Promise<SetupResult>`; CLI `setup`, `backup`, `restore`, `upgrade` с documented exit codes0/1 и отказом незаметно перезаписать существующую БД.

- [ ] Tests: повтор setup запрещён, token expiring/one-use, без SMTP нет invite/reset UI, backup+restore проверяет messages/files checksums, migration failure не открывает readiness.
- [ ] Запустить `pnpm test:restore` и setup E2E, подтвердить FAIL.
- [ ] Реализовать wizard/CLI, secret generation, pinned Compose, upgrade lock+backup, документацию fresh VPS; сформировать data fixtures без secrets.
- [ ] Получить PASS и руками пройти install≤15 мин на чистом VPS профиле; записать фактические ресурсы/время. P0 acceptance с реальным диалогом.
- [ ] Commit `feat: deliver self-hosted alpha installation and recovery`.

## Этап D. ИИ

### 10. Provider adapters и денежный ledger

**Files:** `packages/domain/src/ports/ai-provider.ts`, `packages/domain/src/ai/{budget,credentials}.ts`, `packages/adapters/src/ai/{openai,ollama,fake}.ts`, `tests/integration/ai-budget.test.ts`, `tests/integration/ai-adapters.test.ts`.

**Interfaces:** AIProvider из spec§8; `reserveUsage(ctx,runId,estimate): Promise<Reservation>`; `settleUsage(ctx,runId,actual): Promise<void>`; `markUsageUnknown(ctx,runId): Promise<void>`.

- [ ] Tests IT-03/05: 20parallel reserves не превышают budget; duplicate settle один; timeout unknown не release; midnight не возвращает prepaid; Owner не освобождает platform unknown; finite vectors/dimensions; injected note не входит GenerateInput.
- [ ] Запустить ai-budget/ai-adapters suites с fake provider, подтвердить FAIL.
- [ ] Реализовать integer micros accounts+ledger, price snapshots, encrypted credentials, adapters с AbortSignal и redacted errors; models с неограниченной стоимостью исключить platform funding.
- [ ] Получить PASS; отдельный opt-in sandbox smoke OpenAI/Ollama после конфигурации владельцем; integration CI не требует платного API.
- [ ] Commit `feat: add AI adapters and bounded usage accounting`.

### 11. Knowledge, copilot, autopilot и eval

**Files:** `packages/domain/src/knowledge/{import,retrieval,publish}.ts`, `packages/domain/src/ai/{copilot,autopilot,fences}.ts`, `apps/worker/src/handlers/{knowledge,ai,ai-watchdog}.ts`, `apps/dashboard/src/features/{knowledge,ai}/`, `tests/integration/ai-lifecycle.test.ts`, `tests/ai/{dataset.jsonl,evaluate.ts}`.

**Interfaces:** `importSource(ctx,input): Promise<JobRef>`; `publishSource(ctx,sourceId,versionId): Promise<Source>`; `retrieve(ctx,siteId,question): Promise<RetrievedChunk[]>`; `createAIRun(ctx,input,meta): Promise<AIRun>`; `commitAIReply(ctx,runId,result): Promise<'published'|'discarded'|'handoff'>`.

- [ ] Tests: cross-tenant/site excluded доranking; failed update keeps prior version; modeldim switch atomic; draft never sends; takeover/delete/unpublish/newmessage all fence; queue delay входит 20s; scheduler watchdog работает при занятом inferencepool, active1+followup1 и 5calls/10min;2 сообщения/300ms upsert queued, terminal active wakes followup послеcrash; no source→handoff; дваclarifications→handoff; successfulAI сохраняет ai_active и удаляет watchdog своегоfence, позднийtimeout no-op, новыйfence не удаляется.
- [ ] Запустить `pnpm exec vitest run tests/integration/ai-lifecycle.test.ts`, подтвердить FAIL.
- [ ] Реализовать SSRF-safe imports, version publication, RRF top6, budgets, run state/watchdog, explicit draft send, source UI, site20question activation test и knowledge gaps draft.
- [ ] Получить PASS, затем `pnpm test:ai`:≥100EN/RU cases, thresholds spec§8; сохранить prompts/model/source versions и ручные labels; настоящий provider timeout проверить отдельно.
- [ ] Commit `feat: add grounded AI assistance and controlled autopilot`.

## Этап E. Публичные функции

### 12. Автоназначение, SLA, CSAT, reports и мини-правила

**Files:** `packages/domain/src/conversations/assignment.ts`, `packages/domain/src/reporting/{sla,metrics,csat}.ts`, `apps/worker/src/handlers/{assignment,sla}.ts`, `apps/dashboard/src/features/reports/`, `apps/widget/src/frame/engagement.ts`, `tests/integration/reporting.test.ts`.

**Interfaces:** `assignNext(ctx,conversationId): Promise<AssignmentResult>`; `scanSLACycles(now): Promise<void>`; `getReport(ctx,filters): Promise<Report>`; `submitCSAT(ctx,input): Promise<CSAT>`.

- [ ] Tests IT-14: capacity5 при конкурентных assignments;120business-seconds SLA,120 доescalation; bot/note не stop; closed_without_reply не попадает в answered percentile; CSAT scope и одна оценка на resolution_no, reopen допускает новую; invitation once/session/dismiss24h.
- [ ] Запустить reporting suite, подтвердить FAIL.
- [ ] Реализовать assignment fairness, durable SLA cycles, aggregate SQL definitions, CSV export, explicit AI resolved vs silent, consent-aware1rule/3buttons.
- [ ] Получить PASS при остановленной dashboard с controlled clock/DST; сравнить report с hand-calculated fixture, UI показывает sample size.
- [ ] Commit `feat: add service metrics and minimal automation`.

### 13. API/webhooks, Telegram, TOTP и управление

**Files:** `packages/domain/src/integrations/{tokens,webhooks,telegram}.ts`, `apps/api/src/routes/{integrations,administration}.ts`, `apps/dashboard/src/features/settings/`, `tests/integration/integrations.test.ts`, `docs/api/webhooks.md`.

**Interfaces:** `issueAPIToken(ctx,input): Promise<OnceVisibleToken>`; `signWebhook(event,secret,timestamp): SignedPayload`; `connectTelegram(ctx,code,chat): Promise<void>`; auth adapter TOTP routes из pinned library.

- [ ] Tests: scopes/revocation, raw HMAC timestamp, retry same event_id/newsignature, rotation24h dual-signature, issuer revoke ограничивает APItoken, DNS/redirect/IPv6SSRF, body opt-in excludes notes, Telegram expired/replayed code, required TOTP Owner/Admin SaaS, owner transfer acceptance/lastowner guard.
- [ ] Запустить integration suite, подтвердить FAIL.
- [ ] Реализовать audited admin screens, API scopes, signed outgoing webhook retry/DLQ, Telegram notifications, TOTP enrollment/recovery и owner transfer.
- [ ] Получить PASS, route registry/OpenAPI coverage и real sandbox webhook verification. Все runtime secrets redacted.
- [ ] Commit `feat: add integrations and public-release account controls`.

### 14. Privacy, retention и перенос данных

**Files:** `packages/domain/src/privacy/{deletion,retention,tombstones}.ts`, `packages/domain/src/portability/{export,import,manifest}.ts`, `apps/worker/src/handlers/{privacy,portability}.ts`, `tests/integration/privacy-portability.test.ts`, `tests/restore/tombstones.test.ts`.

**Interfaces:** `requestDeletion(ctx,subject): Promise<DeletionJob>`; `purgeSubject(job): Promise<void>`; `exportWorkspace(ctx,input): Promise<JobRef>`; `dryRunImport(ctx,archive): Promise<ImportValidation>`; `importWorkspace(ctx,input,meta): Promise<JobRef>`.

- [ ] Tests IT-09/10/13: barrier immediate, signed link revocation path, remove AI/cache/jobs, oldbackup replay tombstones, archive traversal/bomb rejected, interrupted import invisible/resumable, retry old deleted message не resurrect.
- [ ] Запустить privacy suite и restore tombstones, подтвердить FAIL.
- [ ] Реализовать deletion barrier+purge, independent tombstone storage, retention warning, streaming archives/checksums/idmaps/quota reservation/staging activation; export excludes secrets.
- [ ] Получить PASS, SaaS→selfhost→SaaS roundtrip сравнивает counts/FK/checksums; мигрированные visitor sessions отсутствуют по дизайну.
- [ ] Commit `feat: add data deletion and portable workspace archives`.

## Этап F. SaaS

### 15. Ограничения ресурсов бесплатного облака

**Files:** `packages/domain/src/quotas/{policy,admission,usage}.ts`, `apps/api/src/routes/usage.ts`, `apps/dashboard/src/features/usage/`, `tests/integration/cloud-quotas.test.ts`.

**Interfaces:** `admitConversation(tx,ctx,resourceId): Promise<Admission>`; `reserveStorage(tx,ctx,input): Promise<QuotaReservation>`; `getUsage(ctx): Promise<Usage>`. Политика Free задаётся доверенной конфигурацией сервера; self-hosted без лицензионных квот.

- [ ] Tests IT-12: boundary500 и concurrent501st; same create key onequota; existing grace7 дней/UTCrollover; Free fallback; atomic1site/2members/500MiB/50sources/8000chunks; import reservations; selfhost noquota.
- [ ] Запустить quota suite, подтвердить FAIL.
- [ ] Реализовать версионированную Free policy/atomic counters/reservations, usage UI и предупреждения80%/100%; клиент не переключает mode изSaaS вselfhost. Не удалять данные немедленно при административном уменьшении лимита:14дней предупреждения.
- [ ] Получить PASS. Не добавлять subscriptions, checkout, payment provider/fake adapter, денежный trial или продажу AI credits.
- [ ] Commit `feat: add free cloud resource limits`.

### 16. SaaS onboarding, domain proof и abuse limits

**Files:** `packages/domain/src/sites/{domains,onboarding}.ts`, `apps/api/src/plugins/rate-limit.ts`, `apps/dashboard/src/features/onboarding/`, `deploy/saas/`, `tests/integration/cloud-onboarding.test.ts`, `tests/e2e/cloud-onboarding.spec.ts`.

**Interfaces:** `createDomainChallenge(ctx,siteId,origin): Promise<Challenge>`; `verifyDomain(ctx,challengeId): Promise<Verification>`; `getWidgetConfig(publicKey,origin): Promise<PublicConfig>`.

- [ ] Tests: verified email доworkspaceactivation; proofDNS/file exactorigin; spoofed XFF не обходит rate limit;20msg/min burst5; unverifiedsite blocked; revoked domain/site blocks newbootstrap;1000creates/IP ограничены до списания quota, shared counters2API; AI без настроенного серверного профиля недоступен.
- [ ] Запустить onboarding suites, подтвердить FAIL.
- [ ] Реализовать Signup→workspace→site→proof→script→test; externalfallbackcontact на quota; rate limits shared между 2API, trusted proxy list, S3 и cloud config без localdisk assumption.
- [ ] Получить PASS; подтвердить region/provider configuration, domain TLS и workspaces isolation на staging.
- [ ] Commit `feat: add verified cloud onboarding and abuse controls`.

## Этап G. Приёмка и публичный выпуск

### 17. Полный release gate и документация

**Files:** `.github/workflows/{ci,release}.yml`, `tests/e2e/release.spec.ts`, `docs/operations/{monitoring,incident-response,release}.md`, `docs/acceptance/v1.md`, `README.md`.

**Interfaces:** stable image tag/version, documented env schema, migration compatibility contract; итоговая release matrix AC-01–20/IT-01–18 с artifact paths.

- [ ] Добавить release assertions: readiness приAI outage остаётся 200; worker/outbox lag alerts; удаление/backup recovery; mobile/browsermatrix; localAI generation+embedding без внешнего egress.
- [ ] Запустить targeted suite, исправить реальные FAIL, затем types/lint/build/integration/E2E и AIeval без подмены skipped результатом PASS.
- [ ] Повторить load gate после всех функций, restore PITR drill для целейRPO15 мин/RTO4 ч; сохранить evidence и параметры. Не обещать эти значения без измерения.
- [ ] Провести 5 пилотных сайтов, закрыть blockers, уточнить Free лимиты по расходам; подготовить LICENSE/NOTICE/SBOM и install/API/privacy/upgrade docs.
- [ ] Проверить выбранные hosting country, Privacy/Terms/subprocessors/support бесплатного SaaS. Внешние входные данные предоставляет владелец; без них публичный облачный запуск закрыт. Платёжный провайдер/юрисдикция оплаты и IT-08 отложены вместе с платной версией.
- [ ] Commit `docs: record verified v1 release acceptance`; tag/release/deploy только в рамках отдельной авторизации на публикацию.

## Зависимости и покрытие

```text
01 → 02 → 03 → 04 → 05 → 06 → 07 → 08 → 09 (P0)
                        04 → 10 → 11 (AI)
                   07 + 08 → 12 → 13 → 14
                    10 + 14 → 15 → 16 → 17 (public v1)
```

| Требования | Задачи |
| --- | --- |
| ProductAC01 install | 01,09 |
| AC02–07 messages/reconnect/isolation/notes | 02,04–07 |
| AC08–11 AI/budget/takeover | 10,11 |
| AC12 SLA | 08,12 |
| AC13–14 billing/quotas | 15,16 |
| AC15–16 browsers/identity | 05–07 |
| AC17–19 privacy/import/security | 02,06,07,11,13,14,16 |
| AC20 selfhost/localAI | 09–11,17 |
| IT01–02,06–07,11–12,15 | 02,04–07,14–16 |
| IT03–05 | 03,08,10,11 |
| IT08–10,13–14 | 08,12,14,15 |
| IT16–18 review regressions | 02–04,10–11,13,16 |

План не обещает календарный срок. Оценка 13–21 разработческих недель из продуктового документа остаётся грубой гипотезой до этапаA и пилота; сюда не включены юридическая подготовка и дальнейшая эксплуатация.
