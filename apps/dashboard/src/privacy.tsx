import { useId, useState, type FormEvent } from "react";
import {
  useQuery,
  useQueryClient,
  type QueryClient,
} from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { ApiError, api, httpStatusOf, isJobUuid } from "./api.js";

const en = {
  title: "Privacy",
  denied: "You do not have access to privacy settings.",
  loading: "Loading…",
  loadError: "Could not load this page.",
  unavailable: "Privacy actions are temporarily unavailable.",
  current: "Current retention, days",
  days: "Days to keep each message",
  perMessage:
    "Age is counted separately for every message. Older messages can be removed while newer ones remain.",
  reductionDelay:
    "A shorter retention period starts only after 14 days. The current period stays in force until then.",
  pending: "A change to {days} days is waiting. It applies on {when} ({iso}).",
  archives: "Archives and transfer",
  exportFirst: "Save an archive before you shorten retention or delete data.",
  save: "Save retention",
  saved: "Saved settings are shown above.",
  daysInvalid: "Enter a whole number from 1 to 36500.",
  deleteTitle: "Delete workspace",
  deleteBody: "This permanently deletes the workspace. You cannot undo it.",
  confirm: "I understand this is permanent",
  password: "Confirm your password",
  delete: "Delete workspace",
  working: "Working…",
  versionError: "These settings changed. Reload the page and try again.",
  passwordError: "The password was not accepted.",
  permissionError: "You do not have permission for this action.",
  totpError: "Confirm your authenticator, then try again.",
  security: "Security",
  actionError: "Could not complete this action.",
  visitorTitle: "Delete visitor",
  visitorBody: "This permanently deletes this visitor. You cannot undo it.",
  visitorDelete: "Delete visitor",
  jobTitle: "Deletion progress",
  home: "Inbox",
  missing: "This deletion job is not available.",
  notFinished:
    "Deletion is not finished. This page does not mean the data is already gone.",
  notAccepted: "Deletion was not accepted. It is still being prepared.",
  completed: "Deletion completed.",
  state: "Status",
  progress: "Progress",
  processed: "Items processed",
  problem: "Problem",
  statePreparing: "Preparing",
  stateQueued: "Queued",
  statePurging: "Removing",
  stateRetrying: "Retrying",
  stateCompleted: "Completed",
  stateOther: "In progress",
  phaseJournal: "Saving request",
  phaseDrain: "Finishing current operations",
  phaseObjects: "Removing files",
  phaseRows: "Removing data",
  phaseDone: "Finishing",
  phaseOther: "Working",
  errGeneric: "The job reported a problem.",
  created: "Started",
  finished: "Finished",
};
const ru: Record<keyof typeof en, string> = {
  title: "Приватность",
  denied: "Недостаточно прав для настроек приватности.",
  loading: "Загружаем…",
  loadError: "Не удалось загрузить страницу.",
  unavailable: "Действия с приватностью сейчас недоступны.",
  current: "Текущий срок, дней",
  days: "Сколько дней хранить каждое сообщение",
  perMessage:
    "Срок считается отдельно для каждого сообщения. Старые могут исчезнуть, пока новые ещё на месте.",
  reductionDelay:
    "Укороченный срок начинает действовать только через 14 дней. До этого работает текущий срок.",
  pending: "Изменение на {days} дн. ещё ждёт. Оно применится {when} ({iso}).",
  archives: "Архивы и перенос",
  exportFirst:
    "Сохраните архив до сокращения срока хранения или удаления данных.",
  save: "Сохранить срок",
  saved: "Выше показаны сохранённые настройки.",
  daysInvalid: "Введите целое число от 1 до 36500.",
  deleteTitle: "Удалить пространство",
  deleteBody: "Пространство будет удалено навсегда. Это нельзя отменить.",
  confirm: "Я понимаю, что это необратимо",
  password: "Подтвердите пароль",
  delete: "Удалить пространство",
  working: "Выполняем…",
  versionError: "Настройки уже изменились. Обновите страницу и повторите.",
  passwordError: "Пароль не принят.",
  permissionError: "Недостаточно прав для этого действия.",
  totpError: "Подтвердите аутентификатор и повторите.",
  security: "Безопасность",
  actionError: "Не удалось выполнить действие.",
  visitorTitle: "Удалить посетителя",
  visitorBody: "Посетитель будет удалён навсегда. Это нельзя отменить.",
  visitorDelete: "Удалить посетителя",
  jobTitle: "Ход удаления",
  home: "Входящие",
  missing: "Эта задача удаления недоступна.",
  notFinished:
    "Удаление ещё не завершено. Эта страница не означает, что данные уже удалены.",
  notAccepted: "Удаление не подтверждено. Оно всё ещё готовится.",
  completed: "Удаление завершено.",
  state: "Статус",
  progress: "Ход",
  processed: "Обработано",
  problem: "Проблема",
  statePreparing: "Готовится",
  stateQueued: "В очереди",
  statePurging: "Удаляется",
  stateRetrying: "Повтор",
  stateCompleted: "Завершено",
  stateOther: "Выполняется",
  phaseJournal: "Сохраняем запрос",
  phaseDrain: "Завершаем текущие операции",
  phaseObjects: "Удаляем файлы",
  phaseRows: "Удаляем данные",
  phaseDone: "Завершаем",
  phaseOther: "Выполняется",
  errGeneric: "В задаче возникла проблема.",
  created: "Начато",
  finished: "Окончание",
};

type Words = typeof en;
type Retention = {
  days: number;
  version: number;
  pending: null | { days: number; delete_after: string };
  export_warning: boolean;
  available: boolean;
};
type SafeJob = {
  id: string;
  state: string;
  created_at: string;
  completed_at: string | null;
  progress: { phase: string; processed: number };
  error_code: string | null;
};

function useWords() {
  return useTranslation().i18n.language.startsWith("ru") ? ru : en;
}

function isSafeJob(value: unknown): value is SafeJob {
  if (value === null || typeof value !== "object") return false;
  const job = value as SafeJob;
  return (
    isJobUuid(job.id) &&
    typeof job.state === "string" &&
    typeof job.created_at === "string" &&
    (job.completed_at === null || typeof job.completed_at === "string") &&
    job.progress !== null &&
    typeof job.progress === "object" &&
    typeof job.progress.phase === "string" &&
    typeof job.progress.processed === "number" &&
    (job.error_code === null || typeof job.error_code === "string")
  );
}

function actionMessage(error: unknown, t: Words): string {
  if (!(error instanceof ApiError)) return t.actionError;
  if (error.code === "TOTP_REQUIRED") return t.totpError;
  if (
    error.status === 409 ||
    error.code === "VERSION_CONFLICT" ||
    error.code === "EXPECTED_VERSION_CONFLICT"
  )
    return t.versionError;
  if (
    error.code === "INVALID_PASSWORD" ||
    error.code === "BAD_PASSWORD" ||
    error.code === "REAUTH_REQUIRED" ||
    error.code === "PASSWORD_MISMATCH"
  )
    return t.passwordError;
  if (
    error.code === "PRIVACY_JOURNAL_UNAVAILABLE" ||
    error.code === "PRIVACY_COVERAGE_UNAVAILABLE"
  )
    return t.unavailable;
  if (error.status === 403) return t.permissionError;
  return t.actionError;
}

function dropWorkspaceQueries(client: QueryClient, workspaceId: string) {
  const matches = (query: { queryKey: readonly unknown[] }) =>
    query.queryKey.includes(workspaceId);
  void client.cancelQueries({ predicate: matches }).catch(() => undefined);
  client.removeQueries({ predicate: matches });
  void client
    .invalidateQueries({ queryKey: ["workspaces"] })
    .catch(() => undefined);
}

function whenText(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "full",
    timeStyle: "long",
  }).format(date);
}

function stateText(state: string, t: Words): string {
  if (state === "preparing") return t.statePreparing;
  if (state === "queued") return t.stateQueued;
  if (state === "purging") return t.statePurging;
  if (state === "retrying") return t.stateRetrying;
  if (state === "completed") return t.stateCompleted;
  return t.stateOther;
}

function phaseText(phase: string, t: Words): string {
  if (phase === "journal") return t.phaseJournal;
  if (phase === "drain" || phase === "queue") return t.phaseDrain;
  if (phase === "objects") return t.phaseObjects;
  if (phase === "rows") return t.phaseRows;
  if (phase === "done") return t.phaseDone;
  if (
    phase === "preparing" ||
    phase === "queued" ||
    phase === "purging" ||
    phase === "retrying"
  )
    return stateText(phase, t);
  return t.phaseOther;
}

function PasswordConfirm({
  title,
  body,
  submitLabel,
  disabled,
  error,
  onSubmit,
}: {
  title: string;
  body: string;
  submitLabel: string;
  disabled: boolean;
  error?: string;
  onSubmit: (password: string) => Promise<void>;
}) {
  const t = useWords();
  const passwordId = useId();
  const confirmId = useId();
  const [busy, setBusy] = useState(false);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (busy || disabled) return;
    const form = event.currentTarget;
    const confirm = form.elements.namedItem("confirm");
    const passwordInput = form.elements.namedItem("password");
    if (!(confirm instanceof HTMLInputElement) || !confirm.checked) return;
    if (!(passwordInput instanceof HTMLInputElement)) return;
    const password = passwordInput.value;
    passwordInput.value = "";
    form.reset();
    setBusy(true);
    try {
      await onSubmit(password);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="settings-card" onSubmit={submit}>
      <h2>{title}</h2>
      <p>{body}</p>
      <input
        id={confirmId}
        name="confirm"
        type="checkbox"
        required
        disabled={disabled || busy}
      />
      <label htmlFor={confirmId}>{t.confirm}</label>
      <label htmlFor={passwordId}>{t.password}</label>
      <input
        id={passwordId}
        name="password"
        type="password"
        autoComplete="current-password"
        required
        disabled={disabled || busy}
      />
      {error && <p className="settings-error">{error}</p>}
      <button type="submit" disabled={disabled || busy}>
        {busy ? t.working : submitLabel}
      </button>
    </form>
  );
}

export function PrivacyPage({
  workspace,
}: {
  workspace: { id: string; role: string };
}) {
  const t = useWords();
  const client = useQueryClient();
  const navigate = useNavigate();
  const daysId = useId();
  const canRead = workspace.role === "owner" || workspace.role === "admin";
  const retention = useQuery<Retention>({
    queryKey: ["workspace-retention", workspace.id],
    queryFn: () =>
      api<Retention>(`/api/v1/workspaces/${workspace.id}/retention`),
    enabled: canRead,
    retry: false,
  });
  const [error, setError] = useState<string>();
  const [deleteError, setDeleteError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [saved, setSaved] = useState(false);

  function openJob(jobId: string, pendingWarning: boolean) {
    navigate(`/deletion-jobs/${jobId}`, {
      replace: true,
      state: pendingWarning ? { pendingWarning: true } : null,
    });
  }

  async function saveRetention(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const current = retention.data;
    if (!current?.available || busy) return;
    const form = event.currentTarget;
    const raw = new FormData(form).get("days");
    const days = typeof raw === "string" ? Number(raw) : NaN;
    if (!Number.isInteger(days) || days < 1 || days > 36500) {
      setSaved(false);
      setError(t.daysInvalid);
      return;
    }
    setBusy(true);
    setSaved(false);
    setError(undefined);
    try {
      const next = await api<Retention>(
        `/api/v1/workspaces/${workspace.id}/retention`,
        {
          method: "PATCH",
          body: JSON.stringify({ days, expected_version: current.version }),
        },
      );
      if (typeof next?.days !== "number" || typeof next.version !== "number") {
        await client.invalidateQueries({
          queryKey: ["workspace-retention", workspace.id],
        });
      } else {
        client.setQueryData(["workspace-retention", workspace.id], next);
      }
      setSaved(true);
    } catch (caught) {
      if (caught instanceof ApiError && isJobUuid(caught.jobId)) {
        openJob(caught.jobId, true);
        return;
      }
      setError(actionMessage(caught, t));
    } finally {
      setBusy(false);
    }
  }

  async function deleteWorkspace(password: string) {
    if (workspace.role !== "owner" || retention.data?.available !== true)
      return;
    setDeleteError(undefined);
    try {
      const job = await api<SafeJob>(`/api/v1/workspaces/${workspace.id}`, {
        method: "DELETE",
        body: JSON.stringify({ password }),
      });
      if (httpStatusOf(job) !== 202 || !isSafeJob(job)) {
        setDeleteError(t.actionError);
        return;
      }
      const jobId = job.id;
      dropWorkspaceQueries(client, workspace.id);
      openJob(jobId, false);
    } catch (caught) {
      if (caught instanceof ApiError && isJobUuid(caught.jobId)) {
        openJob(caught.jobId, true);
        return;
      }
      setDeleteError(actionMessage(caught, t));
    }
  }

  const data = retention.data;
  return (
    <div className="settings-page">
      <h1>{t.title}</h1>
      {!canRead && <p className="settings-error">{t.denied}</p>}
      {canRead && retention.isLoading && <p>{t.loading}</p>}
      {canRead && retention.isError && (
        <p className="settings-error">{t.loadError}</p>
      )}
      {data && (
        <>
          <p>
            {t.current}: {data.days}
          </p>
          <p>{t.perMessage}</p>
          <p>{t.reductionDelay}</p>
          {data.pending && (
            <p>
              {t.pending
                .replaceAll("{days}", String(data.pending.days))
                .replaceAll("{when}", whenText(data.pending.delete_after))
                .replaceAll("{iso}", data.pending.delete_after)}
            </p>
          )}
          {data.export_warning === true && (
            <p>
              {t.exportFirst} <Link to="/portability">{t.archives}</Link>
            </p>
          )}
          {!data.available && <p>{t.unavailable}</p>}
          <form className="settings-card" onSubmit={saveRetention}>
            <label htmlFor={daysId}>{t.days}</label>
            <input
              id={daysId}
              name="days"
              type="number"
              required
              min={1}
              max={36500}
              step={1}
              defaultValue={data.days}
              key={`${data.version}:${data.days}`}
              disabled={!data.available || busy}
            />
            {error && <p className="settings-error">{error}</p>}
            {saved && <p>{t.saved}</p>}
            <button type="submit" disabled={!data.available || busy}>
              {busy ? t.working : t.save}
            </button>
          </form>
          {workspace.role === "owner" && data.available && (
            <PasswordConfirm
              title={t.deleteTitle}
              body={t.deleteBody}
              submitLabel={t.delete}
              disabled={false}
              error={deleteError}
              onSubmit={deleteWorkspace}
            />
          )}
        </>
      )}
    </div>
  );
}

export function DeleteVisitorAction({
  workspaceId,
  visitorId,
  onDeleted,
}: {
  workspaceId: string;
  visitorId: string;
  onDeleted: () => void;
}) {
  const t = useWords();
  const client = useQueryClient();
  const navigate = useNavigate();
  const retention = useQuery<Retention>({
    queryKey: ["workspace-retention", workspaceId],
    queryFn: () =>
      api<Retention>(`/api/v1/workspaces/${workspaceId}/retention`),
    retry: false,
  });
  const [error, setError] = useState<string>();

  async function remove(password: string) {
    if (retention.data?.available !== true) return;
    setError(undefined);
    try {
      const job = await api<SafeJob>(
        `/api/v1/workspaces/${workspaceId}/visitors/${visitorId}`,
        {
          method: "DELETE",
          body: JSON.stringify({ password }),
        },
      );
      if (httpStatusOf(job) !== 202 || !isSafeJob(job)) {
        setError(t.actionError);
        return;
      }
      const jobId = job.id;
      client.removeQueries({
        predicate: (query) =>
          query.queryKey.includes(workspaceId) &&
          (query.queryKey.includes(visitorId) ||
            query.queryKey.includes("visitors")),
      });
      onDeleted();
      navigate(`/deletion-jobs/${jobId}`, { replace: true });
    } catch (caught) {
      if (caught instanceof ApiError && isJobUuid(caught.jobId)) {
        navigate(`/deletion-jobs/${caught.jobId}`, {
          replace: true,
          state: { pendingWarning: true },
        });
        return;
      }
      setError(actionMessage(caught, t));
    }
  }

  if (retention.isLoading) return <p>{t.loading}</p>;
  if (retention.isError) return <p className="settings-error">{t.loadError}</p>;
  if (retention.data?.available !== true) return <p>{t.unavailable}</p>;
  return (
    <PasswordConfirm
      title={t.visitorTitle}
      body={t.visitorBody}
      submitLabel={t.visitorDelete}
      disabled={false}
      error={error}
      onSubmit={remove}
    />
  );
}

export function AccountDeletionJob({ jobId }: { jobId: string }) {
  const t = useWords();
  const location = useLocation();
  const pendingWarning =
    location.state !== null &&
    typeof location.state === "object" &&
    (location.state as { pendingWarning?: unknown }).pendingWarning === true;
  const valid = isJobUuid(jobId);
  const job = useQuery<SafeJob>({
    queryKey: ["account-deletion-job", jobId],
    queryFn: () => api<SafeJob>(`/api/v1/account/deletion-jobs/${jobId}`),
    enabled: valid,
    retry: false,
    refetchInterval: (query) => {
      if (query.state.error) return false;
      const state = query.state.data?.state;
      return state === "preparing" ||
        state === "queued" ||
        state === "purging" ||
        state === "retrying"
        ? 1500
        : false;
    },
  });
  const data = job.data;
  const activeError =
    data?.error_code && /^[A-Z0-9_]{1,64}$/.test(data.error_code)
      ? data.error_code
      : data?.error_code
        ? "UNKNOWN_ERROR"
        : null;
  const totpRequired =
    job.error instanceof ApiError && job.error.code === "TOTP_REQUIRED";
  return (
    <div className="settings-page">
      <h1>{t.jobTitle}</h1>
      <p>
        <Link to="/inbox">{t.home}</Link>
      </p>
      {!valid && <p className="settings-error">{t.missing}</p>}
      {valid && job.isLoading && <p>{t.loading}</p>}
      {valid && job.isError && totpRequired && (
        <p className="settings-error">
          {t.totpError} <Link to="/security">{t.security}</Link>
        </p>
      )}
      {valid && job.isError && !totpRequired && (
        <p className="settings-error">
          {job.error instanceof ApiError &&
          (job.error.status === 403 || job.error.status === 404)
            ? t.missing
            : t.loadError}
        </p>
      )}
      {valid && data && !job.isError && (
        <div className="settings-card">
          <p>
            {t.state}: {stateText(data.state, t)}
          </p>
          <p>
            {t.progress}: {phaseText(data.progress.phase, t)}
          </p>
          <p>
            {t.processed}: {data.progress.processed}
          </p>
          <p>
            {t.created}: {whenText(data.created_at)} ({data.created_at})
          </p>
          {data.state === "completed" && data.completed_at && (
            <p>
              {t.finished}: {whenText(data.completed_at)} ({data.completed_at})
            </p>
          )}
          {activeError && (
            <p className="settings-error">
              {t.problem}:{" "}
              {activeError === "PRIVACY_JOURNAL_UNAVAILABLE" ||
              activeError === "PRIVACY_COVERAGE_UNAVAILABLE"
                ? t.notAccepted
                : t.errGeneric}{" "}
              ({activeError})
            </p>
          )}
          {job.isSuccess && data.state === "completed" ? (
            <p>{t.completed}</p>
          ) : pendingWarning ? (
            <p className="settings-error">{t.notAccepted}</p>
          ) : (
            <p>{t.notFinished}</p>
          )}
        </div>
      )}
    </div>
  );
}
