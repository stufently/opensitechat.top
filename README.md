# OpenSiteChat

Проект чата для сайта с ИИ, бесплатной самостоятельной установкой и облачной SaaS-версией. Международная аудитория, интерфейсы на английском и русском, поставка через Docker. Выбранная лицензия будущего продукта — Apache 2.0.

Реализация идёт поэтапно. Уже работают API/worker, миграции, первоначальная настройка Owner, сессии и роли, изоляция workspace через FORCE RLS, сайты, команды диалогов, приватные заметки, transactional outbox и WebSocket cursors между экземплярами API. Панель, виджет, ИИ и SaaS приёмка ещё в работе; это не публичная v1.

Для разработки нужны Node24, pnpm и Docker: `pnpm install --frozen-lockfile`, `pnpm test:db`, `pnpm test`, `pnpm typecheck`, `pnpm build`. Integration tests используют отдельную локальную PostgreSQL на127.0.0.1:55437, а не production DB. Для запуска API/worker задайте переменные из `deploy/compose/.env.example`.

- [Подробная спецификация реализации](docs/superpowers/specs/2026-10-11-opensitechat-implementation.md) — схема БД, API/WS, транзакции, состояния, UI, jobs, ИИ, SaaS и приёмка.
- [Пошаговый план реализации](docs/superpowers/plans/2026-10-11-opensitechat-implementation.md) — 17 задач с файлами, интерфейсами, зависимостями и проверками.
- [Спецификация продукта и архитектуры](docs/superpowers/specs/2026-10-11-opensitechat-design.md) — границы первой версии, стек, сценарии, ИИ, SaaS, данные и критерии приёмки.
- [Ревью AGY и Claude](docs/reviews/2026-10-11-spec-review-resolution.md) — исходные замечания, принятые исправления и причины отклонённых предложений.
- [Ревью реализации](docs/reviews/2026-10-11-implementation-foundation-resolution.md) — проверенные замечания AGY и статус вызовов Grok.
- [Выбор локальных CLI для ИИ](docs/adr/0001-local-cli-ai.md) — уточнение владельца, границы доступа и отличия от offline-модели.
- [Исследование конкурентов](docs/research/2026-10-11-competitors.md) — девять решений, условия бесплатности, тарифы, полезные функции и выводы для OpenSiteChat.
- [Стеки конкурентов и выбор технологий](docs/research/2026-10-11-competitor-stacks.md) — подтверждённые зависимости и архитектуры, даты источников и обоснование нашего стека.

Выбранный стек: TypeScript, React + Vite, Preact для виджета, Fastify, PostgreSQL + pgvector, Drizzle, pg-boss, Better Auth и Docker Compose.

Подтверждённые решения и проектные гипотезы явно разделены в спецификации. Цены конкурентов проверены 11 октября 2026 года и могут изменяться.
