# OpenSiteChat

Проект чата для сайта с ИИ, бесплатной самостоятельной установкой и облачной SaaS-версией. Международная аудитория, интерфейсы на английском и русском, поставка через Docker. Лицензия — Apache 2.0.

Сейчас приоритет — бесплатные self-hosted и облачная версии. Платные тарифы и платежи отложены до появления пользователей.

Работают бесплатные SaaS-лимиты, регистрация с подтверждением email, проверка домена и общие ограничения злоупотреблений между экземплярами API. [Приёмка Free](docs/acceptance/task15-free-quota-completion/report.md) и [приёмка регистрации](docs/acceptance/task16-free-saas/report.md) содержат команды, результаты и ограничения. Серверную авторизацию ИИ владелец настраивает отдельно; личные CLI-профили используются только для инженерной проверки.

Реализация идёт поэтапно. Уже работают API/worker, миграции, первоначальная настройка Owner, сессии и роли, изоляция workspace через FORCE RLS, сайты, команды диалогов, приватные заметки, transactional outbox и WebSocket cursors между экземплярами API. Также работают EN/RU-панель, iframe-виджет с восстановлением отправки после reload, изображения, контакты и подписанная идентификация посетителей, безопасное продолжение по email при настроенном SMTP, опубликованная база знаний и приватные ИИ-подсказки оператору через локальные Codex/Grok CLI. Реализованы расписания, настройки и журнал уведомлений, первоначальная установка, обновление с обязательным backup и восстановление локальных файлов. Добавлены резервирование и сверка использования ИИ, отдельные CLI-профили workspace для SaaS и учёт неизвестных вызовов без выдуманной цены токенов. Добавлены версии знаний, импорт страниц с ручной публикацией, перевод/переформулировка/сводка, управляемый автопилот с допуском по двадцати вопросам и передачей человеку, категории пробелов и инструмент оценки. Реализованы удаление данных, сроки хранения и проверка независимого журнала при восстановлении, а также сервисы экспорта, проверки ZIP-архивов и атомарного импорта. Перенос подключён к API, worker и EN/RU-интерфейсу, включая отмену и повторное применение удалений источника. Бесплатная SaaS-политика реализована. Итоговая локальная приёмка и подготовка артефактов релиза продолжаются.

Локальные проверки запускаются через `bash scripts/check-local.sh quick` или `bash scripts/check-local.sh full`. Полный набор включает PostgreSQL, три браузерных движка и настоящее S3-хранилище; нагрузка запускается отдельно. GitHub Actions временно выключен до завершения проекта; после включения автоматический CI проверяет типы, линтер и сборку, а тяжёлые проверки доступны только по ручному запросу.

Для разработки нужны Node24, pnpm и Docker: `pnpm install --frozen-lockfile`, `pnpm test:db`, `pnpm test`, `pnpm typecheck`, `pnpm build`. Integration tests используют отдельную локальную PostgreSQL на127.0.0.1:55437, а не production DB. Для запуска API/worker задайте переменные из `deploy/compose/.env.example`. Соберите фронтенд командой `pnpm build`; API раздаёт панель и `/widget/loader.js`. Временные операции package scripts используют `/var/tmp` с umask077. Браузерные сценарии: `pnpm exec playwright install chromium firefox webkit`, затем `pnpm test:e2e` в окружении с нужными browser libraries; подробнее [проверки браузеров](docs/acceptance/browser-checks.md).

- [Приватность и восстановление](docs/operations/privacy.md) — удаление и сроки хранения с независимым журналом; [проверки этого этапа](docs/acceptance/task14-privacy-checkpoint/report.md).
- [Архивы и перенос](docs/operations/workspace-archives.md) — текущие возможности и ограничения; [проверки экспорта](docs/acceptance/task14-archive-validation-checkpoint/report.md) и [ядра импорта](docs/acceptance/task14-import-core/report.md). Перенос между self-hosted установками проверен через API и три браузера; [результаты и границы](docs/acceptance/task14-portability-runtime/report.md), [настройка журнала](docs/operations/transfer-journal.md).

- [Подробная спецификация реализации](docs/superpowers/specs/2026-10-11-opensitechat-implementation.md) — схема БД, API/WS, транзакции, состояния, UI, jobs, ИИ, SaaS и приёмка.
- [Пошаговый план реализации](docs/superpowers/plans/2026-10-11-opensitechat-implementation.md) — 17 задач с файлами, интерфейсами, зависимостями и проверками.
- [Спецификация продукта и архитектуры](docs/superpowers/specs/2026-10-11-opensitechat-design.md) — границы первой версии, стек, сценарии, ИИ, SaaS, данные и критерии приёмки.
- [Ревью AGY и Claude](docs/reviews/2026-10-11-spec-review-resolution.md) — исходные замечания, принятые исправления и причины отклонённых предложений.
- [Ревью реализации](docs/reviews/2026-10-11-implementation-foundation-resolution.md) — проверенные замечания AGY и статус вызовов Grok.
- [Ревью UI/CLI/identity](docs/reviews/2026-10-11-implementation-ui-cli-resolution.md) — исправления AGY, Grok и отдельного ревью идентификации, границы проверок.
- [Настройка CLI AI](docs/acceptance/cli-ai-setup.md) — отдельные профили, серверные переменные, ограничения и реальные smoke checks.
- [Самостоятельная установка](docs/operations/install.md), [резервное копирование и восстановление](docs/operations/backup.md), [обновление](docs/operations/upgrade.md) — приватные каталоги, immutable Docker images и явное восстановление на новый экземпляр.
- [Учёт ИИ и SaaS CLI-профили](docs/operations/ai-accounting.md) — ограничения вызовов, неизвестные результаты, локальные корректировки Owner и границы денежного учёта.
- [Оценка ответов ИИ](docs/operations/ai-evaluation.md) — 100 EN/RU-вопросов, фактический прогон и ручные оценки, отдельный синтетический режим.
- [Приёмка знаний и ИИ](docs/acceptance/task11-knowledge-ai/report.md), [исправления по ревью](docs/reviews/2026-10-11-knowledge-ai-resolution.md).
- [Назначение, SLA и отчёты](docs/operations/service-metrics.md) — рабочие циклы, оценки закрытий, UTC-снимки и приглашения с согласия посетителя; [приёмка](docs/acceptance/task12-service-metrics/report.md), [исправления по ревью](docs/reviews/2026-10-12-service-metrics-resolution.md).
- [Знания и автопилот](docs/operations/knowledge-ai.md) — черновики и публикации, импорт страниц, приватные предложения, двадцать вопросов для допуска и передача оператору.
- [Docker-образы с Codex/Grok](docs/operations/local-cli-images.md) — отдельная сборка программ и отдельные профили авторизации приложения.
- [Нагрузочный стенд](tests/load/README.md) — `pnpm test:load smoke` и `pnpm test:load full`, изолированные 4CPU/8GiB, исходники и raw metrics с контрольными суммами. Ранний [30-минутный transport/domain gate](docs/acceptance/load-gate-2026-10-11-full-a5ba2e1/report.md) пройден; gate полного релиза остаётся отдельной проверкой.
- [Первый нагрузочный результат](docs/acceptance/load-gate-2026-10-11-baseline/report.md) — сохранённый FAIL и отдельный пересчёт задержки от запланированного времени отправки; [исправления методики](docs/reviews/2026-10-11-load-gate-methodology.md).
- [Выбор локальных CLI для ИИ](docs/adr/0001-local-cli-ai.md) — уточнение владельца, границы доступа и отличия от offline-модели.
- [Исследование конкурентов](docs/research/2026-10-11-competitors.md) — девять решений, условия бесплатности, тарифы, полезные функции и выводы для OpenSiteChat.
- [Стеки конкурентов и выбор технологий](docs/research/2026-10-11-competitor-stacks.md) — подтверждённые зависимости и архитектуры, даты источников и обоснование нашего стека.

Выбранный стек: TypeScript, React + Vite, Preact для виджета, Fastify, PostgreSQL, Drizzle, pg-boss, Better Auth и Docker Compose. Поиск знаний использует PostgreSQL full-text search; pgvector подготовлен для отдельного embedding adapter согласно ADR 0001.

Подтверждённые решения и проектные гипотезы явно разделены в спецификации. Цены конкурентов проверены 11 октября 2026 года и могут изменяться.
