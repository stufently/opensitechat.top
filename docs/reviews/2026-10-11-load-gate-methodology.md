# Ревью нагрузочного стенда

2026-10-11. Методика проверена отдельным read-only reviewer и интегратором. Это проверка достоверности измерения; полного30-minute результата ещё нет. Новые Grok/AGY queue/mail вызовы завершились timeout/пустым выводом и не считаются внешним одобрением стенда.

| Замечание | Исправление и проверка |
| --- | --- |
| Первоначально измерялась только доставка посетителю | Для каждого ACK в50 подписанных staff conversations требуется authoritative staff GET с совпадающими message/event IDs. Проверяются полнота, отдельный staff p95 и худший visitor/staff p95. Нулевой или неполный expected/delivered набор не даёт PASS. |
| Задержка генератора исключалась из latency | Начало каждого запроса — scheduled offer `started + index*50ms`; actual send и scheduling lag сохраняются отдельно. Regression воспроизвела скрытые450ms и проверила их включение. |
| Протокол стенда отличался от виджета | Coalesced GET на ready/cursor/HTTP ACK, WS reconnect2500ms. Fallback впервые через5s после disconnect, затем через5s после завершения чтения. Нет GET непосредственно на close или healthy-WS polling. Таймерные regressions сначала падали и прошли после исправления. |
| Busy authoritative GET терял новый cursor | Pending hint вызывает следующее чтение от продвинутого cursor; shutdown отменяет отложенное чтение. Отдельная regression воспроизвела потерю и прошла после исправления. |
| Проверялось только исходное число сокетов | Требуется восстановление1000 visitor+50 staff в пределах30s после API restart и полный ready профиль в конце. Сохраняются raw minima и recovery timing; постоянная потеря WS не маскируется HTTP fallback. |
| Shutdown tail мог увеличивать число своевременных consumer starts | Queue summary ограничен `finished_at/metrics_cutoff_at`. Поздние raw rows сохраняются, но не включаются в отчёт до cutoff. |

Восемь тестов стенда в четырёх файлах проходят. Негативные проверки включают отсутствующие доставки/samples, равенство строгому порогу, неверную длительность полного прогона, недостаточные fixtures/workloads/disruptions и постоянную/позднюю потерю sockets. Последняя совместная проверка:66tests/22files, types, lint и shell syntax PASS.

Сохранён [baseline FAIL](../acceptance/load-gate-2026-10-11-baseline/report.md), включая source manifest, Docker limits, PostgreSQL config, resource summary и safe raw archive. SHA256 архива: `4bd43329e8bb42d62e5b8cc9f3454cd89fe133d554f564d437eb3b07d1581b98`. Первоначальные ACKp95=710ms отсчитывались от actual send; явно помеченный независимый пересчёт даёт751ms от scheduled offer,1200samples. Original summary/raw не переписаны. Пять queue starts после cutoff объясняют отличие raw tail от29 timely starts.

Финальный замороженный профиль: application commit `cfe63f6c6e168a50b0dbe46fcfb7b623de8784a2`, application+harness SHA256 `4d62bce61bd243629bcf183ea1f7fd26ae4d10495bd3775db2a68dc9a476dbbc`.100 workspaces/sites,1million historical messages/events,50k published chunks,1000+50 authenticated sockets,20 offered messages/sec,4CPU/8GiB aggregate cgroup. Concurrent authenticated KB replacements, delayed fake copilot, own API/worker kill/restart и private LISTEN reconnect обязательны. Пороги не изменены: ACKp95<500ms, visitor/staff authoritative deliveryp95<1000ms, каждый measured consumer start<5000ms,0lost/duplicate committed ACK messages.180s smoke предшествует полному1800s измерению.

Все simulated visitors foreground/open; background/closed-widget поведение проверяют браузерные тесты. Domain consumer start не доказывает доставку уведомления или SMTP. Стенд не выполняет external inference, CLI, mail, ZIP ingestion или browser UI. Четыре CPU — enforced quota, а не выделенные физические ядра. Fresh machine требует указанных pinned local images. Cookies, tokens, fixture credentials, bodies и private stderr исключены из acceptance artifacts. Setup-only остановленные прогоны не являются benchmark результатами.
