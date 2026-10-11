Ниже представлен детальный ревью текущей реализации OpenSiteChat на основе предоставленного кода (без предположений о будущих модулях, только фактические дефекты реализации, безопасности, сборки и интеграции).

---

### 1. `packages/db/src/migrate.ts` — Несуществующий экспорт `escapeLiteral` из пакета `pg`
* **Severity:** High (Блокирующий баг рантайма / синтаксиса)
* **Сценарий:**
  В строке импорта указано:
  ```typescript
  import { Pool, escapeLiteral } from 'pg';
  ```
  Пакет `pg` (node-postgres) **не экспортирует** функцию `escapeLiteral` (в нём есть только `escapeIdentifier` на уровне `Client`, а экранирование литералов вынесено в экосистеме в `pg-format` или реализуется вручную).
  При попытке запуска мигратора или любого файла, импортирующего `migrate.ts`, Node.js завершает выполнение с ошибкой:
  `SyntaxError: Named export 'escapeLiteral' not found. The requested module 'pg' does not provide an export named 'escapeLiteral'`.
* **Исправление:**
  Реализовать безопасное экранирование строкового литерала локально или подключить `pg-format`:
  ```typescript
  // packages/db/src/migrate.ts
  import { Pool } from 'pg';

  function escapeLiteral(value: string): string {
    return "'" + value.replace(/'/g, "''") + "'";
  }
  ```

---

### 2. `packages/db/src/migrate.ts` — Ошибочный динамический импорт в собранном бандле миграций
* **Severity:** High (Сбой запуска контейнера миграций / Deadlock деплоя)
* **Сценарий:**
  В блоке CLI-запуска `migrate.ts` используется динамический импорт:
  ```typescript
  const { loadConfig } = await import('../../contracts/src/config.js');
  ```
  При сборке через `esbuild` (`scripts/build.ts`) файл компилируется в `dist/migrate.mjs`. Динамический импорт с относительным путём внутри условия не инлайнится esbuild'ом в общий бандл.
  В проде контейнер запускается командой `node dist/migrate.mjs`. В рантайме Node.js пытается разрешить относительный путь `../../contracts/src/config.js` от `/app/dist/migrate.mjs`, что указывает на `/contracts/src/config.js` (за пределы `/app`), которого не существует на диске (более того, каталог `packages/contracts` даже не копируется в финальный Docker-образ).
  Сервис `migrate` падает с `ERR_MODULE_NOT_FOUND`. Поскольку в `compose.yaml` сервисы `api` и `worker` зависят от `migrate: { condition: service_completed_successfully }`, весь стек зависает и не стартует.
* **Исправление:**
  Использовать статический верхнеуровневый импорт `loadConfig`, как это сделано в `apps/api/src/main.ts`, чтобы `esbuild` гарантированно включил контрактный код в бандл `dist/migrate.mjs`:
  ```typescript
  import { loadConfig } from '../../../packages/contracts/src/config.js';
  // ...
  if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const c = loadConfig();
    // ...
  }
  ```

---

### 3. `Dockerfile` — Поломка `pnpm install` в pnpm-монорепозитории при кэшировании слоёв
* **Severity:** High (Сбой сборки Docker-образа)
* **Сценарий:**
  В этапе сборки `Dockerfile` выполняется:
  ```dockerfile
  COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
  RUN corepack pnpm install --frozen-lockfile
  ```
  Проект сконфигурирован как pnpm-workspace (`apps/*`, `packages/*`). Команда `pnpm install --frozen-lockfile` в монорепозитории строго валидирует структуру воркспейсов по `pnpm-workspace.yaml` и `pnpm-lock.yaml`. Так как скопированы только корневые манифесты, а манифесты пакетов (`apps/api/package.json`, `packages/contracts/package.json` и др.) отсутствуют, `pnpm` падает с ошибкой отсутствия воркспейсов и не может слинковать зависимости.
* **Исправление:**
  Перед вызовом `pnpm install` скопировать манифесты всех пакетов монорепозитория:
  ```dockerfile
  COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
  COPY apps/api/package.json ./apps/api/
  COPY apps/worker/package.json ./apps/worker/
  COPY packages/contracts/package.json ./packages/contracts/
  COPY packages/db/package.json ./packages/db/
  RUN corepack pnpm install --frozen-lockfile
  ```

---

### 4. `apps/api/src/app.ts` — `trustProxy: false` за Caddy разрушает изоляцию посетителей и определение протокола
* **Severity:** High (Безопасность / Нарушение требования строгой изоляции посетителей)
* **Сценарий:**
  Требование архитектуры: *«строгая tenant+visitor isolation»*.
  В `deploy/compose/compose.yaml` входящий трафик поступает через Caddy (`proxy`), который проксирует запросы на Fastify (`api`).
  В `app.ts` жестко задано:
  ```typescript
  const app = Fastify({ ..., trustProxy: false });
  ```
  При `trustProxy: false` Fastify игнорирует заголовки `X-Forwarded-For` и `X-Forwarded-Proto`.
  1. Для всех внешних пользователей `req.ip` всегда будет равен единому внутреннему IP-адресу контейнера Caddy (`172.x.x.x`). Любые механизмы rate limiting, защиты от брутфорса, трекинга сессий и изоляции посетителей по IP перестают разделять пользователей.
  2. Все запросы определяются как `http` вместо `https`, что ломает установку cookie с флагом `Secure`, валидацию origin в CORS/CSRF и механизмы Better-Auth.
* **Исправление:**
  Включить доверие к прокси в конфигурации Fastify:
  ```typescript
  // apps/api/src/app.ts
  export async function buildApp(config: AppConfig) {
    const app = Fastify({
      logger: ...,
      bodyLimit: 65536,
      trustProxy: true, // либо доверенная подсеть Docker/loopback
    });
    // ...
  }
  ```

---

### 5. `packages/db/migrations/0001-system.sql` — Отсутствие идемпотентного применения `NOBYPASSRLS` и `NOSUPERUSER`
* **Severity:** Medium (Безопасность / Нарушение требования runtime DB roles)
* **Сценарий:**
  Требование: *«runtime DB roles не superuser/BYPASSRLS; строгая tenant+visitor isolation»*.
  В `0001-system.sql` создание ролей обёрнуто в условие:
  ```sql
  IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='osc_tenant') THEN CREATE ROLE osc_tenant NOLOGIN NOBYPASSRLS; END IF;
  ```
  Если база данных восстанавливается из дампа, разворачивается в управляемом облаке (RDS/Cloud SQL) или роли были предварительно созданы без явного `NOBYPASSRLS`, блок `IF NOT EXISTS` ничего не делает и оставляет старые атрибуты. В `migrate.ts` выполняется лишь `ALTER ROLE ... LOGIN PASSWORD ...`.
  Если у роли останется флаг `BYPASSRLS` (или `SUPERUSER`), PostgreSQL полностью игнорирует все политики Row Level Security (RLS) для этой роли, разрушая изоляцию тенантов и посетителей.
* **Исправление:**
  Явно и безусловно приводить роли к безопасным атрибутам в миграции:
  ```sql
  -- packages/db/migrations/0001-system.sql
  DO $$ BEGIN
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='osc_tenant') THEN CREATE ROLE osc_tenant NOLOGIN; END IF;
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='osc_auth') THEN CREATE ROLE osc_auth NOLOGIN; END IF;
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='osc_job') THEN CREATE ROLE osc_job NOLOGIN; END IF;
    IF NOT EXISTS(SELECT 1 FROM pg_roles WHERE rolname='osc_realtime') THEN CREATE ROLE osc_realtime NOLOGIN; END IF;
  END $$;

  ALTER ROLE osc_tenant NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  ALTER ROLE osc_auth NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  ALTER ROLE osc_job NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  ALTER ROLE osc_realtime NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE;
  ```

---

### 6. `packages/db/src/migrate.ts` — Расхождение сортировки Collation в PostgreSQL 17 и JavaScript в `schemaReady`
* **Severity:** Medium (Ложноотрицательная готовность сервиса / 503 на healthcheck)
* **Сценарий:**
  В `schemaReady` результат SQL-запроса сравнивается поэлементно с файлами на диске:
  ```typescript
  const files = await migrationFiles(); // readdir(...).sort()
  const applied = (await pool.query('SELECT version, checksum FROM schema_migrations ORDER BY version')).rows;
  if (applied[i]?.version !== file || applied[i]?.checksum !== hash) return false;
  ```
  JS метод `sort()` сортирует строки строго по кодовым точкам Unicode/ASCII.
  В PostgreSQL 17 сортировка `ORDER BY version` использует локаль базы данных (по умолчанию `en_US.UTF-8` или локаль хоста). В таких локалях небуквенно-цифровые символы (знаки тире `-`, подчеркивания `_`, пробелы) имеют другие веса сортировки, чем в ASCII.
  При добавлении новых миграций с разными разделителями (например, `0001-system.sql` и `0001_base.sql`) порядок строк в Postgres и массиве JS разойдется. В результате `applied[i].version !== file` вернет `false`, и `/health/ready` переведет сервис в статус `503 Service Unavailable`, хотя все миграции успешно применены.
* **Исправление:**
  Явно зафиксировать бинарную/C-сортировку в SQL-запросе:
  ```typescript
  // packages/db/src/migrate.ts
  const applied = (await pool.query('SELECT version, checksum FROM schema_migrations ORDER BY version COLLATE "C"')).rows;
  ```

---

### 7. `apps/api/src/app.ts` — Утечка токенов и ключей из query-параметров в логи Fastify
* **Severity:** Medium (Безопасность / Нарушение требования «keys/tokens не логируются»)
* **Сценарий:**
  В `app.ts` задано правило редакции логов:
  ```typescript
  redact: ['req.headers.authorization','req.headers.cookie','res.headers["set-cookie"]','body']
  ```
  В Fastify встроенный сериализатор логирует поля `req.url` и `req.query`.
  При передаче токенов в query-параметрах (например, токен первоначальной настройки `SETUP_TOKEN`, веб-сокет тикеты `?token=...`, API-ключи виджета или временные сессионные токены) полный URL и query-объект пишутся в stdout в открытом виде.
* **Исправление:**
  Добавить маскирование query-параметров и нормализацию URL:
  ```typescript
  // apps/api/src/app.ts
  redact: [
    'req.headers.authorization',
    'req.headers.cookie',
    'res.headers["set-cookie"]',
    'req.query.token',
    'req.query.key',
    'req.query.secret',
    'body'
  ],
  serializers: {
    req(req) {
      const url = new URL(req.url, 'http://localhost');
      for (const param of ['token', 'key', 'secret']) {
        if (url.searchParams.has(param)) url.searchParams.set(param, '[REDACTED]');
      }
      return { ...req, url: url.pathname + url.search };
    }
  }
  ```

---

### 8. `tests/integration/bootstrap.test.ts` — Загрязнение таблицы `schema_migrations` при падении ассерта
* **Severity:** Low (Хрупкость тестов и CI)
* **Сценарий:**
  В тесте `bootstrap.test.ts`:
  ```typescript
  await pool.query("INSERT INTO schema_migrations(version, checksum) VALUES ('9999-incompatible', 'test')");
  expect((await app.inject('/health/ready')).statusCode).toBe(503);
  expect((await app.inject('/health/live')).statusCode).toBe(200);
  await pool.query("DELETE FROM schema_migrations WHERE version='9999-incompatible'");
  ```
  Очистка `DELETE` не обернута в блок `try ... finally`. Если любой из вызовов `expect(...)` упадет по таймауту или несоответствию статус-кода, удаление не выполнится.
  Фейковая запись `'9999-incompatible'` навсегда останется в контейнере тестовой БД (`opensitechat_test`). Все последующие перезапуски интеграционных тестов будут стабильно падать на этапе проверки готовности схемы (`schemaReady()`), требуя ручной очистки БД.
* **Исправление:**
  Обеспечить гарантированный откат тестовых данных:
  ```typescript
  // tests/integration/bootstrap.test.ts
  try {
    await pool.query("INSERT INTO schema_migrations(version, checksum) VALUES ('9999-incompatible', 'test')");
    expect((await app.inject('/health/ready')).statusCode).toBe(503);
    expect((await app.inject('/health/live')).statusCode).toBe(200);
  } finally {
    await pool.query("DELETE FROM schema_migrations WHERE version='9999-incompatible'");
  }
  ```
