import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Link } from "react-router-dom";
import { api, post } from "./api.js";

const en = {
  ownership: "Workspace ownership",
  target: "New owner",
  password: "Confirm your password",
  request: "Create transfer",
  accept: "Accept ownership",
  token: "Transfer token",
  once: "Save this transfer token and share it privately with the selected member. It expires in 24 hours.",
  hide: "Hide secret",
  cancel: "Cancel transfer",
  accepted: "Ownership transferred",
  security:
    "Set up and verify your authenticator before accepting ownership in SaaS.",
  securityLink: "Account security",
  error:
    "Could not complete this action. Check your password and current permissions, then try again.",
  pending: "Pending transfers",
  loading: "Loading…",
  member: "Member",
  telegram: "Telegram notifications",
  unavailable: "Telegram is not configured",
  private: "Connect my Telegram",
  group: "Connect a group",
  connect: "Open Telegram",
  code: "One-time connection code",
  expiry: "Connection code expires at",
  disconnect: "Disconnect",
  privateKind: "Personal chat",
  groupKind: "Workspace group",
  hint: "Only event notifications and a dashboard link are sent. Conversations are viewed after signing in.",
  empty: "No connections",
  transferHint:
    "The new owner must be an active member. Accept pending invitations before starting a transfer.",
};
const ru: Record<keyof typeof en, string> = {
  ownership: "Владелец пространства",
  target: "Новый владелец",
  password: "Подтвердите пароль",
  request: "Создать передачу",
  accept: "Принять владение",
  token: "Токен передачи",
  once: "Сохраните токен и передайте его лично выбранному сотруднику. Он действует 24 часа.",
  hide: "Скрыть секрет",
  cancel: "Отменить передачу",
  accepted: "Владелец изменён",
  security:
    "В SaaS настройте и подтвердите аутентификатор перед принятием владения.",
  securityLink: "Безопасность аккаунта",
  error:
    "Не удалось выполнить действие. Проверьте пароль и текущие права, затем повторите.",
  pending: "Ожидающие передачи",
  loading: "Загружаем…",
  member: "Сотрудник",
  telegram: "Уведомления Telegram",
  unavailable: "Telegram не настроен",
  private: "Подключить мой Telegram",
  group: "Подключить группу",
  connect: "Открыть Telegram",
  code: "Одноразовый код подключения",
  expiry: "Код подключения действует до",
  disconnect: "Отключить",
  privateKind: "Личный чат",
  groupKind: "Группа пространства",
  hint: "Отправляются только события и ссылка на кабинет. Переписка доступна после входа.",
  empty: "Подключений пока нет",
  transferHint:
    "Новый владелец должен быть действующим сотрудником. Перед передачей нужно принять ожидающее приглашение.",
};
type Workspace = { id: string; role: string; membership_id?: string };
function useWords() {
  return useTranslation().i18n.language.startsWith("ru") ? ru : en;
}
export function OwnershipPage({ workspace: w }: { workspace: Workspace }) {
  const t = useWords(),
    client = useQueryClient(),
    prefix = `/api/v1/workspaces/${w.id}/ownership`;
  const members = useQuery<{
    items: { id: string; role: string; state: string }[];
  }>({
    queryKey: ["ownership-members", w.id],
    queryFn: () => api(`/api/v1/workspaces/${w.id}/memberships`),
    enabled: w.role === "owner",
  });
  const pending = useQuery<{
    items: { id: string; target_membership_id: string; expires_at: string }[];
  }>({
    queryKey: ["ownership-transfers", w.id],
    queryFn: () => api(`${prefix}/transfers`),
    enabled: w.role === "owner",
  });
  const [secret, setSecret] = useState<string>(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(false),
    [accepted, setAccepted] = useState(false);
  async function action(run: () => Promise<void>) {
    setSecret(undefined);
    setError(false);
    setAccepted(false);
    setBusy(true);
    try {
      await run();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="settings-page">
      <h1>{t.ownership}</h1>
      <p>{t.transferHint}</p>
      {w.role === "owner" && (
        <>
          <form
            className="settings-card"
            onSubmit={(event) => {
              event.preventDefault();
              const form = event.currentTarget,
                data = new FormData(form);
              form.reset();
              void action(async () => {
                const result = await post(`${prefix}/transfers`, {
                  target_membership_id: data.get("target"),
                  password: data.get("password"),
                });
                setSecret(result.token);
                await client.invalidateQueries({
                  queryKey: ["ownership-transfers", w.id],
                });
              });
            }}
          >
            <label>
              {t.target}
              <select
                name="target"
                aria-label={t.target}
                required
                disabled={busy || !members.data}
              >
                <option value="">—</option>
                {members.data?.items
                  .filter(
                    (m) => m.state === "active" && m.id !== w.membership_id,
                  )
                  .map((m) => (
                    <option key={m.id} value={m.id}>
                      {t.member} {m.id} ({m.role})
                    </option>
                  ))}
              </select>
            </label>
            <label>
              {t.password}
              <input
                name="password"
                type="password"
                autoComplete="current-password"
                required
                disabled={busy}
                maxLength={256}
              />
            </label>
            <button type="submit" disabled={busy || !members.data}>
              {t.request}
            </button>
          </form>
          {secret && (
            <section className="settings-card">
              <p>{t.once}</p>
              <textarea readOnly value={secret} aria-label={t.once} />
              <button type="button" onClick={() => setSecret(undefined)}>
                {t.hide}
              </button>
            </section>
          )}
          <section className="settings-card">
            <h2>{t.pending}</h2>
            {pending.data?.items.map((item) => (
              <p key={item.id}>
                {item.target_membership_id} · {item.expires_at}{" "}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() =>
                    void action(async () => {
                      await api(`${prefix}/transfers/${item.id}`, {
                        method: "DELETE",
                      });
                      await client.invalidateQueries({
                        queryKey: ["ownership-transfers", w.id],
                      });
                    })
                  }
                >
                  {t.cancel}
                </button>
              </p>
            ))}
          </section>
        </>
      )}
      <form
        className="settings-card"
        onSubmit={(event) => {
          event.preventDefault();
          const form = event.currentTarget,
            data = new FormData(form);
          form.reset();
          void action(async () => {
            await post(`${prefix}/accept`, {
              token: data.get("token"),
              password: data.get("password"),
            });
            setAccepted(true);
            await client.invalidateQueries({ queryKey: ["workspaces"] });
            await client.invalidateQueries({ queryKey: ["account-security"] });
          });
        }}
      >
        <label>
          {t.token}
          <input
            name="token"
            autoComplete="off"
            required
            pattern="osc_owner_[A-Za-z0-9_-]{43}"
            maxLength={53}
            disabled={busy}
          />
        </label>
        <label>
          {t.password}
          <input
            name="password"
            type="password"
            autoComplete="current-password"
            required
            maxLength={256}
            disabled={busy}
          />
        </label>
        <button type="submit" disabled={busy}>
          {t.accept}
        </button>
        <p>
          {t.security} <Link to="/security">{t.securityLink}</Link>
        </p>
      </form>
      {accepted && <p role="status">{t.accepted}</p>}
      {(error || members.isError || pending.isError) && (
        <p role="alert">{t.error}</p>
      )}
    </div>
  );
}
export function TelegramConnections({
  workspace: w,
}: {
  workspace: Workspace;
}) {
  const t = useWords(),
    client = useQueryClient(),
    key = ["telegram-connections", w.id],
    prefix = `/api/v1/workspaces/${w.id}/telegram`;
  const query = useQuery<{
    available: boolean;
    items: {
      id: string;
      kind: "private" | "group";
      chat_type: string;
      revoked_at: string | null;
    }[];
  }>({ queryKey: key, queryFn: () => api(prefix), refetchInterval: 10000 });
  const [once, setOnce] = useState<{
      code: string;
      link: string;
      expires_at: string;
    }>(),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(false);
  async function connect(kind: "private" | "group") {
    setOnce(undefined);
    setError(false);
    setBusy(true);
    try {
      setOnce(await post(`${prefix}/codes`, { kind }));
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="settings-card">
      <h2>{t.telegram}</h2>
      <p>{t.hint}</p>
      {query.data?.available ? (
        <>
          <button
            type="button"
            disabled={busy}
            onClick={() => void connect("private")}
          >
            {t.private}
          </button>
          {w.role !== "agent" && (
            <button
              type="button"
              disabled={busy}
              onClick={() => void connect("group")}
            >
              {t.group}
            </button>
          )}
        </>
      ) : (
        <p>{query.isPending ? t.loading : t.unavailable}</p>
      )}
      {once && (
        <div>
          <label>
            {t.code}
            <input readOnly value={once.code} />
          </label>
          <p>
            {t.expiry} {once.expires_at}
          </p>
          <a href={once.link} target="_blank" rel="noreferrer">
            {t.connect}
          </a>
          <button type="button" onClick={() => setOnce(undefined)}>
            {t.hide}
          </button>
        </div>
      )}
      {query.data?.items
        .filter((item) => !item.revoked_at)
        .map((item) => (
          <p key={item.id}>
            {item.kind === "private" ? t.privateKind : t.groupKind}{" "}
            <button
              type="button"
              disabled={busy}
              onClick={async () => {
                setOnce(undefined);
                setBusy(true);
                setError(false);
                try {
                  await api(`${prefix}/${item.id}`, { method: "DELETE" });
                  await client.invalidateQueries({ queryKey: key });
                } catch {
                  setError(true);
                } finally {
                  setBusy(false);
                }
              }}
            >
              {t.disconnect}
            </button>
          </p>
        ))}
      {error || query.isError ? <p role="alert">{t.error}</p> : null}
    </section>
  );
}
