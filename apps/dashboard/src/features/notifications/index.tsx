/** biome-ignore-all lint/suspicious/noArrayIndexKey: Controlled interval slots have no stored server identity; editing times must preserve focused inputs. */
import { useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api, post } from "../../api.js";
import { TelegramConnections } from "../../governance.js";

const en = {
  preferences: "Notification preferences",
  email: "Email notifications",
  push: "Browser notifications",
  telegram: "Telegram notifications",
  enable: "Enable browser notifications",
  pushHint: "Enable notifications here, then save your preferences.",
  unavailable: "This channel is not configured",
  unsupported: "Browser notifications need HTTPS and a supported browser",
  denied: "Notifications are blocked in your browser settings",
  quiet: "Quiet hours",
  quietTimezone: "Quiet hours timezone",
  quietStart: "Quiet hours start",
  quietEnd: "Quiet hours end",
  savePreferences: "Save preferences",
  savedPreferences: "Preferences saved",
  events: "Notify me about",
  message: "Visitor message",
  handoff: "Transfer to an operator",
  assigned: "Conversation assigned",
  slaBreach: "SLA breached (administrators)",
  slaEscalation: "SLA escalation (administrators)",
  available: "Available",
  unavailableOperator: "Unavailable",
  availability: "Operator availability",
  error:
    "Could not save. Your changes are kept; reload the current version and try again.",
  schedule: "Working hours",
  site: "Schedule site",
  scheduleTimezone: "Schedule timezone",
  start: "start",
  end: "end",
  open: "open",
  addInterval: "Add interval",
  remove: "Remove",
  exceptionDate: "Exception date",
  addClosed: "Add closed day",
  closed: "Closed",
  saveSchedule: "Save working hours",
  savedSchedule: "Working hours saved",
  readOnly: "Only an administrator can change working hours",
  monday: "Monday",
  tuesday: "Tuesday",
  wednesday: "Wednesday",
  thursday: "Thursday",
  friday: "Friday",
  saturday: "Saturday",
  sunday: "Sunday",
  deliveryLog: "Notification delivery log",
  empty: "No deliveries yet",
  retry: "Retry delivery",
  more: "Load more",
  channel: "Channel",
  event: "Event",
  state: "Status",
  attempts: "Attempts",
  midnight: "Use 24:00 for midnight at the end of the day",
  reload: "Reload current version",
  loading: "Loading…",
};
const ru: Record<keyof typeof en, string> = {
  preferences: "Настройки уведомлений",
  email: "Уведомления по email",
  push: "Уведомления браузера",
  telegram: "Уведомления Telegram",
  enable: "Включить уведомления браузера",
  pushHint: "Включите уведомления здесь, затем сохраните настройки.",
  unavailable: "Канал не настроен",
  unsupported: "Для уведомлений нужен HTTPS и поддерживаемый браузер",
  denied: "Уведомления заблокированы в настройках браузера",
  quiet: "Тихие часы",
  quietTimezone: "Часовой пояс тихих часов",
  quietStart: "Начало тихих часов",
  quietEnd: "Конец тихих часов",
  savePreferences: "Сохранить настройки",
  savedPreferences: "Настройки сохранены",
  events: "Уведомлять о событиях",
  message: "Сообщение посетителя",
  handoff: "Передача оператору",
  assigned: "Назначение диалога",
  slaBreach: "Нарушение SLA (администраторы)",
  slaEscalation: "Эскалация SLA (администраторы)",
  available: "Доступен",
  unavailableOperator: "Недоступен",
  availability: "Доступность оператора",
  error:
    "Не удалось сохранить. Изменения сохранены в форме; загрузите актуальную версию и повторите.",
  schedule: "Часы работы",
  site: "Сайт для расписания",
  scheduleTimezone: "Часовой пояс расписания",
  start: "начало",
  end: "конец",
  open: "открыто",
  addInterval: "Добавить интервал",
  remove: "Убрать",
  exceptionDate: "Дата исключения",
  addClosed: "Добавить выходной",
  closed: "Закрыто",
  saveSchedule: "Сохранить часы работы",
  savedSchedule: "Часы работы сохранены",
  readOnly: "Изменять часы работы может только администратор",
  monday: "Понедельник",
  tuesday: "Вторник",
  wednesday: "Среда",
  thursday: "Четверг",
  friday: "Пятница",
  saturday: "Суббота",
  sunday: "Воскресенье",
  deliveryLog: "Журнал уведомлений",
  empty: "Отправок пока нет",
  retry: "Повторить отправку",
  more: "Загрузить ещё",
  channel: "Канал",
  event: "Событие",
  state: "Статус",
  attempts: "Попытки",
  midnight: "24:00 означает полночь в конце дня",
  reload: "Загрузить актуальную версию",
  loading: "Загружаем…",
};
function useWords() {
  return useTranslation().i18n.language.startsWith("ru") ? ru : en;
}
type Workspace = { id: string; role: string };
type Presence = {
  available: boolean;
  last_seen_at: string | null;
  online: boolean;
};
type Preferences = {
  version: number;
  channels: { email: boolean; push: boolean; telegram?: boolean };
  event_types: string[];
  quiet_hours: { timezone: string; start: string; end: string } | null;
  capabilities: { email: boolean; push: boolean; telegram?: boolean };
  vapid_public_key: string | null;
  presence: Presence;
};
type Schedule = {
  version: number;
  timezone: string;
  weekly: { day: number; start: string; end: string }[];
  exceptions: { date: string; intervals: { start: string; end: string }[] }[];
};
const days = [
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
  "sunday",
] as const;

export function PresenceToggle({ workspace: w }: { workspace: Workspace }) {
  const words = useWords(),
    client = useQueryClient(),
    key = ["presence", w.id];
  const query = useQuery<Presence>({
    queryKey: key,
    queryFn: () => post(`/api/v1/workspaces/${w.id}/presence`, {}),
    refetchInterval: 25000,
  });
  const toggle = useMutation({
    mutationFn: () =>
      post(`/api/v1/workspaces/${w.id}/presence`, {
        available: !query.data?.available,
      }),
    onSuccess: (value) => client.setQueryData(key, value),
  });
  return (
    <div className="operator-presence">
      <button
        type="button"
        aria-label={words.availability}
        aria-pressed={query.data?.available === true}
        disabled={!query.data || toggle.isPending}
        onClick={() => toggle.mutate()}
      >
        {query.data?.available ? words.available : words.unavailableOperator}
      </button>
      {(query.isError || toggle.isError) && (
        <small role="alert">{words.error}</small>
      )}
    </div>
  );
}

function applicationKey(value: string) {
  const bytes = atob(value.replaceAll("-", "+").replaceAll("_", "/"));
  return Uint8Array.from(bytes, (char) => char.charCodeAt(0));
}

export function NotificationsPage({ workspace: w }: { workspace: Workspace }) {
  const words = useWords(),
    client = useQueryClient(),
    prefix = `/api/v1/workspaces/${w.id}`,
    key = ["notifications", w.id];
  const query = useQuery<Preferences>({
    queryKey: key,
    queryFn: () => api(`${prefix}/notifications`),
  });
  const [draft, setDraft] = useState<Preferences>(),
    [saved, setSaved] = useState(false),
    [pushError, setPushError] = useState<string>(),
    [pushBusy, setPushBusy] = useState(false);
  const value = draft ?? query.data;
  const change = (patch: Partial<Preferences>) => {
    if (value) setDraft({ ...value, ...patch });
    setSaved(false);
  };
  const save = useMutation({
    mutationFn: () =>
      api<Preferences>(`${prefix}/notifications`, {
        method: "PATCH",
        body: JSON.stringify({
          expected_version: value!.version,
          channels: value!.channels,
          event_types: value!.event_types,
          quiet_hours: value!.quiet_hours,
        }),
      }),
    onSuccess: (result) => {
      client.setQueryData(key, result);
      setDraft(undefined);
      setSaved(true);
    },
  });
  const pushSupported =
    typeof Notification !== "undefined" &&
    "serviceWorker" in navigator &&
    "PushManager" in window &&
    window.isSecureContext;
  async function enablePush() {
    if (!value?.vapid_public_key || !pushSupported) {
      setPushError(words.unsupported);
      return;
    }
    setPushBusy(true);
    setPushError(undefined);
    try {
      const permission = await Notification.requestPermission();
      if (permission !== "granted") {
        setPushError(words.denied);
        return;
      }
      const registration = await navigator.serviceWorker.register(
        "/notifications-sw.js",
        { scope: "/" },
      );
      await navigator.serviceWorker.ready;
      const subscription =
        (await registration.pushManager.getSubscription()) ??
        (await registration.pushManager.subscribe({
          userVisibleOnly: true,
          applicationServerKey: applicationKey(value.vapid_public_key),
        }));
      const serialized = subscription.toJSON();
      await post(`${prefix}/notifications/subscriptions`, {
        endpoint: serialized.endpoint,
        keys: serialized.keys,
      });
      change({ channels: { ...value.channels, push: true } });
    } catch {
      setPushError(words.error);
    } finally {
      setPushBusy(false);
    }
  }
  return (
    <div className="settings-page notification-settings">
      <h1>{words.preferences}</h1>
      {query.isError && <p role="alert">{words.error}</p>}
      {!value ? (
        <p>{words.loading}</p>
      ) : (
        <form
          className="settings-card"
          onSubmit={(event) => {
            event.preventDefault();
            save.mutate();
          }}
        >
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={value.channels.email}
              disabled={!value.capabilities.email}
              onChange={(event) =>
                change({
                  channels: { ...value.channels, email: event.target.checked },
                })
              }
            />
            {words.email}
          </label>
          {!value.capabilities.email && <small>{words.unavailable}</small>}
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={value.channels.push}
              disabled={!value.capabilities.push}
              onChange={(event) =>
                change({
                  channels: { ...value.channels, push: event.target.checked },
                })
              }
            />
            {words.push}
          </label>
          <button
            type="button"
            disabled={!value.capabilities.push || !pushSupported || pushBusy}
            onClick={() => void enablePush()}
          >
            {words.enable}
          </button>
          <small>
            {!value.capabilities.push
              ? words.unavailable
              : !pushSupported
                ? words.unsupported
                : words.pushHint}
          </small>
          {pushError && <p role="alert">{pushError}</p>}
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={value.channels.telegram ?? false}
              disabled={!value.capabilities.telegram}
              onChange={(event) =>
                change({
                  channels: {
                    ...value.channels,
                    telegram: event.target.checked,
                  },
                })
              }
            />
            {words.telegram}
          </label>
          <fieldset>
            <legend>{words.events}</legend>
            {[
              ["message.created", words.message],
              ["conversation.handoff", words.handoff],
              ["conversation.assigned", words.assigned],
              ...(w.role !== "agent"
                ? [
                    ["sla.breached", words.slaBreach],
                    ["sla.escalated", words.slaEscalation],
                  ]
                : []),
            ].map(([event, label]) => (
              <label className="checkbox-row" key={event}>
                <input
                  type="checkbox"
                  checked={value.event_types.includes(event!)}
                  onChange={(input) =>
                    change({
                      event_types: input.target.checked
                        ? [...value.event_types, event!]
                        : value.event_types.filter((x) => x !== event),
                    })
                  }
                />
                {label}
              </label>
            ))}
          </fieldset>
          <label className="checkbox-row">
            <input
              type="checkbox"
              checked={Boolean(value.quiet_hours)}
              onChange={(event) =>
                change({
                  quiet_hours: event.target.checked
                    ? {
                        timezone:
                          Intl.DateTimeFormat().resolvedOptions().timeZone,
                        start: "22:00",
                        end: "08:00",
                      }
                    : null,
                })
              }
            />
            {words.quiet}
          </label>
          {value.quiet_hours && (
            <div className="quiet-fields">
              <label>
                {words.quietTimezone}
                <input
                  required
                  value={value.quiet_hours.timezone}
                  onChange={(event) =>
                    change({
                      quiet_hours: {
                        ...value.quiet_hours!,
                        timezone: event.target.value,
                      },
                    })
                  }
                />
              </label>
              <label>
                {words.quietStart}
                <input
                  type="time"
                  required
                  value={value.quiet_hours.start}
                  onChange={(event) =>
                    change({
                      quiet_hours: {
                        ...value.quiet_hours!,
                        start: event.target.value,
                      },
                    })
                  }
                />
              </label>
              <label>
                {words.quietEnd}
                <input
                  type="time"
                  required
                  value={value.quiet_hours.end}
                  onChange={(event) =>
                    change({
                      quiet_hours: {
                        ...value.quiet_hours!,
                        end: event.target.value,
                      },
                    })
                  }
                />
              </label>
            </div>
          )}
          <button type="submit" disabled={save.isPending}>
            {words.savePreferences}
          </button>
          {saved && <p role="status">{words.savedPreferences}</p>}
          {save.isError && (
            <>
              <p role="alert">{words.error}</p>
              <button
                type="button"
                onClick={async () => {
                  await query.refetch();
                  setDraft(undefined);
                  setSaved(false);
                  save.reset();
                }}
              >
                {words.reload}
              </button>
            </>
          )}
        </form>
      )}
      <SchedulePicker workspace={w} />
      <TelegramConnections workspace={w} />
      {w.role !== "agent" && <DeliveryLog workspace={w} />}
    </div>
  );
}

function SchedulePicker({ workspace: w }: { workspace: Workspace }) {
  const words = useWords();
  const sites = useQuery<{ items: { id: string; name: string }[] }>({
    queryKey: ["sites", w.id],
    queryFn: () => api(`/api/v1/workspaces/${w.id}/sites`),
  });
  const [chosen, setChosen] = useState<string>();
  const selected = chosen ?? sites.data?.items[0]?.id;
  return (
    <section className="settings-card">
      <h2>{words.schedule}</h2>
      <label>
        {words.site}
        <select
          aria-label={words.site}
          value={selected ?? ""}
          onChange={(event) => setChosen(event.target.value)}
        >
          {sites.data?.items.map((site) => (
            <option key={site.id} value={site.id}>
              {site.name}
            </option>
          ))}
        </select>
      </label>
      {selected && (
        <ScheduleEditor
          key={`${w.id}:${selected}`}
          workspace={w}
          site={selected}
        />
      )}
    </section>
  );
}

function ScheduleEditor({
  workspace: w,
  site,
}: {
  workspace: Workspace;
  site: string;
}) {
  const words = useWords(),
    client = useQueryClient(),
    key = ["schedule", w.id, site],
    path = `/api/v1/workspaces/${w.id}/sites/${site}/schedule`;
  const query = useQuery<Schedule>({ queryKey: key, queryFn: () => api(path) });
  const [draft, setDraft] = useState<Schedule>(),
    [date, setDate] = useState(""),
    [saved, setSaved] = useState(false);
  const value = draft ?? query.data,
    readOnly = w.role === "agent";
  function change(patch: Partial<Schedule>) {
    if (value) setDraft({ ...value, ...patch });
    setSaved(false);
  }
  function dayIntervals(day: number, rows: { start: string; end: string }[]) {
    change({
      weekly: [
        ...value!.weekly.filter((row) => row.day !== day),
        ...rows.map((row) => ({ ...row, day })),
      ].sort((a, b) => a.day - b.day || a.start.localeCompare(b.start)),
    });
  }
  const save = useMutation({
    mutationFn: () =>
      api<Schedule>(path, {
        method: "PUT",
        body: JSON.stringify({
          expected_version: value!.version,
          timezone: value!.timezone,
          weekly: value!.weekly,
          exceptions: value!.exceptions,
        }),
      }),
    onSuccess: (result) => {
      client.setQueryData(key, result);
      client.invalidateQueries({ queryKey: ["sites", w.id] });
      setDraft(undefined);
      setSaved(true);
    },
  });
  if (!value) return <p>{query.isError ? words.error : words.loading}</p>;
  return (
    <form
      onSubmit={(event) => {
        event.preventDefault();
        save.mutate();
      }}
    >
      {readOnly && <p>{words.readOnly}</p>}
      <fieldset
        disabled={readOnly || save.isPending}
        className="schedule-fields"
      >
        <label>
          {words.scheduleTimezone}
          <input
            required
            value={value.timezone}
            onChange={(event) => change({ timezone: event.target.value })}
          />
        </label>
        <small>{words.midnight}</small>
        {days.map((name, index) => {
          const day = index + 1,
            rows = value.weekly.filter((row) => row.day === day);
          return (
            <div className="schedule-day" key={name}>
              <label className="checkbox-row">
                <input
                  type="checkbox"
                  aria-label={`${words[name]} ${words.open}`}
                  checked={rows.length > 0}
                  onChange={(event) =>
                    dayIntervals(
                      day,
                      event.target.checked
                        ? [{ start: "09:00", end: "17:00" }]
                        : [],
                    )
                  }
                />
                {words[name]}
              </label>
              {rows.map((row, i) => (
                <div className="business-interval" key={`${day}:${i}`}>
                  <input
                    type="time"
                    aria-label={`${words[name]} ${words.start}${i ? ` ${i + 1}` : ""}`}
                    required
                    value={row.start}
                    onChange={(event) =>
                      dayIntervals(
                        day,
                        rows.map((x, j) =>
                          j === i ? { ...x, start: event.target.value } : x,
                        ),
                      )
                    }
                  />
                  <input
                    aria-label={`${words[name]} ${words.end}${i ? ` ${i + 1}` : ""}`}
                    required
                    pattern="(([01][0-9]|2[0-3]):[0-5][0-9]|24:00)"
                    placeholder="17:00"
                    value={row.end}
                    onChange={(event) =>
                      dayIntervals(
                        day,
                        rows.map((x, j) =>
                          j === i ? { ...x, end: event.target.value } : x,
                        ),
                      )
                    }
                  />
                  <button
                    type="button"
                    aria-label={`${words.remove} ${words[name]} ${i + 1}`}
                    onClick={() =>
                      dayIntervals(
                        day,
                        rows.filter((_x, j) => j !== i),
                      )
                    }
                  >
                    {words.remove}
                  </button>
                </div>
              ))}
              {rows.length > 0 && rows.length < 8 && (
                <button
                  type="button"
                  onClick={() =>
                    dayIntervals(day, [
                      ...rows,
                      { start: "18:00", end: "20:00" },
                    ])
                  }
                >
                  {words.addInterval}
                </button>
              )}
            </div>
          );
        })}
        <div className="exception-add">
          <label>
            {words.exceptionDate}
            <input
              type="date"
              value={date}
              onChange={(event) => setDate(event.target.value)}
            />
          </label>
          <button
            type="button"
            disabled={!date || value.exceptions.some((x) => x.date === date)}
            onClick={() => {
              change({
                exceptions: [...value.exceptions, { date, intervals: [] }].sort(
                  (a, b) => a.date.localeCompare(b.date),
                ),
              });
              setDate("");
            }}
          >
            {words.addClosed}
          </button>
        </div>
        {value.exceptions.map((exception) => (
          <div className="schedule-exception" key={exception.date}>
            <strong>{exception.date}</strong>
            <label className="checkbox-row">
              <input
                type="checkbox"
                checked={exception.intervals.length === 0}
                onChange={(event) =>
                  change({
                    exceptions: value.exceptions.map((x) =>
                      x.date === exception.date
                        ? {
                            ...x,
                            intervals: event.target.checked
                              ? []
                              : [{ start: "09:00", end: "17:00" }],
                          }
                        : x,
                    ),
                  })
                }
              />
              {words.closed}
            </label>
            {exception.intervals.map((row, index) => (
              <div
                className="business-interval"
                key={`${exception.date}:${index}`}
              >
                <input
                  type="time"
                  aria-label={`${exception.date} ${words.start} ${index + 1}`}
                  value={row.start}
                  onChange={(event) =>
                    change({
                      exceptions: value.exceptions.map((x) =>
                        x.date === exception.date
                          ? {
                              ...x,
                              intervals: x.intervals.map((r, i) =>
                                i === index
                                  ? { ...r, start: event.target.value }
                                  : r,
                              ),
                            }
                          : x,
                      ),
                    })
                  }
                />
                <input
                  aria-label={`${exception.date} ${words.end} ${index + 1}`}
                  pattern="(([01][0-9]|2[0-3]):[0-5][0-9]|24:00)"
                  value={row.end}
                  onChange={(event) =>
                    change({
                      exceptions: value.exceptions.map((x) =>
                        x.date === exception.date
                          ? {
                              ...x,
                              intervals: x.intervals.map((r, i) =>
                                i === index
                                  ? { ...r, end: event.target.value }
                                  : r,
                              ),
                            }
                          : x,
                      ),
                    })
                  }
                />
              </div>
            ))}
            <button
              type="button"
              onClick={() =>
                change({
                  exceptions: value.exceptions.filter(
                    (x) => x.date !== exception.date,
                  ),
                })
              }
            >
              {words.remove}
            </button>
          </div>
        ))}
        {!readOnly && <button type="submit">{words.saveSchedule}</button>}
      </fieldset>
      {saved && <p role="status">{words.savedSchedule}</p>}
      {save.isError && (
        <>
          <p role="alert">{words.error}</p>
          <button
            type="button"
            onClick={async () => {
              await query.refetch();
              setDraft(undefined);
              setSaved(false);
              save.reset();
            }}
          >
            {words.reload}
          </button>
        </>
      )}
    </form>
  );
}

type Delivery = {
  id: string;
  channel: string;
  event_type: string;
  state: string;
  attempts: number;
  last_error: string | null;
  created_at: string;
};
function DeliveryLog({ workspace: w }: { workspace: Workspace }) {
  const words = useWords(),
    client = useQueryClient(),
    path = `/api/v1/workspaces/${w.id}/notifications/deliveries`,
    key = ["notification-log", w.id];
  const log = useQuery<{ items: Delivery[]; next_before_id: string | null }>({
    queryKey: key,
    queryFn: () => api(path),
    refetchInterval: 10000,
  });
  const [older, setOlder] = useState<Delivery[]>([]),
    [next, setNext] = useState<string | null>(),
    [moreBusy, setMoreBusy] = useState(false),
    [moreError, setMoreError] = useState(false);
  const retry = useMutation({
    mutationFn: (id: string) => post(`${path}/${id}/retry`, {}),
    onSuccess: () => {
      setOlder([]);
      setNext(undefined);
      client.invalidateQueries({ queryKey: key });
    },
  });
  const rows = [
      ...new Map(
        [...(log.data?.items ?? []), ...older].map((row) => [row.id, row]),
      ).values(),
    ],
    cursor = next === undefined ? log.data?.next_before_id : next;
  return (
    <section className="settings-card">
      <h2>{words.deliveryLog}</h2>
      {(log.isError || retry.isError || moreError) && (
        <p role="alert">{words.error}</p>
      )}
      {!rows.length ? (
        <p>{words.empty}</p>
      ) : (
        <div className="delivery-table">
          <table>
            <thead>
              <tr>
                <th>{words.event}</th>
                <th>{words.channel}</th>
                <th>{words.state}</th>
                <th>{words.attempts}</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => (
                <tr key={row.id}>
                  <td>
                    {row.event_type}
                    <small>{new Date(row.created_at).toLocaleString()}</small>
                  </td>
                  <td>{row.channel}</td>
                  <td>
                    {row.state}
                    <small>{row.last_error}</small>
                  </td>
                  <td>{row.attempts}</td>
                  <td>
                    {row.state === "dead" && (
                      <button
                        type="button"
                        disabled={retry.isPending}
                        onClick={() => retry.mutate(row.id)}
                      >
                        {words.retry}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {cursor && (
        <button
          type="button"
          disabled={moreBusy}
          onClick={async () => {
            setMoreBusy(true);
            setMoreError(false);
            try {
              const result = await api<{
                items: Delivery[];
                next_before_id: string | null;
              }>(`${path}?before_id=${encodeURIComponent(cursor)}`);
              setOlder([...older, ...result.items]);
              setNext(result.next_before_id);
            } catch {
              setMoreError(true);
            } finally {
              setMoreBusy(false);
            }
          }}
        >
          {words.more}
        </button>
      )}
    </section>
  );
}
