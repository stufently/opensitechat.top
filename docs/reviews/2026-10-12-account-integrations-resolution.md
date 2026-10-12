# Task13: интеграции и безопасность аккаунта

Этап включает API tokens, webhooks, Telegram, передачу владельца, TOTP и одноразовые WebSocket credentials. Независимые проверки требований и качества выполнялись на замороженных наборах исходников; итоговые общие проверки публикуются отдельно в протоколе приёмки.

## Восстановление виджета

Перенесённая из Task12 гонка воспроизведена настоящим удержанным ответом recent history. Отправка теперь ждёт первоначального восстановления, набранный текст сохраняется. Владение catch-up привязано к посетителю и диалогу: завершение запроса старой сессии не меняет новый cursor и не блокирует готовность новой сессии. Общий disposable Owner в браузерном стенде канонически освобождает прежние назначения; производственная вместимость пять сохранена.

## API и webhooks

API token допускается только на точном списке 25 сочетаний метода и пути. Любой Authorization выбирает отдельную token identity; Owner cookie не расширяет её полномочия. Административные, auth, setup, WebSocket и будущие privacy/billing routes закрыты для этих tokens. Проверяется актуальная роль выдавшего токен пользователя, включая понижение роли.

Независимое ревью обнаружило и исправило:

- Выбор отдельно существующих endpoint и event мог занять лимит 100 строк несовместимыми парами. Выбор теперь ограничен точными подходящими парами.
- Повторная асинхронная DNS-проверка оставляла окно между проверкой privacy и физическим HTTPS-запросом. Обязательный `preSend` повторно проверяет актуальные fences после DNS непосредственно перед отправкой.
- Закрытый рабочий план использовал другой префикс заголовков и неполные event envelopes. Применены опубликованные `X-OSC-Event-Id`, `X-OSC-Timestamp`, `X-OSC-Signature` и полные схемы пяти событий.
- Сто неподходящих workspace могли задерживать подходящий 101-й. Discovery и материализация теперь используют согласованные предикаты.
- Преобразование PostgreSQL timestamp в JavaScript Date теряло микросекунды и исключало допустимый endpoint. Сравнение выполняется по каноническому событию непосредственно в PostgreSQL.

Все эти пути получили реальные регрессии, включая DNS/физическую отправку, 101 workspace и timestamp в пределах одной миллисекунды. Подпись проверена на исходных байтах: текущий и предыдущий секреты, изменённый JSON, неверный секрет и окно replay ±5 минут. Пример получателя: [webhook guide](../api/webhooks.md).

## TOTP и WebSocket

Для SaaS Owner/Admin требуется доказательство проверки актуального фактора именно текущей сессией. Оно не выводится из общего `twoFactorEnabled`, пароля или trusted device. Реально выбранный Better Auth фактор связывается с fingerprint, а доказательство создаётся через поддерживаемое получение сессии после применения response cookies. Попытки TOTP и recovery code делят атомарный лимит 10 за 10 минут на пользователя между экземплярами API.

Проверки фактора сериализованы выделенным пулом advisory locks. Это закрывает замену секрета между guard и ответом с URI/recovery codes. Повышение роли после захвата actor не увеличивает права уже начатой команды; понижение учитывается немедленно.

Настоящий Codex CLI выявил гонку общей квоты WebSocket: незакоммиченный renew позволял принять одиннадцатое подключение. Она воспроизведена управляемым PostgreSQL-тестом и исправлена общей блокировкой claim/renew. Повторное ограниченное ревью Codex не нашло дополнительного дефекта в предоставленных исходниках. Одноразовый ticket привязан к Origin и живому visitor context; многократное использование между двумя API даёт единственное успешное подключение. Недопустимый Origin и query credentials отклоняются до HTTP upgrade. Для участника проверены лимит 50 подписок и отказ на чужой visitor.

## Передача владельца и Telegram

Передача требует действующего участника, одноразового токена, повторной проверки пароля и актуальной авторизации. SaaS-получатель с ролью Agent также подтверждает TOTP до получения Owner. Принятие атомарно меняет обе роли; timestamp barriers сравниваются без потери микросекунд. Tenant role не может переписать immutable authority columns.

Проверка совместно с backup выявила зависимость от первоначального Owner: после передачи его роль меняется на Admin, и прежний verifier отклонял корректную установку. `installation.owner_id` остаётся маркером завершённой первоначальной настройки; проверка восстановления теперь требует password credential действующего активного Owner именно workspace этой установки. Реальные setup→transfer→verify прошли; отсутствие маркера, workspace, Owner или password, другой provider и Owner чужого workspace остаются отказами.

Личное Telegram-подключение принадлежит участнику; групповое создаёт Admin/Owner. Короткий одноразовый код принимает только фиксированный callback с отдельным secret header. Идентификатор чата хранится зашифрованным, не возвращается в safe list. Проверены неверный тип чата без расходования кода, replay, отсутствие конфигурации и попытки удалить чужое личное подключение.

Ревью обнаружило незавершённые DB callbacks в Telegram `preSend`: worker мог закончить stop раньше проверки. Реальные контролируемые тесты подтвердили это. Все проверки теперь регистрируются синхронно, closing/abort запрещает новые callbacks, stop дожидается уже начатых запросов. Старые notification deadline/lifecycle проверки также прошли.

Общая регрессия обнаружила внутренний `assignee_membership_id` в visitor event. Поле исключено из visitor projection; каноническое событие и member projection сохраняют необходимое поле.

## Браузерные исправления и границы

Настоящий browser flow обнаружил JSON Content-Type на DELETE без тела, приводивший к HTTP500. Заголовок теперь добавляется при наличии JSON body. Точные доступные имена исправлены у неоднозначных полей и select передачи владельца. Одноразовые API/webhook/Telegram/ownership secrets остаются в локальном состоянии страницы и очищаются при уходе; пароли очищаются после отправки формы.

Общий backend-прогон обнаружил изменение ответа закрытой self-hosted регистрации на percent-encoded signup: HTTP400 вместо прежнего403. В self-hosted namespace `sign-up/` теперь запрещён до общей проверки некорректных auth paths. Остальные percent/backslash/double-slash paths всё ещё отклоняются; TOTP guards и locks сохранены. Существующие auth и account-security проверки прошли вместе с новыми отрицательными случаями backup.

Ограниченные вызовы настоящего Codex завершились с заключениями. Первые AGY-запуски с пустым изолированным профилем не видели авторизацию. После уточнения владельца AGY успешно использовал существующий профиль только для ревью: первое заключение не успело за50секунд, повторный узкий запрос вернул результат за38.98секунды. AGY не нашёл конкретного дефекта в предоставленном `realtime-credentials.ts`; socket lifecycle, migrations и весь остальной проект не объявляются проверенными этим вызовом. Grok:60-секундные попытки и повторный прямой90-секундный запрос завершились без заключения и остаются **NOT PASS**. Их не заменяет независимый внутренний reviewer.

Личные профили не импортировались в приложение; постоянную серверную авторизацию ИИ владелец настроит позже. Временные review-каталоги и собственные процессы закрыты. Тестовые adapters не доказывают production SMTP/push/Telegram или webhook receiver delivery. Итоговый load gate, реальное качество ИИ, privacy/restore и публичный выпуск остаются отдельными этапами. По новому решению владельца платная версия, subscriptions/checkout/prepaid и выбор платёжного провайдера отложены до появления пользователей.

## Final Grok implementation and AGY review

Full browser attempts116/120 and116/120 exposed webhook fixture receivers left enabled across the 201-message history scenario. Exact delivery selection plus real endpoint DELETE/200 acknowledgement fixed isolation without changing worker fairness; a combined9/9 target passed42.7s. Native Grok52.9s and AGY16.6s returned nonempty limited approvals.

Third full119/120 revealed a genuine reset/site foreign-key deadlock. Grok authored workspace SHARE -> site NO KEY UPDATE -> visitor UPDATE locking and moved identify's workspace guard before its existing site lock. Its initial handcopied-SQL test and incorrect lock compatibility explanation were rejected. The revised actual reset + member receipts test produced PostgreSQL40P01 before the change and passed after it. AGY107.16s approved the limited delta, with intra-site write serialization and future lock-promotion caveats.

Final full630/630 Vitest and120/120 browser passed;58source hashes unchanged during both runs. Empty AGY print-timeouts and earlier Grok max-turns1 interruption remain incomplete reviews, not PASS. Public launch and real provider/delivery gates are separate.
