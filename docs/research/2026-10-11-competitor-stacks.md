# Стеки конкурентов и технический выбор OpenSiteChat

Проверено 11 октября 2026 года. Вывод: **сохранить TypeScript/Node.js, React и PostgreSQL + pgvector как основу OpenSiteChat**, опираясь на подтверждённый опыт разных конкурентов. Fastify, Drizzle, Better Auth, Preact и pg-boss остаются нашими инженерными решениями; их совокупность не выдаётся за проверенный конкурентами стек.

Ближайший полный технический образец для self-hosted + SaaS — Chatwoot. Он показывает рабочее разделение web-приложения, фоновых задач, реляционных данных и realtime. Однако исследование не выявило одного обязательного языка или фреймворка для такого продукта.

## Как оценивались источники

- **Код и deployment-конфигурация:** самое сильное свидетельство для открытого продукта, но наличие зависимости само по себе не доказывает её использование во всех сценариях и редакциях.
- **Официальное описание команды или вакансия:** подтверждает названную технологию и область работы, но не полный состав закрытого продукта.
- **Инженерная статья с датой:** подтверждает архитектуру на момент публикации. Доступная сегодня статья 2017 года не становится описанием production 2026 года.

В таблице не используются определения технологий по маркетинговому сайту, сторонние каталоги стеков и язык клиентского SDK как доказательство языка backend. Интервью сотрудников Jivo используется как первичное свидетельство участников с явно указанной датой.

## Что удалось подтвердить

| Конкурент | Сервер и данные | Клиент, realtime и задачи | Надёжность и границы вывода |
| --- | --- | --- | --- |
| **Chatwoot** | Ruby on Rails; PostgreSQL + pgvector; Redis | Vue 3, Vite, Tailwind; Action Cable; отдельный Sidekiq worker | Проверены Gemfile, package.json и production Compose по commit. Наиболее близкий воспроизводимый образец |
| **Chateedze** | PHP + MySQL/MariaDB | HTTP polling/long-polling; без Node.js и WebSocket по README | Проверен README по commit. Рассчитан на обычный shared hosting |
| **Live Helper Chat** | PHP, MySQL/MariaDB | React в виджете и частях back office; NodeJS Helper и PHP-Resque как расширения | README, Composer и install guide. Laravel-вариант существует отдельно; основной проект нельзя просто назвать Laravel-приложением |
| **tawk.to** | Node.js: вакансия прямо описывает преимущественно Node.js-системы | Node.js microservices, realtime/event-driven приложения; требуется знание TypeScript | Официальная вакансия. MongoDB/Cassandra/Elasticsearch и Redis/MemCache приведены как варианты требуемого опыта, а не доказанный полный набор production-хранилищ. Frontend не установлен |
| **Crisp** | Node.js и сервисная архитектура описаны CTO в 2017 году; Rust использовался для отдельных инфраструктурных инструментов | Переписывание chatbox на Vue.js объявлено 9 сентября 2025 года | Датированные официальные публикации. Полная актуальная схема backend и БД не раскрыта этими источниками |
| **Tidio** | PHP, Symfony Messenger; Laravel/Symfony и MySQL у интеграционной команды; Python/PyTorch у ML | React + TypeScript; инфраструктурная команда перечисляет Redis, RabbitMQ, Elasticsearch, Docker/Kubernetes | Официальная technology-страница с разделением по командам. Next.js указан у Web Presence, его нельзя приписывать самому inbox |
| **Jivo** | В интервью 4 февраля 2022 года сотрудники перечисляют PHP/Symfony, Node.js, Go; MySQL, Elastic, Redis | React + Redux, TypeScript/JavaScript, Electron; Docker/Kubernetes в нескольких проектах | Историческое описание со слов команды. Распределение компонентов и актуальные версии на 2026 год не подтверждены |
| **Intercom** | Rails подтверждён инженерной статьёй 2021 года; Rails + MySQL/RDS описаны в статье 2015 года | Статья 2021 года также описывает эксплуатацию Elasticsearch | Историческое подтверждение backend; полный современный стек Fin и frontend из этих публикаций не выводится |
| **LiveChat / Text** | Официальная вакансия Configuration Team: новые сервисы преимущественно на Go, сопровождение Node.js; MySQL/PostgreSQL и Redis | Публичные API и фоновые Work-Queue-механизмы | Текущая официальная вакансия конкретной команды; frontend и вся платформа ею не описаны |

Источники для каждого продукта и проверенные commits приведены ниже. Версии зависимостей конкурентов — свидетельства реализации, а не рекомендуемые версии для нового проекта.

## Проверяемые основания по продуктам

### Chatwoot

Проверен commit `e212425e7b1814614bdf8b0beea42ce689baad5c` от 9 октября 2026 года. Gemfile закрепляет Ruby 3.4.4, Rails 7.2.3.1, содержит Sidekiq, Redis и pgvector. Package.json содержит Vue 3, Vite и клиент Action Cable. Production Compose выделяет `rails`, `sidekiq`, `postgres`, `redis` и использует образ PostgreSQL с pgvector.

Источники: [Gemfile](https://github.com/chatwoot/chatwoot/blob/e212425e7b1814614bdf8b0beea42ce689baad5c/Gemfile), [package.json](https://github.com/chatwoot/chatwoot/blob/e212425e7b1814614bdf8b0beea42ce689baad5c/package.json), [production Compose](https://github.com/chatwoot/chatwoot/blob/e212425e7b1814614bdf8b0beea42ce689baad5c/docker-compose.production.yaml), [Action Cable с Redis adapter](https://github.com/chatwoot/chatwoot/blob/e212425e7b1814614bdf8b0beea42ce689baad5c/config/cable.yml).

**Вывод для нас:** сохранить PostgreSQL + pgvector, независимый worker, очередь задач и серверный realtime. Rails + Vue — полноценная альтернативная основа, если приоритетом станет близость к архитектуре одного наиболее сопоставимого продукта. Node.js в frontend toolchain Chatwoot не означает, что его backend написан на Node.js.

### Chateedze и Live Helper Chat

Для Chateedze проверен commit `9f93f20cfa0d527575876fb0b7a38589f8272958` от 11 августа 2026 года. Для Live Helper Chat — `3d068e58b37f058a4fd973f1cdf02a7b70df6334` от 11 октября 2026 года. PHP/shared-hosting — реальная стратегия дешёвой установки; при необходимости тяжёлые задачи и realtime расширяются отдельными компонентами.

Источники: [Chateedze README](https://github.com/ebyebots/Chateedze/blob/9f93f20cfa0d527575876fb0b7a38589f8272958/README.md), [LHC README](https://github.com/LiveHelperChat/livehelperchat/blob/3d068e58b37f058a4fd973f1cdf02a7b70df6334/README.md), [LHC Composer](https://github.com/LiveHelperChat/livehelperchat/blob/3d068e58b37f058a4fd973f1cdf02a7b70df6334/lhc_web/composer.json), [LHC installation](https://doc.livehelperchat.com/docs/install).

**Вывод для нас:** PHP нельзя отвергать как неподходящий для чата. Но пользователь уже выбрал Docker/VPS, поэтому совместимость с обычным PHP-хостингом не является преимуществом, за которое нужно менять выбранный стек.

### tawk.to и Crisp

Вакансия tawk.to прямо связывает Node.js с backend и разработкой realtime-сервисов. У Crisp статья CTO 2017 года описывает выбор Node.js ради скорости разработки; статья 2018 года о мониторинге описывает Rust-инструмент Vigil и преимущественно Node.js-микросервисы на тот момент. Переход chatbox на Vue подтверждён отдельной публикацией 2025 года.

Источники: [официальная вакансия tawk.to](https://tawk-to.breezy.hr/p/f3d880608962-senior-node-js-back-end-developer-full-time), [Crisp Bloom, 2017](https://crisp.chat/en/blog/open-sourcing-bloom-a-rest-api-caching-middleware/), [Crisp Vigil, 2018](https://crisp.chat/en/blog/how-we-monitor-crisp-at-scale/), [Crisp chatbox, 2025](https://crisp.chat/en/blog/summer-2025-product-update/).

**Вывод для нас:** Node.js имеет прямые отраслевые примеры. Из этих источников не следует необходимость писать Rust-сервисы с первого дня или разделять небольшой продукт на множество сервисов. Vue — доказанная альтернатива для интерфейса и виджета, но факт её использования не устанавливает превосходства над React/Preact по размеру или скорости.

### Tidio и Jivo

Tidio явно разделяет продуктовую разработку, ML, интеграции и маркетинговый сайт. Из этого следует полезный принцип границ ответственности: наличие Python у ML-команды не требует переносить весь продукт на Python. У Jivo команда в 2022 году описывала несколько языков и сервисный подход.

Источники: [Tidio Technology](https://careers.tidio.com/technology), [интервью сотрудников Jivo, 2022](https://habr.com/ru/companies/habr_career/articles/649731/).

**Вывод для нас:** React/TypeScript подтверждены близкими продуктами. Для нашей интеграции с готовыми моделями достаточно адаптеров и отдельного worker; собственное обучение моделей и Python/ML-платформа пока не входят в задачу.

### Intercom и LiveChat / Text

У Intercom статьи разных лет показывают развитие Rails-приложения и выделение ответственности за хранилища. Вакансия Text сообщает о новых Go-сервисах и сопровождении существующего Node.js в Configuration Team. Это свидетельство эволюции конкретных систем, а не доказательство, что новый чат обязательно нужно начинать с Go или Rails.

Источники: [Intercom, 2015](https://www.intercom.com/blog/keeping-intercom-up/), [Intercom, 2021](https://www.intercom.com/blog/core-technologies-team/), [Text Configuration Team](https://www.text.com/careers/backend-engineer-configuration-team/).

**Вывод для нас:** выделить границы модулей и измерять узкие места. Второй серверный язык вводить при отдельной задаче и доказанной пользе.

## Что меняется в выборе OpenSiteChat

| Решение | Связь с опытом конкурентов | Итог |
| --- | --- | --- |
| Node.js + TypeScript на сервере | tawk.to; исторический опыт Crisp; отдельные Node.js-сервисы Text | Сохраняем, при отсутствии заявленного предпочтения команды к Ruby/PHP/Go |
| React + TypeScript в панели | Прямая декларация Tidio; React-компоненты LHC; исторический Jivo | Сохраняем. Vue теперь рассматривается как равноценная альтернатива по предметной области |
| Preact для отдельного виджета | Подтверждён принцип отдельного клиентского bundle, но не Preact у исследованных продуктов | Наш выбор под бюджет размера; размер и поведение подтверждаются сборкой и E2E |
| PostgreSQL + pgvector | Прямое совпадение с production Compose и зависимостями Chatwoot | Сохраняем. У других есть MySQL, но наше RLS/RAG проще не распределять по разным хранилищам |
| Fastify, Drizzle, Better Auth | Их использование в ядре этих девяти конкурентов не установлено | Собственный выбор интеграций; отдельный compatibility/auth spike |
| Отдельный worker и устойчивая очередь | Sidekiq у Chatwoot; Symfony Messenger и инфраструктура очередей у Tidio | Обязательная архитектурная граница |
| pg-boss и PostgreSQL fanout | Это наше упрощение установки; прямого подтверждения у изученных конкурентов нет | Сохраняем условно, с ранним benchmark до разработки основных функций |
| Модульное приложение, одна версия поставки | Прежде всего переносимая self-hosted-архитектура Chatwoot | Сохраняем; не копируем всю сервисную инфраструктуру крупных SaaS |

Для PostgreSQL нельзя делать вывод «его хватает Chatwoot — значит хватит нам на сообщения, очереди и fanout одновременно»: у Chatwoot есть отдельный Redis. Это существенное отличие начальной спецификации.

### Ранний тест очередей и realtime

На этапе A проверить маленький инфраструктурный прототип, не продуктовую реализацию: две API-реплики, worker, PostgreSQL, транзакционный outbox, повтор задачи и reconnect. Использовать нагрузочный профиль из раздела 12 спецификации, отдельно включить очередь индексации и искусственно медленный inference.

Критерии: сохраняются целевые p95 ACK/доставки, подтверждённые сообщения не теряются, перезапуск worker не создаёт повторных эффектов, одна организация не блокирует соседние, при наличии свободных worker slots p95 старта notification job <5 секунд. Результат записать вместе с CPU/RAM, I/O, DB connections, queue lag и конфигурацией.

Если проверки не проходят после разбора запросов, pool sizing и concurrency, отдельно сравнить вариант выделенного брокера/очереди. Это будущий эксперимент, не уже выбранная новая зависимость и не обещание, что Redis автоматически исправит проблему. Во всех вариантах PostgreSQL хранит сообщения, outbox и usage ledger; абстракции `TaskQueue` и `RealtimeBus` не должны протекать в доменные правила.

### Почему сейчас не меняем всё на Rails или PHP

Rails + Vue + PostgreSQL + Redis/Sidekiq — наиболее прямое следование Chatwoot и сильный запасной вариант. PHP/Symfony + React — тоже обоснованное направление с примерами Tidio и Jivo. Но в этой сессии не задана команда с преимущественной экспертизой в Ruby или PHP, и пользователь выбрал самостоятельную реализацию.

Для небольшой команды сохраняем единый TypeScript на сервере, панели и виджете, проверяя реальные интеграции ранним spike. Если появится существующая Ruby/PHP-команда, это более сильное основание пересмотреть выбор, чем само количество конкурентов на одном языке. Сравнение стеков не является сравнением быстродействия: измерений конкурентов на одинаковой нагрузке нет.
