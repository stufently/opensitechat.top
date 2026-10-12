/** biome-ignore-all lint/suspicious/noArrayIndexKey: Controlled starter slots preserve focused inputs and have no stored identity. */
import { useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api } from "../../api.js";
import type { Engagement } from "../../../../../packages/domain/src/sites/engagement.js";
export function EngagementEditor({
  workspaceId,
  siteId,
}: {
  workspaceId: string;
  siteId: string;
}) {
  const { i18n } = useTranslation(),
    ru = i18n.language.startsWith("ru");
  const t = ru
    ? {
        title: "Начало диалога",
        hint: "До трёх кнопок с видимым текстом. Приглашение требует отдельного согласия посетителя.",
        label: "Название кнопки",
        text: "Текст сообщения",
        add: "Добавить кнопку",
        remove: "Убрать кнопку",
        enabled: "Включить приглашение",
        path: "Префикс пути",
        delay: "Задержка, сек.",
        invite: "Текст приглашения",
        save: "Сохранить",
        reload: "Загрузить актуальные настройки",
        error:
          "Не удалось сохранить. Проверьте поля; при конфликте загрузите актуальные настройки.",
        saved: "Сохранено",
      }
    : {
        title: "Conversation starters",
        hint: "Up to three buttons with visible message text. Invitations require separate visitor consent.",
        label: "Button label",
        text: "Message text",
        add: "Add starter",
        remove: "Remove starter",
        enabled: "Enable invitation",
        path: "Path prefix",
        delay: "Delay in seconds",
        invite: "Invitation text",
        save: "Save",
        reload: "Reload current settings",
        error:
          "Could not save. Check fields; reload current settings after a conflict.",
        saved: "Saved",
      };
  const path = `/api/v1/workspaces/${workspaceId}/sites/${siteId}/engagement`;
  const settings = useQuery({
    queryKey: ["engagement", workspaceId, siteId],
    queryFn: () => api<{ version: number; settings: Engagement }>(path),
    refetchOnWindowFocus: false,
  });
  const [draft, setDraft] = useState<Engagement>(),
    [version, setVersion] = useState(0),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(false),
    [saved, setSaved] = useState(false);
  useEffect(() => {
    if (settings.data) {
      setDraft(structuredClone(settings.data.settings));
      setVersion(settings.data.version);
    }
  }, [settings.data]);
  if (!draft) return settings.error ? <p role="alert">{t.error}</p> : null;
  const rule = draft.invitation ?? {
    enabled: false,
    path_prefix: "/",
    delay_seconds: 30,
    text: ru ? "Нужна помощь?" : "Need help?",
  };
  function patchRule(patch: Partial<typeof rule>) {
    setDraft({ ...draft!, invitation: { ...rule, ...patch } });
    setSaved(false);
  }
  return (
    <details className="engagement-editor">
      <summary>{t.title}</summary>
      <p>{t.hint}</p>
      <form
        onSubmit={async (event) => {
          event.preventDefault();
          if (busy) return;
          setBusy(true);
          setError(false);
          setSaved(false);
          try {
            const next = await api<{ version: number; settings: Engagement }>(
              path,
              {
                method: "PUT",
                body: JSON.stringify({
                  expected_version: version,
                  settings: draft,
                }),
              },
            );
            setVersion(next.version);
            setDraft(next.settings);
            setSaved(true);
          } catch {
            setError(true);
          } finally {
            setBusy(false);
          }
        }}
      >
        <fieldset disabled={busy}>
          {draft.starters.map((starter, index) => (
            <div key={index}>
              <label>
                {t.label}
                <input
                  required
                  maxLength={60}
                  value={starter.label}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      starters: draft.starters.map((s, i) =>
                        i === index ? { ...s, label: e.target.value } : s,
                      ),
                    })
                  }
                />
              </label>
              <label>
                {t.text}
                <textarea
                  aria-label={t.text}
                  required
                  maxLength={8000}
                  value={starter.text}
                  onChange={(e) =>
                    setDraft({
                      ...draft,
                      starters: draft.starters.map((s, i) =>
                        i === index ? { ...s, text: e.target.value } : s,
                      ),
                    })
                  }
                />
              </label>
              <button
                type="button"
                onClick={() =>
                  setDraft({
                    ...draft,
                    starters: draft.starters.filter((_, i) => i !== index),
                  })
                }
              >
                {t.remove}
              </button>
            </div>
          ))}
          <button
            type="button"
            disabled={draft.starters.length >= 3}
            onClick={() =>
              setDraft({
                ...draft,
                starters: [...draft.starters, { label: "", text: "" }],
              })
            }
          >
            {t.add}
          </button>
          <label>
            <input
              type="checkbox"
              checked={rule.enabled}
              onChange={(e) => patchRule({ enabled: e.target.checked })}
            />
            {t.enabled}
          </label>
          <label>
            {t.path}
            <input
              value={rule.path_prefix}
              maxLength={2048}
              required
              onChange={(e) => patchRule({ path_prefix: e.target.value })}
            />
          </label>
          <label>
            {t.delay}
            <input
              type="number"
              min={15}
              max={120}
              required
              value={rule.delay_seconds}
              onChange={(e) =>
                patchRule({ delay_seconds: Number(e.target.value) })
              }
            />
          </label>
          <label>
            {t.invite}
            <textarea
              aria-label={t.invite}
              value={rule.text}
              maxLength={240}
              required
              onChange={(e) => patchRule({ text: e.target.value })}
            />
          </label>
          <button type="submit">{t.save}</button>
          <button
            type="button"
            onClick={() => {
              setError(false);
              setSaved(false);
              void settings.refetch();
            }}
          >
            {t.reload}
          </button>
        </fieldset>
      </form>
      {error && <p role="alert">{t.error}</p>}
      {saved && <p role="status">{t.saved}</p>}
    </details>
  );
}
