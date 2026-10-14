import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ApiError, api, post } from "./api.js";

type Source = { id: string; title: string; version: number };
const en = {
  title: "Archived sources",
  hint: "Permanent deletion frees space. Sources referenced by AI answers or imports are retained. This cannot be undone.",
  password: "Confirm your password",
  confirm: "I understand this is permanent",
  remove: "Delete permanently",
  load: "Could not load archived sources.",
  failed: "Could not delete this source. Refresh and try again.",
  referenced:
    "This source is referenced by AI answers or imports and must be retained.",
  reauth: "The password was not accepted.",
  stale: "This source changed. Review the refreshed list and try again.",
};
const ru: Record<keyof typeof en, string> = {
  title: "Архивные источники",
  hint: "Удаление навсегда освобождает место. Источники, используемые в ответах ИИ или импортах, сохраняются. Отменить удаление нельзя.",
  password: "Подтвердите пароль",
  confirm: "Я понимаю, что это необратимо",
  remove: "Удалить навсегда",
  load: "Не удалось загрузить архивные источники.",
  failed: "Не удалось удалить источник. Обновите страницу и повторите попытку.",
  referenced:
    "Источник используется в ответах ИИ или импортах и должен сохраняться.",
  reauth: "Пароль не принят.",
  stale:
    "Источник изменился. Проверьте обновлённый список и повторите попытку.",
};

function ArchivedSource({
  source,
  prefix,
  workspaceId,
}: {
  source: Source;
  prefix: string;
  workspaceId: string;
}) {
  const { i18n } = useTranslation();
  const text = i18n.language.startsWith("ru") ? ru : en;
  const client = useQueryClient();
  const passwordField = useId();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<keyof typeof en>();
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function remove(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy) return;
    const form = event.currentTarget;
    const password = String(new FormData(form).get(passwordField) ?? "");
    form.reset();
    setBusy(true);
    setError(undefined);
    try {
      // Keep the password out of mutation caches, state and browser storage.
      await post(`${prefix}/knowledge/${source.id}/purge`, {
        expected_version: source.version,
        password,
      });
      await client.invalidateQueries({
        queryKey: ["knowledge-archived", workspaceId, prefix],
      });
      await client.invalidateQueries({ queryKey: ["usage", workspaceId] });
    } catch (failure) {
      if (mounted.current) {
        const code = failure instanceof ApiError ? failure.code : "";
        setError(
          code === "KNOWLEDGE_REFERENCED"
            ? "referenced"
            : code === "REAUTH_REQUIRED"
              ? "reauth"
              : code === "VERSION_CONFLICT"
                ? "stale"
                : "failed",
        );
      }
      void client.invalidateQueries({
        queryKey: ["knowledge-archived", workspaceId, prefix],
      });
    } finally {
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <article className="site-card">
      <h3>{source.title}</h3>
      <form onSubmit={remove}>
        <label>
          {text.password}
          <input
            type="password"
            id={passwordField}
            name={passwordField}
            autoComplete={`section-${source.id} current-password`}
            required
            maxLength={256}
            disabled={busy}
          />
        </label>
        <label>
          <input type="checkbox" required disabled={busy} />
          {text.confirm}
        </label>
        <button type="submit" disabled={busy}>
          {text.remove}
        </button>
      </form>
      {error && <p role="alert">{text[error]}</p>}
    </article>
  );
}

export function ArchivedKnowledge({
  prefix,
  workspaceId,
}: {
  prefix: string;
  workspaceId: string;
}) {
  const { i18n } = useTranslation();
  const text = i18n.language.startsWith("ru") ? ru : en;
  const archived = useQuery({
    queryKey: ["knowledge-archived", workspaceId, prefix],
    queryFn: () => api<{ items: Source[] }>(`${prefix}/knowledge/archived`),
  });
  return (
    <section aria-label={text.title}>
      <h2>{text.title}</h2>
      <p>{text.hint}</p>
      {archived.isError && <p role="alert">{text.load}</p>}
      {archived.data?.items.map((source) => (
        <ArchivedSource
          key={`${prefix}:${source.id}:${source.version}`}
          source={source}
          prefix={prefix}
          workspaceId={workspaceId}
        />
      ))}
    </section>
  );
}
