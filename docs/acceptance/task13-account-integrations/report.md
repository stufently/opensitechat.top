# Приёмка этапа13: аккаунт и интеграции

Исходная база `71f4dbe08e6bccada336a3393df16a446cabd8de`; проверки12октября2026. [Инвентарь58изменённых исходников и тестов](source-manifest.json), SHA256 `9d8f5391bd63152e04146eb079696c44093ea54cb2791ac6bb9104687b7834d4` для окончательных проверок. Документация исключена из собственного инвентаря. Дополнительно заморожены317общих входных файлов; изменения во время общих проверок запрещены. Общие проверки этапа13 завершены; публичный выпуск остаётся отдельной приёмкой.

## Проверяемое поведение

- Виджет ждёт первоначального восстановления перед Send, сохраняет набранный текст и не принимает запоздавшие cursor/history/receipts старой сессии. Общая браузерная fixture освобождает прежние назначения без изменения производственной вместимости.
- API tokens выдаются один раз, хранятся как HMAC и работают только на25явных method/path со scopes; смешивание с Owner cookie не расширяет права. Отзыв и понижение роли issuer учитываются немедленно.
- Пять схем outgoing webhooks, публичный каталог OpenAPI, HTTPS/public-IP/DNS pinning, повторная авторизация после DNS перед физической отправкой, шесть попыток, dead journal/manual UUID retry, шифрованный секрет и двойная подпись24часа.
- TOTP и одноразовые recovery codes через Better Auth. SaaS Owner/Admin подтверждает актуальный фактор текущей сессией; общие10попыток/10минут между methods/instances. URI/recovery/disable защищены от конкурентной замены фактора.
- Одноразовый60-секундный visitor WebSocket ticket, точный Origin, запрет URL credentials до upgrade, общий предел10подключений между API и50подписок участника. Claim и renew используют одну scope lock.
- Передача Owner существующему участнику с паролем, token24часа и атомарным изменением ролей; SaaS Agent подтверждает TOTP до принятия. Backup verifier проверяет credential актуального Owner того же installation workspace.
- Telegram — дополнительные уведомления: личное подключение участника, групповое Admin/Owner, одноразовый код10минут и отдельный trusted callback secret. Safe list не раскрывает chat IDs; worker дожидается своих DB callbacks при stop.
- EN/RU Security, Integrations, Ownership и Telegram UI. Одноразовые секреты не попадают в query cache/browser storage, password form очищается после отправки, bodyless DELETE работает.

## Общие проверки

`pnpm test`: **629/629PASS,89/89файла**,458.77s; начало2026-10-12 04:57:54UTC, exit0. После этого изменились три файла UI/e2e fixture, поэтому этот исторический результат относится к зафиксированному unit-набору до браузерных исправлений. Предыдущий набор625/626PASS,444.90s сохранил фактический единственный FAIL: percent-encoded self-hosted signup отвечал400вместо403. Он исправлен без изменения остальных canonical auth guards.

Первая полная браузерная матрица: **116/120PASS,4FAIL**,521.03s, exit1; начало2026-10-12 05:06:04UTC. Все четыре FAIL — EN/RU сценарий webhook DLQ в Firefox/WebKit: после успешного fixture POST отсутствует строка dead. Chromium EN/RU прошли. Fixture выполняла один production tick с двумя claims и принимала любой dead event. Исправлено ожидание строго новой conversation+endpoint доставки несколькими ограниченными проходами, без изменения production fairness; EN/RU/project/repeatEachIndex разделяют имена, точная строка выбирается по уже публичному delivery ID. Повторный целевой набор **18/18PASS**,87.13s, ранее6/18PASS и12FAILиз-за совпадения имён. Второй полный120набор снова **116/120PASS,4FAIL**,550.452s: строгое fixture ожидание возвращаетHTTP500после10s.18повторений без остального набора не доказывают достаточность этой подготовки; продолжается диагностика общей очереди. После629unit изменились только эти три UI/e2e файла; backend/domain/migrations сохранили прежние хеши.

После настоящего DELETE endpoint и ожидания ответа API целевой набор Integrations + history дал **9/9 PASS**,42.7s. Третий полный браузерный прогон: **119/120 PASS,1 FAIL**,501.053s, начало2026-10-12 06:14:28.525UTC. Все Integrations прошли. Firefox `a queued typing callback cannot use a conversation cleared by reset` получил HTTP500 на `/widget/reset`; PostgreSQL подтвердил deadlock между visitor lock и site FK lock. Все56и317хешей оставались неизменными во время этого прогона. Grok написал исправление общего parent-lock guard и тест реального reset + member receipts. На старом коде тест воспроизвёл40P01, после исправления прошёл; исторический FAIL сохраняется в отчёте.

Окончательные проверки после исправления Grok: `pnpm test` — **630/630 PASS, 89/89 файлов**, 503.40s; начало2026-10-12 06:36:03UTC, exit0. Полная браузерная матрица — **120/120 PASS**, 505.072s; начало2026-10-12 06:45:09.801UTC, exit0, skipped0/flaky0. Все58исходников и317входных файлов сохранили хеши во время этих проверок. README обновлён после проверки как документация.

`pnpm typecheck`, `pnpm lint`, `pnpm build`, `git diff --check`: exit0 на окончательном коде. Линтер без ошибок; информационные замечания не блокируют проверку. Widget gzip9: loader1877bytes, iframe JS14859bytes, CSS1545bytes; бюджеты соблюдены.

Составные целевые проверки: bootstrap42browserPASS; Security/Integrations18browserPASS; Ownership/Telegram6browserPASS24.7s. Tokens/webhooks60testsPASS22.23s, включая35actualPG и19network; администрация34testsPASS23.08s с историческими auth/factor guards. Последняя WS-серия9/3PASS17.60s включает новые7cases и исторические transport/snapshots. Корневые HTTP administration5/5PASS7.85s проверяют реальные password/TOTP/role changes и trusted Telegram callback. Семь raw-body HMAC receiver checks прошли. Эти результаты относятся к своим зафиксированным наборам.

Изначальные и прерванные FAIL не объявляются PASS: retired-session race, accessible select label, bodyless DELETE, quota-renew race и незавершённые Telegram callbacks были воспроизведены до исправлений. Устаревшая контрольная сумма никогда не выпущенной0038 в собственной test base исправлена пересозданием только этого disposable DB при нуле подключений; checksum в БД не подделывался. Выпущенные001–036не менялись.

## Ревью и границы

[Замечания и исправления](../../reviews/2026-10-12-account-integrations-resolution.md), [настройка аккаунта и интеграций](../../operations/account-integrations.md), [API/webhook guide](../../api/webhooks.md). Каждый самостоятельный набор получил отдельные scoped заключения по требованиям и качеству, включая исправления timestamp/fence/issuer-role/worker-drain и backup-anchor. Последний lock-order delta получил непустое ограниченное одобрение AGY за107.16s; оговорка — сериализация записей посетителей одного сайта и запрет будущего обратного порядка parent locks. Два предшествующих empty AGY print-timeout остаются NOT PASS.

Настоящий Codex обнаружил гонку renew/admission; контролируемый PostgreSQL RED→GREEN и повторный ограниченный Codex review подтвердили исправление. Настоящий AGY с разрешённым существующим review-профилем вернул за38.98s заключение без конкретного дефекта в одном предоставленном realtime-credentials модуле. Это не whole-project audit. Grok60/90sбез заключения остаётся **NOT PASS**; новые реальные делегированные разборы и текущие ограниченные заключения описаны в [журнале делегирования](../../reviews/2026-10-12-grok-delegation.md). первоначальный AGY без доступа к авторизации и его50sprint-timeout также не считаются завершёнными ревью.

Личные профили используются только для проверки кода. Постоянную серверную авторизацию Codex/Grok для ответов в чате владелец настроит позже; до неё ИИ выключен, человеческий чат доступен. Fake adapters и управляемые часы не доказывают реальную Telegram/SMTP/push/webhook delivery, качество модели, production SLA или новый load gate.

Следующие этапы: privacy/retention/portable archives, Free quotas и onboarding, итоговые проверяемые release gates. По уточнению владельца платная версия, subscriptions/checkout/prepaid AI и выбор юрисдикции оплаты отложены до пользователей. Публичный выпуск, реальные модели/доставка, PITR и пять пилотов не объявляются принятыми.

Все новые временные операции используют TMPDIR=/var/tmp и приватные каталоги. Нужные старые `/tmp` files/sockets, чужие процессы и монтирование не менялись.
