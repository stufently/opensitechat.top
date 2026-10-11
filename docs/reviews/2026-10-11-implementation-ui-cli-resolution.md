# Ревью интерфейсов, CLI AI и идентификации

2026-10-11. AGY закончил [ревью UI/CLI](2026-10-11-implementation-ui-cli-agy.md) и [сфокусированную проверку AI fences](2026-10-11-implementation-ai-fences-agy.md). Grok закончил [проверку UTF-8 streaming](2026-10-11-implementation-utf8-grok.md). Большие пакеты Grok и два больших AI-пакета AGY завершились таймаутами с пустым ответом; exit0 AGY при print-timeout не считается завершённым ревью. Это частичное покрытие ревью, а не одобрение всей спецификации.

Исправлены подтверждённые замечания:

- Приватный черновик оператора после reload сохраняет body и visibility; старые текстовые черновики трактуются как private. Браузерный сценарий проверяет отсутствие заметки у посетителя.
- Native CLI credentials обновляются в выделенном постоянном профиле; flock сериализует обращения между процессами. Исходные личные credentials не переносятся автоматически. Проверены сохранение refresh и отказ BUSY при конкурентном обращении.
- Grok prompt передаётся приватным файлом600, вместо argv; реальный вызов с prompt-file прошёл. Вывод UTF-8 декодируется после объединения chunks, тест делит кириллицу посередине байтов.
- Widget проверяет точный origin/source, разрешённый parent origin и site key; CSP frame-ancestors формируется по подтверждённым origins. Email landing сохраняет собственный CSP, continuation iframe принимает сессию только от same-origin landing.
- AI повторно проверяет active site/workspace до сохранения и выдачи результата. Отключение сайта во время inference подтверждено RED→GREEN.

Не подтверждены: обязательный Idempotency-Key для sendMessage (контракт использует client_message_id; потерянный ACK+reload+retry дал ровно один эффект), утверждение что '*' успешно проходит строгий postMessage equality check, утверждение о коллизии conversation.deleted_at (такого столбца ещё нет). Связь run/site/conversation защищена составным FK; дополнительный обход этой связи не воспроизведён.

[Отдельное ревью идентификации](2026-10-11-implementation-identity-review.md) обнаружило перезапись общей identity другой вкладкой, replay nonce в последней секунде grace period, FK lock deadlock identify/reset и доступ cached-member к signing key после начала удаления workspace. Для исправлений добавлены regression tests; общий memberTx теперь проверяет active lifecycle. BroadcastChannel передаёт новую session, не создаёт anonymous replacement поверх общей identity. Nonce сохраняется дольше всех допустимых моментов проверки. Identify использует NO KEY UPDATE, совместимый с FK KEY SHARE.

Остались release gates: WebKit/blocked-storage matrix, SMTP с durable delivery, early load gate, autopilot и quality evaluation, SaaS/privacy/restore. CLI smoke — проверка отдельного адаптера, не доказательство качества всех ответов.
