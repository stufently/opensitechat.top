# Ревью основы реализации

Дата: 2026-10-11. Проверен исходный код bootstrap/auth/RLS/conversation commands/outbox. Это промежуточное ревью, не приёмка всей v1.

AGY (`gemini-3.1-pro-high`) завершил два read-only прохода. Grok на полном пакете дважды не вернул ответ за 600 секунд; эти попытки не считаются успешным ревью. Короткий probe Grok (`grok-4.7-build-fast`, tools disabled) ответил `OK`; проверка меньшего пакета выполняется отдельно.

| Замечание AGY | Решение и доказательство |
| --- | --- |
| Preexisting runtime role может сохранить BYPASSRLS | Принято: migrate нормализует NOSUPERUSER/NOBYPASSRLS/NOCREATEDB/NOCREATEROLE/NOREPLICATION. Реальный тест сначала воспроизвёл сохранение привилегии, затем прошёл. |
| Токены в URL логов | Принято: сериализатор исключает query, headers и body; Better Auth logging disabled. Проверка безопасного request projection прошла. |
| `escapeLiteral` якобы не экспортируется из pg | Не подтверждено: native Node24 ESM import из установленного pg8.23.1 работает. Самодельный SQL escaping не добавлялся. |
| esbuild якобы оставляет dynamic import config за пределами dist | Не подтверждено: проверен dist/migrate.mjs, config встроен в bundle. |
| Docker требует отсутствующие child package manifests | Не подтверждено: текущий workspace имеет один root manifest и один importer в lockfile; modules собираются из root. |
| Проверка readiness зависит от collation сортировки SQL | Устранено: сравнение именованных version/checksum через Map; checksum corruption действительно даёт ready=false. |
| trustProxy false за Caddy | PUBLIC_URL задаёт URL/cookie policy. До IP rate limiting требуется явная конфигурация доверенных прокси; безусловное доверие XFF не добавлено. |
| trailing slash signup bypass | Создание аккаунта не воспроизведено: Better Auth1.7.7 отвечал404. Добавлена нормализация пути и одинаковый403 для encoded/trailing variants. |
| Приватная заметка переоткрывает resolved и нарушает one-active | Принято: тест воспроизвёл unique violation. Приватная заметка сохраняет статус; public reply проверяет active conflict и для staff. |
| Blocked visitor остаётся доступен через auth view | Принято: миграция исключает blocked, assertVisitor отказывает до продления TTL; тест воспроизвёл ошибку и прошёл после исправления. |
| Неверный site origin приводит к500 | Принято: parse errors превращаются в422; реальный HTTP regression test. |
| Многобайтовый setup token вызывает RangeError | Принято: constant-time comparison выполняется после проверки байтовых длин; тест500→403. |
| Idempotency key произвольная строка вызывает500 | Контракт требует UUID. HTTP handler валидирует Idempotency-Key до DB query; текстовый тип вместо UUID не нужен. |
| RLS отсутствует на realtime_heads | Предусмотренное исключение спеки: таблица содержит только ID/cursors, read-only роль не может читать tenant payload. HTTP/WS проверяют membership/visitor access перед использованием head. |
| ACK очереди нужно фиксировать до enqueue | Рекомендация отклонена: crash между ACK и enqueue потеряет работу. Очередь at-least-once; transactional event_consumptions предотвращает повтор domain effect. Fenced ACK держит metadata lock до canonical commit. Отсутствующий canonical event теперь завершает orphan index с проверкой fence. |

Проверены настоящий PostgreSQL17, FORCE RLS через runtime roles, очистка tenant context на pooled connection, повторные/concurrent commands, private/public cursor separation и WebSocket hint между двумя экземплярами API. Внешние уведомления, AI quality, restore/load/SaaS release gates этим набором не покрываются.
