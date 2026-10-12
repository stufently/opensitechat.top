import { useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  API_TOKEN_SCOPES,
  WEBHOOK_EVENT_TYPES,
  type APITokenScope,
  type WebhookEventType,
  type WebhookEndpoint,
  type WebhookInput,
} from "../../../packages/contracts/src/integrations.js";
import { api, post } from "./api.js";

type Token = {
  id: string;
  name: string;
  scopes: APITokenScope[];
  expires_at: string;
  revoked_at: string | null;
};
type Delivery = {
  id: string;
  event_id: string;
  event_type: string;
  state: string;
  attempts: number;
  last_error: string | null;
};
const english = {
  title: "Integrations",
  tokens: "API tokens",
  name: "Token name",
  days: "Lifetime, days",
  scopes: "Access scopes",
  create: "Create",
  revoke: "Revoke",
  webhooks: "Webhooks",
  url: "Receiver HTTPS URL",
  events: "Events",
  body: "Include public message text",
  bodyHint: "Private notes, contacts and attachments are excluded.",
  save: "Save",
  cancel: "Cancel",
  edit: "Edit",
  remove: "Delete",
  rotate: "Rotate secret",
  once: "This secret is shown once. Save it before closing.",
  copy: "Copy",
  hide: "Hide secret",
  expires: "Expires",
  overlap: "Previous secret valid until",
  enabled: "Enabled",
  paused: "Paused",
  deliveries: "Webhook deliveries",
  retry: "Retry delivery",
  state: "State",
  attempts: "Attempts",
  error: "The request failed. Check the list and your access before retrying.",
  empty: "No records yet",
  busy: "Please wait…",
  docs: "API documentation",
};
const russian: typeof english = {
  title: "Интеграции",
  tokens: "API-токены",
  name: "Название токена",
  days: "Срок, дней",
  scopes: "Права доступа",
  create: "Создать",
  revoke: "Отозвать",
  webhooks: "Вебхуки",
  url: "HTTPS-адрес получателя",
  events: "События",
  body: "Включать текст публичных сообщений",
  bodyHint: "Приватные заметки, контакты и вложения не передаются.",
  save: "Сохранить",
  cancel: "Отмена",
  edit: "Изменить",
  remove: "Удалить",
  rotate: "Сменить секрет",
  once: "Секрет показан один раз. Сохраните его перед закрытием.",
  copy: "Скопировать",
  hide: "Скрыть секрет",
  expires: "Истекает",
  overlap: "Старый секрет действителен до",
  enabled: "Включён",
  paused: "Приостановлен",
  deliveries: "Доставка вебхуков",
  retry: "Повторить доставку",
  state: "Состояние",
  attempts: "Попытки",
  error:
    "Запрос не выполнен. Проверьте список и доступ перед повторной попыткой.",
  empty: "Пока нет записей",
  busy: "Подождите…",
  docs: "Документация API",
};

export function IntegrationsPage({ workspace }: { workspace: { id: string } }) {
  const { i18n } = useTranslation();
  const t = i18n.language.startsWith("ru") ? russian : english;
  const client = useQueryClient();
  const prefix = `/api/v1/workspaces/${workspace.id}`;
  const tokens = useQuery<{ items: Token[] }>({
    queryKey: ["integration-tokens", workspace.id],
    queryFn: () => api(`${prefix}/api-tokens`),
  });
  const hooks = useQuery<{ items: WebhookEndpoint[] }>({
    queryKey: ["integration-webhooks", workspace.id],
    queryFn: () => api(`${prefix}/webhooks`),
  });
  const deliveries = useQuery<{ items: Delivery[] }>({
    queryKey: ["integration-deliveries", workspace.id],
    queryFn: () => api(`${prefix}/webhook-deliveries`),
    refetchInterval: 10000,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(false);
  const [secret, setSecret] = useState("");
  const [scopes, setScopes] = useState<APITokenScope[]>(["conversations:read"]);
  const [editing, setEditing] = useState<WebhookEndpoint | null>(null);
  const [editorVersion, setEditorVersion] = useState(0);
  const retries = useRef(new Map<string, string>());
  async function refresh() {
    await Promise.all(
      [
        "integration-tokens",
        "integration-webhooks",
        "integration-deliveries",
      ].map((key) =>
        client.invalidateQueries({ queryKey: [key, workspace.id] }),
      ),
    );
  }
  async function run(action: () => Promise<void>) {
    setBusy(true);
    setError(false);
    setSecret("");
    try {
      await action();
      await refresh();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  async function issue(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget,
      data = new FormData(form);
    await run(async () => {
      const result = await post(`${prefix}/api-tokens`, {
        name: data.get("name"),
        expires_in_days: Number(data.get("days")),
        scopes,
      });
      setSecret(result.token);
      form.reset();
      setScopes(["conversations:read"]);
    });
  }
  return (
    <div className="content">
      <h1>{t.title}</h1>
      <a href="/api/v1/openapi" target="_blank" rel="noreferrer">
        {t.docs}
      </a>
      {(error || tokens.isError || hooks.isError || deliveries.isError) && (
        <p role="alert">{t.error}</p>
      )}
      {secret && (
        <section aria-label={t.once}>
          <p>{t.once}</p>
          <input
            aria-label={t.once}
            value={secret}
            readOnly
            onFocus={(event) => event.currentTarget.select()}
          />
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard
                .writeText(secret)
                .catch(() => setError(true));
            }}
          >
            {t.copy}
          </button>
          <button type="button" onClick={() => setSecret("")}>
            {t.hide}
          </button>
        </section>
      )}
      <section>
        <h2>{t.tokens}</h2>
        <form onSubmit={issue}>
          <label>
            {t.name}
            <input name="name" required maxLength={120} />
          </label>
          <label>
            {t.days}
            <input
              name="days"
              type="number"
              min={1}
              max={365}
              defaultValue={90}
              required
            />
          </label>
          <fieldset>
            <legend>{t.scopes}</legend>
            {API_TOKEN_SCOPES.map((scope) => (
              <label key={scope}>
                <input
                  type="checkbox"
                  checked={scopes.includes(scope)}
                  onChange={(event) => {
                    const checked = event.currentTarget.checked;
                    setScopes((old) =>
                      checked
                        ? [...old, scope]
                        : old.filter((value) => value !== scope),
                    );
                  }}
                />
                {scope}
              </label>
            ))}
          </fieldset>
          <button type="submit" disabled={busy || scopes.length === 0}>
            {busy ? t.busy : t.create}
          </button>
        </form>
        <ul>
          {tokens.data?.items.map((token) => (
            <li key={token.id}>
              <strong>{token.name}</strong> · {token.scopes.join(", ")} ·{" "}
              {t.expires}:{" "}
              {new Date(token.expires_at).toLocaleString(i18n.language)}
              <button
                type="button"
                disabled={busy || !!token.revoked_at}
                onClick={() =>
                  void run(async () => {
                    await api(`${prefix}/api-tokens/${token.id}`, {
                      method: "DELETE",
                    });
                  })
                }
              >
                {t.revoke}
              </button>
            </li>
          ))}
        </ul>
        {tokens.data?.items.length === 0 && <p>{t.empty}</p>}
      </section>
      <section>
        <h2>{t.webhooks}</h2>
        <WebhookEditor
          key={editing?.id ?? `new-${editorVersion}`}
          endpoint={editing}
          labels={t}
          busy={busy}
          cancel={() => setEditing(null)}
          save={(input) =>
            run(async () => {
              const result = editing
                ? await api(`${prefix}/webhooks/${editing.id}`, {
                    method: "PATCH",
                    body: JSON.stringify({
                      ...input,
                      expected_version: editing.version,
                    }),
                  })
                : await post(`${prefix}/webhooks`, input);
              if (result.secret) setSecret(result.secret);
              setEditing(null);
              setEditorVersion((value) => value + 1);
            })
          }
        />
        <ul>
          {hooks.data?.items.map((endpoint) => (
            <li key={endpoint.id}>
              <strong>{endpoint.url}</strong> ·{" "}
              {endpoint.event_types.join(", ")} ·{" "}
              {endpoint.enabled ? t.enabled : t.paused}
              {endpoint.previous_valid_until &&
                Date.parse(endpoint.previous_valid_until) > Date.now() && (
                  <p>
                    {t.overlap}:{" "}
                    {new Date(endpoint.previous_valid_until).toLocaleString(
                      i18n.language,
                    )}
                  </p>
                )}
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  setSecret("");
                  setEditing(endpoint);
                }}
              >
                {t.edit}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await api(`${prefix}/webhooks/${endpoint.id}`, {
                      method: "PATCH",
                      body: JSON.stringify({
                        expected_version: endpoint.version,
                        enabled: !endpoint.enabled,
                      }),
                    });
                  })
                }
              >
                {endpoint.enabled ? t.paused : t.enabled}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const result = await post(
                      `${prefix}/webhooks/${endpoint.id}/rotate`,
                      { expected_version: endpoint.version },
                    );
                    setSecret(result.secret);
                  })
                }
              >
                {t.rotate}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    await api(`${prefix}/webhooks/${endpoint.id}`, {
                      method: "DELETE",
                      body: JSON.stringify({
                        expected_version: endpoint.version,
                      }),
                    });
                    if (editing?.id === endpoint.id) setEditing(null);
                  })
                }
              >
                {t.remove}
              </button>
            </li>
          ))}
        </ul>
        {hooks.data?.items.length === 0 && <p>{t.empty}</p>}
      </section>
      <section>
        <h2>{t.deliveries}</h2>
        <table>
          <thead>
            <tr>
              <th>{t.events}</th>
              <th>{t.state}</th>
              <th>{t.attempts}</th>
              <th>{t.retry}</th>
            </tr>
          </thead>
          <tbody>
            {deliveries.data?.items.map((delivery) => (
              <tr key={delivery.id} data-delivery-id={delivery.id}>
                <td>
                  {delivery.event_type}
                  <br />
                  {delivery.event_id}
                </td>
                <td>
                  {delivery.state}
                  {delivery.last_error && <span> · {delivery.last_error}</span>}
                </td>
                <td>{delivery.attempts}</td>
                <td>
                  {delivery.state === "dead" && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void run(async () => {
                          const idempotencyKey =
                            retries.current.get(delivery.id) ??
                            crypto.randomUUID();
                          retries.current.set(delivery.id, idempotencyKey);
                          await post(
                            `${prefix}/webhook-deliveries/${delivery.id}/retry`,
                            { idempotency_key: idempotencyKey },
                          );
                          retries.current.delete(delivery.id);
                        })
                      }
                    >
                      {t.retry}
                    </button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {deliveries.data?.items.length === 0 && <p>{t.empty}</p>}
      </section>
    </div>
  );
}

function WebhookEditor({
  endpoint,
  labels,
  busy,
  save,
  cancel,
}: {
  endpoint: WebhookEndpoint | null;
  labels: typeof english;
  busy: boolean;
  save: (input: WebhookInput) => Promise<void>;
  cancel: () => void;
}) {
  const [events, setEvents] = useState<WebhookEventType[]>(
    endpoint?.event_types ?? ["message.created"],
  );
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    await save({
      url: String(data.get("url")),
      event_types: events,
      include_body: data.has("include_body"),
    });
  }
  return (
    <form onSubmit={submit}>
      <label>
        {labels.url}
        <input
          name="url"
          type="url"
          required
          maxLength={2048}
          defaultValue={endpoint?.url ?? ""}
        />
      </label>
      <fieldset>
        <legend>{labels.events}</legend>
        {WEBHOOK_EVENT_TYPES.map((type) => (
          <label key={type}>
            <input
              type="checkbox"
              checked={events.includes(type)}
              onChange={(event) => {
                const checked = event.currentTarget.checked;
                setEvents((old) =>
                  checked
                    ? [...old, type]
                    : old.filter((value) => value !== type),
                );
              }}
            />
            {type}
          </label>
        ))}
      </fieldset>
      <label>
        <input
          name="include_body"
          type="checkbox"
          defaultChecked={endpoint?.include_body ?? false}
        />
        {labels.body}
      </label>
      <p>{labels.bodyHint}</p>
      <button type="submit" disabled={busy || events.length === 0}>
        {endpoint ? labels.save : labels.create}
      </button>
      {endpoint && (
        <button type="button" disabled={busy} onClick={cancel}>
          {labels.cancel}
        </button>
      )}
    </form>
  );
}
