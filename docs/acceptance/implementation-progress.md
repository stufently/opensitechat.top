# Реализация: проверенные этапы

Обновлено 2026-10-11. Основной план содержит17 задач; этот документ фиксирует выполненные проверки и не заменяет release acceptance.

Bootstrap: Node24/pnpm workspace, API/worker bundle, PostgreSQL17/pgvector migration lifecycle, schema checksum readiness, Docker Compose config. Commit `d701984`.

Основа доступа и диалогов: Better Auth1.7.7/Drizzle, Owner setup, роли/memberships/invitations, sites/settings/audit; tenant runtime NOSUPERUSER/NOBYPASSRLS; transaction-local tenant context; first message, UUID idempotency, optimistic versions, one-active conversation, staff/private and visitor/public cursors. Transactional outbox/pg-boss с fenced acknowledgement и deduplicated consumption. WebSocket использует credentials в первом пакете, без токенов в URL, metadata NOTIFY и batched heads catch-up.

Фактически выполнено: `pnpm test` —18 проверок в12 файлах, `pnpm typecheck`, `pnpm lint`, `pnpm build`. Integration tests работают с настоящим PostgreSQL и runtime roles. WebSocket test использует два API instances, не mock transport.

AGY выполнил ревью основы и команд; принятые замечания и непроверенные утверждения разобраны в [журнале ревью](../reviews/2026-10-11-implementation-foundation-resolution.md). Full-package Grok calls timed out; меньший review пакет проверяется отдельно. Успешный короткий CLI probe не считается ревью кода.

Остаются обязательными: UI/widget и browser checks, identity/files/notifications/restore, ранний30-minute benchmark, CLI AI/knowledge/evaluation, reporting/integrations/privacy/portability, SaaS billing/onboarding, полный release gate. pg-boss принят для прототипа; производственная пригодность ещё не подтверждена benchmark.

Оплата/публичный paid launch требуют выбранной владельцем юрисдикции и доступного payment provider. Отсутствие этих данных не мешает выполнять остальные задачи; нельзя объявлять mock payment adapter production checkout.
