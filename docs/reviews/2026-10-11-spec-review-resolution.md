# OpenSiteChat: ревью AGY и Claude и принятые исправления

11 октября 2026 года. Объект ревью — [подробная спецификация реализации](../superpowers/specs/2026-10-11-opensitechat-implementation.md), до написания приложения. Ревью запрошено пользователем. Передан текст спеки без credentials, переписки клиентов и исходников чужих проектов.

## Как выполнено

Два независимых вызова доступных CLI в режиме анализа:

- AGY: `--mode plan --model gemini-3.1-pro-high --print`; явно запрещены изменения и вызовы других агентов.
- Claude: `-p --permission-mode plan --tools '' --disable-slash-commands --output-format json`; ответ содержит модель `claude-opus-5-5[1m]` в `modelUsage`.

Это фактические запуски внешних CLI, а не имитация двух ролей одним ответом. Модели не редактировали проект; исправления внесены Codex после проверки. Исходные ответы сохранены: [AGY, проход 1](2026-10-11-agy-round1.md), [Claude, проход 1](2026-10-11-claude-round1.md). Оба процесса завершились с exit0; Claude вернул success/is_error=false. Содержимое исходных отзывов сохраняет мнение ревьюера, включая неточные замечания.

Первый проход нашёл совпадающие пробелы в идемпотентности create conversation, порядке блокировок, файловом доступе и восстановлении realtime. После исправлений тот же полный документ передан обоим на повторную проверку. План реализации создан отдельно и синхронизирован Codex с исправленными контрактами; внешним ревьюерам передавалась именно спецификация, не план.

## Claude: решения по первому проходу

| № | Замечание | Решение и место |
| --- | --- | --- |
| C01 | Глобальные scans не стыкуются с FORCE RLS | Принято: scheduler_due/outbox_index/realtime_heads без body, узкие helpers и отдельные runtime права, §3.3 |
| C02 | Pooled RLS context может пережить запрос | Принято: BEGIN + set_config(...,true), query только через TenantTx, тест reuse после commit/rollback, §3.3 |
| C03 | Нет таблицы общих idempotency keys | Принято: command_idempotency с tenant/actor/command scope, result_ref; first_message.client_message_id, §3.2/5.2 |
| C04 | Lock order не покрывает membership/budget | Принято: membership до conversation, optimistic reread, AI settlement отдельной transaction с durable intent, §2.3/8.4 |
| C05 | Owner освобождает неизвестный platform расход | Риск принят, предложенное автосписание верхней оценки отклонено; tenant Owner не освобождает platform reserve, platform finance review/alert/capability usageLookup, §8.5 |
| C06 | Anonymous create исчерпывает Free quota | Принято: один активный диалог visitor/site, общие IP/site/visitor limits, отказ доquota, abuse trial policy и тест 1000 созданий, §4.2/9.1.1 |
| C07 | Не определён pre-tenant lookup auth | Принято: явный список ограниченных lookup-проекций и consume one-time tokens, §3.3 |
| C08 | Не определена публичность событий | Принято: allowlist type/payload, member-only default и public cursor, §5.4 |
| C09 | Частые сообщения создают оплаченные discarded runs | Принято:1inflight+1coalesced follow-up,5generation/10min/conversation, затем handoff, §8.4 |
| C10 | High-water query на каждый socket | Принято: batches≤500 уникальных IDs на instance, metadata projection, query metrics, §5.4 |
| C11 | Новый webhook secret ломает старого получателя | Принято: dual signatures24h и тест обоих secrets, §10 |
| C12 | Неполная billing state machine | Принято: recovery, checkout expiry, resume cancellation, provider snapshot conflict/fence, §9.2 |
| C13 | SLA cycles и reply в resolved неоднозначны | Принято: точные триггеры циклов и определение метрики, human reply reopens без нового SLA, §4.1/10 |
| C14 | Нет scopes/event payload contracts | Принято: ограниченные API scopes, issuer permission intersection, webhook schema catalog/include_body, §10 |
| C15 | Presigned URLs нарушают deletion barrier | Принято: authenticated proxy для всех вложений и export; active stream cancellation, без обещания отзыва уже полученных байтов, §7/11 |

Дополнительные противоречия Claude: dialog reservation не имеет TTL; admission_until связан с exhaustion epoch; authz cache только reads/fanout; partial UNIQUE(ai_run_id) только sender_kind=ai; outbox dedupe_key/notBefore описаны. Все внесены в §3/8/9.

## AGY: решения по первому проходу

| № | Замечание | Решение и место |
| --- | --- | --- |
| A01 | У subscription нет workspace_id | В исходном §3.1 общие tenant columns уже наследовались, поэтому диагноз blocker не принят. Добавлено явное пояснение и UNIQUE(workspace_id) для текущей subscription, §3.1/3.2 |
| A02 | Assignment/reply deadlock | Принято совместно с C04, §2.3 |
| A03 | Нет общей idempotency table | Принято; предложенную DDL с nullable tenant/global key/raw response не копировали: scope+result_ref сохраняют isolation/privacy, §3.2 |
| A04 | AI commit/settle deadlock | Принято совместно с C04; settlement отдельно, reserve удерживается до подтверждения, §8.4 |
| A05 | State events создают gaps при чтении messages | Принято: /events для полной timeline, /messages только scrollback, единый выделенный event number, §5.2/5.4 |
| A06 | У дочерних таблиц нет workspace/site columns | Исходные общие колонки уже обязательны, подзапросная RLS не предлагалась. Уточнено наследование физических колонок и FK, §3.1 |
| A07 | Нет первого client_message_id в create body | Принято: first_message объект со своим ключом, header — command create, §5.2/5.3 |
| A08 | Нет download routes/StoragePort mismatch | Принято: content endpoints, единый streaming proxy/StoragePort.open, §5.2/7 |
| A09 | Realtime polling и event-ID lookup дают лишние запросы | Принято: hint содержит workspace/conversation/event IDs, batch high-water. Проверку только «неактивных» соединений отклонили: потеря NOTIFY возможна при живом socket, §2.2/5.4 |
| A10 | CSAT не допускает оценку повторного решения | Принято с уточнением: resolution_no, а не SLA cycle_no, поскольку один resolution может содержать несколько циклов ожидания, §3.2/4.1/10 |
| A11 | Не определён watchdog worker/index | Принято: отдельный 1s loop по indexed scheduler_due с reserved capacity и fenced deadline; не pg-boss минутный cron. Delayed task в общей занятой inference queue не принят, §3.3/7.1/8.4 |
| A12 | Send до ready attachment | Принято: disabled UI,409 ATTACHMENT_NOT_READY/retry_after_ms,422 rejected, §7 |
| A13 | Actor не включает API token | Принято: отдельный kind api_token с issuer membership/scopes, аудит и permission intersection, §2.2/10 |
| A14 | Нельзя записать hash в UUID dedup column | Принято: отдельная deleted_command_keys bytea, delete исходной записи, §3.2 |
| A15 | Dashboard WS Origin явно не проверен | Принято как усиление: точный Origin на HTTP Upgrade, reject null/missing, отдельно от CORS, §5.4 |

Дополнительные противоречия AGY: site_id обязателен в knowledge create/filter; добавлен operator message scrollback endpoint и связь message_ref в events; Owner имеет downgrade-selection endpoint; queued AI run создаётся в message transaction до enqueue, worker получает готовый run_id. Внесены в §5/8.

## Повторный проход

[Claude, проход 2](2026-10-11-claude-round2.md) прямо подтвердил закрытие замечаний первого прохода. Найденные затем уточнения внесены:

| Замечание | Исправление |
| --- | --- |
| Два сообщения до начала первого AI call конфликтуют с queued UNIQUE | UPSERT queued при каждом сообщении, включая debounce; terminal active run атомарно ставит follow-up wake-up, spec§8.4 |
| Reopen старого диалога при уже активном другом нарушает UNIQUE | Все reopen-пути под visitor lock возвращают 409 без side effects; constraint преобразуется в domain error, §4.2 |
| Reopen после quota exhaustion обходит admission |429 доinsert для closed dialog, даже если≤7 суток; upgrade/rollover снимают ограничение, §4.2 |
| Lock discovery описан только для memberships | Общее discovery→ordered locks→revalidation для visitor/budget/source, §2.3 |
| Не названа роль API head-poller | Отдельная realtime_reader с SELECT только metadata projection, §3.3 |
| Недостижимая billing строка past_due с оплаченной отменой | Строка cancel-scheduled относится только кactive, §9.2 |

[AGY, проход 2](2026-10-11-agy-round2.md) также подтвердил закрытие первого набора замечаний. Его пункты 1–3 совпали с Claude: active-conversation reopen и queued follow-up/debounce; исправлены совместно. Дополнительные пункты:

| Замечание | Исправление |
| --- | --- |
| После successful AI reply старый watchdog создаёт ложный handoff | Reply transaction ставит run=completed, last_ai_answered_trigger_seq и удаляет due row только своего fence; watchdog повторно проверяет published run/trigger, §4.1/8.4 |
| Member не может отметить private note прочитанной | Member read/delivery seq и public projection раздельны; unread count определён по message/note, §3.2/5.2/5.4 |
| past_due recovery ошибочно предполагает suspended ресурсы | В 7d grace ресурсы активны; recovery только отменяет grace/downgrade. Восстановление послеFree остаётся отдельным upgrade-сценарием, §9.2 |

Оба повторных CLI-процесса завершились exit0; Claude — success/is_error=false. Замечания второго прохода внесены в финальную v1.2 и связанные план/продуктовые требования, затем проверены Codex. Третьего независимого прохода по v1.2 не было: нельзя трактовать два подтверждения исправлений первого прохода как безусловное одобрение каждого последующего изменения. Незакрытых замечаний по проведённым двум проходам не оставлено; отклонённые технические предложения и основания перечислены выше.

## Проверка документов и ограничения

Код приложения не создан. Проверены 11 Markdown-документов: относительные ссылки разрешаются, таблицы и code fences согласованы; сохранены 20 AC, добавлены 18 IT и 17 задач с интерфейсами. Четыре CLI-запуска ревью завершились успешно. Проверка документации включает относительные ссылки, таблицы, code fences, номера задач/критериев, согласованность основных интерфейсов и `git diff --check`. Тестовые команды и AC/IT описывают будущую приёмку; успешное ревью документов не означает работающую RLS, доставку, оплату или достигнутую производительность.

Решения владельца перед production остаются прежними: страна юрлица и payment provider, hosting region, подтверждённые планы/лимиты, модели послеeval, юридические документы и поддержка. Эти зависимости не маскируются fake adapter.
