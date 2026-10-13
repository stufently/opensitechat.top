import { useEffect, useState } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api, post } from "./api.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MICROS = /^(0|[1-9][0-9]{0,18})$/;
const USAGE_ID = /^[a-zA-Z0-9._:/-]{1,256}$/;
const TOKEN_MAX = 1_000_000_000_000;

type Hold = {
  id: string;
  funding: "byok" | "selfhosted" | "platform";
  state: "reserved" | "unknown" | "settled" | "released";
  amount_micros: string;
  call_pending: boolean;
};

/** Integers sent to settle. Draft inputs stay strings until this is built. */
type ActualUsageDTO = {
  input_tokens: number;
  output_tokens: number;
  reasoning_tokens: number;
  attempts: number;
  external_usage_id?: string;
};

type TokenDraft = {
  input_tokens: string;
  output_tokens: string;
  reasoning_tokens: string;
  attempts: string;
  external_usage_id: string;
};

type ResolveBody =
  | { kind: "settle"; actual: ActualUsageDTO }
  | { kind: "release"; proof: "NOT_STARTED" | "PROVIDER_CONFIRMED_ZERO" }
  | { kind: "used"; acknowledge: true };

const emptyDraft = (): TokenDraft => ({
  input_tokens: "0",
  output_tokens: "0",
  reasoning_tokens: "0",
  attempts: "1",
  external_usage_id: "",
});

function text(language: string, en: string, ru: string) {
  return language.toLowerCase().startsWith("ru") ? ru : en;
}

function fundingOf(value: unknown): Hold["funding"] | null {
  if (value === "byok" || value === "selfhosted" || value === "platform")
    return value;
  return null;
}

function stateOf(value: unknown): Hold["state"] | null {
  if (
    value === "reserved" ||
    value === "unknown" ||
    value === "settled" ||
    value === "released"
  )
    return value;
  return null;
}

function hold(value: unknown): Hold | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = Object.fromEntries(Object.entries(value));
  const id = row.id;
  const funding = fundingOf(row.funding);
  const state = stateOf(row.state);
  const amount = row.amount_micros;
  if (
    typeof id !== "string" ||
    !UUID.test(id) ||
    !funding ||
    !state ||
    typeof amount !== "string" ||
    !MICROS.test(amount) ||
    typeof row.call_pending !== "boolean"
  )
    return null;
  return {
    id,
    funding,
    state,
    amount_micros: amount,
    call_pending: row.call_pending,
  };
}

function actualUsage(draft: TokenDraft): ActualUsageDTO | null {
  const input_tokens = whole(draft.input_tokens, 0, TOKEN_MAX);
  const output_tokens = whole(draft.output_tokens, 0, TOKEN_MAX);
  const reasoning_tokens = whole(draft.reasoning_tokens, 0, TOKEN_MAX);
  const attempts = whole(draft.attempts, 1, 1000);
  if (
    input_tokens === null ||
    output_tokens === null ||
    reasoning_tokens === null ||
    attempts === null
  )
    return null;
  const external = draft.external_usage_id.trim();
  if (external !== "" && !USAGE_ID.test(external)) return null;
  const actual: ActualUsageDTO = {
    input_tokens,
    output_tokens,
    reasoning_tokens,
    attempts,
  };
  if (external !== "") actual.external_usage_id = external;
  return actual;
}

function whole(value: string, min: number, max: number) {
  if (!/^(0|[1-9][0-9]*)$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max)
    return null;
  return parsed;
}

export function AnonymousReconciliation({
  workspaceId,
}: {
  workspaceId: string;
}) {
  const { i18n } = useTranslation();
  const language = i18n.resolvedLanguage ?? i18n.language ?? "en";
  const label = (en: string, ru: string) => text(language, en, ru);
  const client = useQueryClient();
  const [savedTicks, setSavedTicks] = useState<Record<string, number>>({});
  const usage = useQuery({
    queryKey: ["ai-usage", workspaceId],
    queryFn: () => api(`/api/v1/workspaces/${workspaceId}/ai/usage`),
    enabled: Boolean(workspaceId),
    refetchInterval: 10000,
  });
  const records: Hold[] = Array.isArray(usage.data?.anonymous_unresolved)
    ? usage.data.anonymous_unresolved.flatMap((row: unknown) => {
        const parsed = hold(row);
        return parsed ? [parsed] : [];
      })
    : [];
  const resolve = useMutation({
    mutationFn: ({ id, body }: { id: string; body: ResolveBody }) =>
      post(
        `/api/v1/workspaces/${workspaceId}/ai/anonymous-records/${id}/resolve`,
        body,
      ),
    onSuccess: async (_data, variables) => {
      setSavedTicks((current) => ({
        ...current,
        [variables.id]: (current[variables.id] ?? 0) + 1,
      }));
      await client.invalidateQueries({ queryKey: ["ai-usage", workspaceId] });
      await usage.refetch();
    },
  });
  return (
    <section
      className="site-card"
      aria-label={label("Unconfirmed AI calls", "Неподтверждённые вызовы ИИ")}
    >
      <h2>{label("Unconfirmed AI calls", "Неподтверждённые вызовы ИИ")}</h2>
      <p>
        {label(
          "After erasure, some AI calls still await usage confirmation.",
          "После удаления некоторые вызовы ИИ всё ещё ждут подтверждения использования.",
        )}
      </p>
      {usage.isPending && <p>{label("Loading holds", "Загрузка удержаний")}</p>}
      {usage.isError && (
        <p role="alert" className="error">
          {label("Holds could not be loaded", "Удержания не загрузились")}
        </p>
      )}
      {usage.isSuccess && records.length === 0 && (
        <p>{label("No unconfirmed calls", "Нет неподтверждённых вызовов")}</p>
      )}
      {records.map((record) => (
        <HoldForm
          key={record.id}
          record={record}
          label={label}
          pending={resolve.isPending && resolve.variables?.id === record.id}
          failed={resolve.isError && resolve.variables?.id === record.id}
          savedTick={savedTicks[record.id] ?? 0}
          onSubmit={(body) => resolve.mutate({ id: record.id, body })}
        />
      ))}
    </section>
  );
}

function HoldForm({
  record,
  label,
  pending,
  failed,
  savedTick,
  onSubmit,
}: {
  record: Hold;
  label: (en: string, ru: string) => string;
  pending: boolean;
  failed: boolean;
  savedTick: number;
  onSubmit: (body: ResolveBody) => void;
}) {
  const zero = BigInt(record.amount_micros) === 0n;
  const local = record.funding === "byok" || record.funding === "selfhosted";
  const confirmedOnly =
    record.state === "unknown" || record.state === "released";
  const allowUsed =
    local &&
    record.state !== "released" &&
    ((record.state === "settled" && record.call_pending) ||
      (zero && (record.state === "unknown" || record.state === "reserved")));
  const allowSettle =
    local &&
    !zero &&
    (record.state === "reserved" || record.state === "unknown");
  const allowRelease =
    local &&
    (record.state === "reserved" ||
      record.state === "unknown" ||
      record.state === "released");
  const [draft, setDraft] = useState(emptyDraft);
  const [confirmedZero, setConfirmedZero] = useState(false);
  const [releaseProof, setReleaseProof] = useState<
    "NOT_STARTED" | "PROVIDER_CONFIRMED_ZERO"
  >(confirmedOnly ? "PROVIDER_CONFIRMED_ZERO" : "NOT_STARTED");
  useEffect(() => {
    if (savedTick === 0) return;
    setDraft(emptyDraft());
    setConfirmedZero(false);
    setReleaseProof(confirmedOnly ? "PROVIDER_CONFIRMED_ZERO" : "NOT_STARTED");
  }, [savedTick, confirmedOnly]);
  const fundingLabel =
    record.funding === "byok"
      ? "BYOK"
      : record.funding === "selfhosted"
        ? label("Self-hosted", "Свой хостинг")
        : label("Platform", "Платформа");
  const stateLabel =
    record.state === "reserved"
      ? label("Reserved", "Резерв")
      : record.state === "unknown"
        ? label("Needs confirmation", "Нужно подтверждение")
        : record.state === "released"
          ? label("Amount already released", "Сумма уже снята")
          : label("Usage recorded", "Использование записано");
  return (
    <article className="site-card">
      <p>
        <span>{label("Call", "Вызов")}</span> <code>{record.id}</code>
      </p>
      <p>
        {label("Funding", "Источник")}: {fundingLabel}
      </p>
      <p>
        {label("Status", "Статус")}: {stateLabel}
      </p>
      <p>
        {label("Amount, micros", "Сумма, микро")}: {record.amount_micros}
      </p>
      <p>
        {label("Call still pending", "Вызов ещё ожидает")}:{" "}
        {record.call_pending ? label("Yes", "Да") : label("No", "Нет")}
      </p>
      {record.funding === "platform" && (
        <p>
          {label(
            "Platform holds stay with platform finance.",
            "Платформенные удержания остаются у финансового контура платформы.",
          )}
        </p>
      )}
      {allowUsed && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            onSubmit({ kind: "used", acknowledge: true });
          }}
        >
          <p>
            {label(
              "Count the call as used. This does not confirm a provider charge.",
              "Считать вызов использованным. Это не подтверждает списание у провайдера.",
            )}
          </p>
          <button type="submit" disabled={pending}>
            {label("Mark call used", "Отметить вызов использованным")}
          </button>
        </form>
      )}
      {allowRelease && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const proof = confirmedOnly
              ? "PROVIDER_CONFIRMED_ZERO"
              : releaseProof;
            if (proof === "PROVIDER_CONFIRMED_ZERO" && !confirmedZero) return;
            onSubmit({ kind: "release", proof });
          }}
        >
          {record.state === "released" ? (
            <p>
              {label(
                "The amount is already released. Confirm provider zero to finish the call. This does not post the amount again.",
                "Сумма уже снята. Подтвердите ноль у провайдера, чтобы завершить вызов. Сумма повторно не проводится.",
              )}
            </p>
          ) : record.state === "unknown" ? (
            <p>
              {label(
                "This call can be cleared only when the provider confirmed zero usage.",
                "Этот вызов можно закрыть только если провайдер подтвердил нулевое использование.",
              )}
            </p>
          ) : (
            <label>
              {label("Release proof", "Основание снятия")}
              <select
                value={releaseProof}
                onChange={(event) =>
                  setReleaseProof(
                    event.target.value === "PROVIDER_CONFIRMED_ZERO"
                      ? "PROVIDER_CONFIRMED_ZERO"
                      : "NOT_STARTED",
                  )
                }
              >
                <option value="NOT_STARTED">
                  {label("Not started", "Не начинался")}
                </option>
                <option value="PROVIDER_CONFIRMED_ZERO">
                  {label(
                    "Provider confirmed zero",
                    "Провайдер подтвердил ноль",
                  )}
                </option>
              </select>
            </label>
          )}
          {(confirmedOnly || releaseProof === "PROVIDER_CONFIRMED_ZERO") && (
            <label>
              <input
                type="checkbox"
                checked={confirmedZero}
                onChange={(event) => setConfirmedZero(event.target.checked)}
                required
              />
              {label(
                "I confirm the provider reported zero usage",
                "Подтверждаю, что провайдер сообщил нулевое использование",
              )}
            </label>
          )}
          <button
            type="submit"
            disabled={
              pending ||
              ((confirmedOnly || releaseProof === "PROVIDER_CONFIRMED_ZERO") &&
                !confirmedZero)
            }
          >
            {label("Release hold", "Снять удержание")}
          </button>
        </form>
      )}
      {allowSettle && (
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const actual = actualUsage(draft);
            if (!actual) return;
            onSubmit({ kind: "settle", actual });
          }}
        >
          <p>
            {label(
              "Settle the priced hold with the actual token totals.",
              "Закройте оценённое удержание фактическими суммами токенов.",
            )}
          </p>
          {(
            [
              [
                "input_tokens",
                "Input tokens",
                "Входные токены",
                "0",
                String(TOKEN_MAX),
              ],
              [
                "output_tokens",
                "Output tokens",
                "Выходные токены",
                "0",
                String(TOKEN_MAX),
              ],
              [
                "reasoning_tokens",
                "Reasoning tokens",
                "Токены рассуждения",
                "0",
                String(TOKEN_MAX),
              ],
              ["attempts", "Attempts", "Попытки", "1", "1000"],
            ] as const
          ).map(([key, en, ru, min, max]) => (
            <label key={key}>
              {label(en, ru)}
              <input
                type="number"
                inputMode="numeric"
                min={min}
                max={max}
                step="1"
                required
                value={draft[key]}
                onChange={(event) =>
                  setDraft({ ...draft, [key]: event.target.value })
                }
              />
            </label>
          ))}
          <label>
            {label(
              "External usage id (optional)",
              "Внешний id использования (необязательно)",
            )}
            <input
              type="text"
              maxLength={256}
              value={draft.external_usage_id}
              onChange={(event) =>
                setDraft({ ...draft, external_usage_id: event.target.value })
              }
            />
          </label>
          <button type="submit" disabled={pending}>
            {label("Settle actual usage", "Закрыть по факту")}
          </button>
        </form>
      )}
      {pending && <p>{label("Saving", "Сохранение")}</p>}
      {failed && (
        <p role="alert" className="error">
          {label("The hold was not changed", "Удержание не изменено")}
        </p>
      )}
    </article>
  );
}
