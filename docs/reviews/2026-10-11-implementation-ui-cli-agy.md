По результатам анализа приложенной кодовой базы выявлено **5 конкретных воспроизводимых замечаний** уровня **High/Medium**, охватывающих изоляцию iframe, обработку потерянных ACK/идемпотентность, приватность черновиков, безопасность CLI и ротацию OAuth-учётных данных.

---

### 1. Сброс приватности черновика заметки в публичный ответ при перемонтировании (High)

* **Файл:** [`apps/dashboard/src/main.tsx`](file:///var/tmp/osc-review-1skfvuuz/apps/dashboard/src/main.tsx) (строки 319–331, 410–445)
* **Категория:** `logout/draft privacy`
* **Сценарий воспроизведения:**
  1. Оператор в [`ConversationView`](file:///var/tmp/osc-review-1skfvuuz/apps/dashboard/src/main.tsx#L312) переключается на вкладку «Заметка» (`setVisibility("private")`) и вводит конфиденциальный внутренний комментарий (служебные данные, подозрение на фрод, PII клиента).
  2. Хук `useEffect` сохраняет текст в `sessionStorage.setItem("osc:draft:${w.membership_id}:${w.id}:${id}", body)`. При этом состояние `visibility` в хранилище не сохраняется.
  3. Оператор переключается на другой диалог, другой воркспейс или обновляет страницу браузера.
  4. При повторном открытии диалога компонент монтируется заново: текст `body` восстанавливается из `sessionStorage`, однако `visibility` сбрасывается в дефолтное публичное значение:
     ```typescript
     const [visibility, setVisibility] = useState<"public" | "private">("public");
     ```
  5. Интерфейс переключается на вкладку «Ответ» (`Reply`). Оператор, считая, что он продолжает писать служебную заметку, нажимает «Отправить».
  6. Мутация отправляет сообщение с `visibility: "public"`, раскрывая внутреннюю служебную информацию посетителю в публичном чате.
* **Исправление:**
  Хранить в `sessionStorage` кортеж или объект вида `{ body: string, visibility: "public" | "private" }`:
  ```typescript
  // Чтение при инициализации:
  const rawDraft = sessionStorage.getItem(`osc:draft:${w.membership_id}:${w.id}:${id}`);
  const parsedDraft = rawDraft ? JSON.parse(rawDraft) : null;
  const [body, setBody] = useState(parsedDraft?.body ?? "");
  const [visibility, setVisibility] = useState<"public" | "private">(parsedDraft?.visibility ?? "public");

  // Сохранение:
  useEffect(() => {
    sessionStorage.setItem(`osc:draft:${w.membership_id}:${w.id}:${id}`, JSON.stringify({ body, visibility }));
  }, [body, visibility, w.id, w.membership_id, id]);
  ```

---

### 2. Зависание `pending` и дедлок формы ввода при потерянном ACK (High)

* **Файл:** [`apps/widget/src/frame/main.tsx`](file:///var/tmp/osc-review-1skfvuuz/apps/widget/src/frame/main.tsx) (строки 125–177, 270–305) и [`apps/widget/src/loader/index.ts`](file:///var/tmp/osc-review-1skfvuuz/apps/widget/src/loader/index.ts) (строки 80–92)
* **Категория:** `потерянный ACK и idempotency`
* **Сценарий воспроизведения:**
  1. Посетитель отправляет сообщение. Создаётся объект команды, сохраняется в состоянии `pending` и через `osc:pending` записывается в `localStorage` родительской страницы.
  2. Функция `deliver()` отправляет запрос на сервер. Сервер успешно сохраняет сообщение и отправляет его по WebSocket.
  3. Из-за сетевого сбоя или обрыва соединения HTTP-ответ (ACK) не доходит до виджета. В `deliver()` срабатывает блок `catch`: выставляется `setFailed(true)`, `pending` не сбрасывается, а сообщение `osc:accepted` родителю не уходит.
  4. Фоновый опрос [`catchUp()`](file:///var/tmp/osc-review-1skfvuuz/apps/widget/src/frame/main.tsx#L101) или WebSocket получает это сообщение и добавляет его в список `messages`.
  5. В UI проверка `!messages.some(m => m.client_message_id === pending.client_message_id)` скрывает оптимистичный блок сообщения, но поле ввода навсегда остаётся заблокированным:
     ```tsx
     <textarea disabled={Boolean(pending)} ... />
     ```
  6. При нажатии кнопки «Повторить» (`Retry`) запрос отправляется повторно. Для последующих сообщений (`/conversations/:id/messages`) заголовок `Idempotency-Key` не передаётся. Если сервер отклоняет дубликат `client_message_id` с кодом 409/400, `deliver()` снова падает в `catch`.
  7. Даже после полной перезагрузки страницы `loader.js` передаёт неснятый `pending` из `localStorage` в `osc:init`, блокируя чат навсегда.
* **Исправление:**
  1. В [`catchUp()`](file:///var/tmp/osc-review-1skfvuuz/apps/widget/src/frame/main.tsx#L101) или отдельном `useEffect` проверять наличие `pending.client_message_id` среди элементов `messages`. Если сообщение уже существует в истории:
     ```typescript
     if (pending && messages.some((m) => m.client_message_id === pending.client_message_id)) {
       setPending(undefined);
       setFailed(false);
       setBody("");
       parentMessage({ type: "osc:accepted", client_message_id: pending.client_message_id });
     }
     ```
  2. Передавать заголовок `Idempotency-Key` (например, `command.client_message_id`) во все запросы отправки сообщений, включая `/conversations/${command.conversation_id}/messages`.

---

### 3. Небезопасный `parentOrigin` и отсутствие изоляции встраивания виджета (High)

* **Файл:** [`apps/widget/src/frame/main.tsx`](file:///var/tmp/osc-review-1skfvuuz/apps/widget/src/frame/main.tsx) (строки 6–7, 73, 192–205), [`apps/api/src/plugins/frontend.ts`](file:///var/tmp/osc-review-1skfvuuz/apps/api/src/plugins/frontend.ts) (строки 16–22), [`apps/widget/src/loader/index.ts`](file:///var/tmp/osc-review-1skfvuuz/apps/widget/src/loader/index.ts) (строки 14–17)
* **Категория:** `изоляция iframe и token postMessage`
* **Сценарий воспроизведения:**
  1. В [`registerFrontend`](file:///var/tmp/osc-review-1skfvuuz/apps/api/src/plugins/frontend.ts#L6) для всех URL, начинающихся с `/widget/`, директива CSP `frame-ancestors` отсутствует:
     ```typescript
     ${req.url.startsWith("/widget/") ? "" : "frame-ancestors 'none';"}
     ```
     Это позволяет любому стороннему сайту (например, `https://evil.example`) встроить виджет в iframe.
  2. В [`frame/main.tsx`](file:///var/tmp/osc-review-1skfvuuz/apps/widget/src/frame/main.tsx#L7) параметр `parentOrigin` извлекается напрямую из URL (`params.get("origin")`) без сверки со списком разрешённых доменов сайта:
     ```typescript
     const parentMessage = (data: unknown) => parent.postMessage(data, parentOrigin);
     ```
  3. Злоумышленник встраивает виджет с `origin=https://evil.example` (или `origin=*`). При отправке посетителем сообщений события `osc:pending` (содержащие полный текст сообщений и идентификаторы) отправляются злоумышленнику через `postMessage`.
  4. Кроме того, в `loader/index.ts` фрейм создаётся с `sandbox="allow-scripts allow-same-origin allow-forms"`. Поскольку `/widget/` и панель управления `/` находятся на одном источнике `${server}`, флаг `allow-same-origin` снимает изоляцию песочницы браузера, открывая доступ к cookie и хранилищу домена панели.
* **Исправление:**
  1. В CSP для `/widget/` отдавать `frame-ancestors` со списком доверенных доменов конкретного сайта (`site.origins`).
  2. В [`frame/main.tsx`](file:///var/tmp/osc-review-1skfvuuz/apps/widget/src/frame/main.tsx#L7) валидировать `parentOrigin` по белому списку из `/config` (`config.site.origins`), запретить использование `*` и пустых строк.
  3. Хостить виджет на отдельном изолированном поддомене (например, `widget.domain.tld`), либо убрать `allow-same-origin` из `sandbox`, взаимодействуя с API через Bearer-токен без разделения origin с дашбордом.

---

### 4. Утеря rotated refresh credentials и отказ провайдера после удаления временного каталога (High)

* **Файл:** [`packages/adapters/src/ai/cli.ts`](file:///var/tmp/osc-review-1skfvuuz/packages/adapters/src/ai/cli.ts) (строки 117–124, 192–195)
* **Категория:** `Copy OAuth auth per-run и потеря rotated refresh credentials`
* **Сценарий воспроизведения:**
  1. При каждом вызове `generate()` файл `this.profile.authFile` копируется во временную директорию: `copyFile(this.profile.authFile, join(home, "auth.json"))`.
  2. Дочерний CLI-процесс (`codex` или `grok`) работает в изолированном каталоге. Когда срок жизни OAuth access token истекает, CLI выполняет ротацию токена.
  3. По протоколу OAuth 2.0 (Refresh Token Rotation) сервер авторизации возвращает новую пару токенов (access token + новый refresh token) и немедленно инвалидирует предыдущий refresh token.
  4. CLI записывает обновлённые токены в `join(home, "auth.json")`.
  5. В блоке `finally` метода `generate()` временный каталог удаляется:
     ```typescript
     if (directory) await rm(directory, { recursive: true, force: true });
     ```
  6. В исходном файле `this.profile.authFile` остаётся старый, уже отозванный refresh token. При следующем запуске CLI получает ошибку `invalid_grant` / `AUTH_UNAVAILABLE`, что приводит к полному отказу AI-провайдера.
  7. При параллельных запросах (`concurrency` до 16) несколько копий пытаются одновременно использовать один и тот же одноразовый refresh token.
* **Безопасное решение:**
  1. **Синхронизация обновлённых учётных данных:** перед удалением `directory` в `finally` проверять хэш/mtime `join(home, "auth.json")`. Если файл изменился, выполнять атомарную запись обратно в `this.profile.authFile` (через запись во временный файл в том же каталоге с `0o600` и вызов `rename()`).
  2. **Защита от состояния гонки:** использовать межпроцессную блокировку (`file lock` через `fs.open` с флагом `O_EXCL` или библиотеку с `flock`) вокруг операций копирования, выполнения CLI и обратной синхронизации `auth.json`.
  3. **Архитектурная альтернатива:** вынести управление OAuth-токенами в локальный сервис-демон (токен-менеджер), который централизованно обновляет токен и предоставляет CLI только готовый валидный access token (например, через environment variable или кратковременный файл), исключая ротацию токенов внутри дочерних CLI.

---

### 5. Раскрытие PII и текста сообщений посетителя в аргументах процесса Grok CLI (Medium)

* **Файл:** [`packages/adapters/src/ai/cli.ts`](file:///var/tmp/osc-review-1skfvuuz/packages/adapters/src/ai/cli.ts) (строки 152–171)
* **Категория:** `bounded CLI without tools / no secrets in child env`
* **Сценарий воспроизведения:**
  1. В отличие от ветки `codex`, где промпт безопасно передаётся через `stdin` (`child.stdin.end(prompt)`), для профайла `grok` аргументы формируются как:
     ```typescript
     args = [
       ...,
       "-p",
       prompt,
     ];
     ```
  2. Строка `prompt` содержит `"DATA:\n" + JSON.stringify(input)` размером до 80 000 байт, куда входят вопросы посетителя и полная история диалога (включая возможные персональные данные, телефоны, email и токены, введённые пользователем в чат).
  3. В Linux аргументы командной строки всех процессов видны в открытом виде любому пользователю системы через псевдофайловую систему `/proc/<pid>/cmdline`, а также утилиты мониторинга (`ps aux`, `top`, htop, auditd).
* **Исправление:**
  Не передавать тело промпта с историей диалога через аргументы командной строки. Передавать входные данные через `stdin` (передав `-` или настроив чтение из потока) либо записывать промпт во временный файл внутри каталога профиля с правами `0o600` (`join(directory, "prompt.txt")`) и передавать аргумент `--prompt-file`, удаляя файл вместе с каталогом в `finally`.

---

### Итоговая сводка проверок

| Требование / Область проверки | Статус | Замечание |
| :--- | :---: | :--- |
| **Изоляция iframe и token postMessage** | ⚠️ Уязвимость | **Замечание 3:** невалидированный `parentOrigin` и отсутствие `frame-ancestors`. |
| **Потерянный ACK и идемпотентность** | ⚠️ Ошибка | **Замечание 2:** блокировка UI при сбое сети и отсутствие `Idempotency-Key` для сообщений. |
| **Logout / draft privacy** | ⚠️ Уязвимость | **Замечание 1:** потеря флага `visibility` при сохранении/восстановлении черновика заметки. |
| **Bounded CLI without tools** | ✅ Корректно | Инструменты корректно заблокированы флагами `--disable`, `--deny "*"`, а события инструментов отсекаются `TOOLS_ATTEMPTED`. |
| **No secrets in child env** | ⚠️ Замечание | Переменные окружения изолированы, но в **Замечании 5** текст промпта с PII утекает через `argv` Grok CLI. |
| **Timeouts kill group** | ✅ Корректно | Использование `detached: true` и `process.kill(-child.pid, "SIGKILL")` гарантированно завершает всю группу процессов. |
| **Rotated OAuth refresh credentials** | ⚠️ Ошибка | **Замечание 4:** удаление временного каталога уничтожает обновлённый refresh token. |
