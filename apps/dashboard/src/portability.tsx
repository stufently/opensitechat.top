import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Link, useSearchParams } from "react-router-dom";
import { ApiError, api, isJobUuid } from "./api.js";

const en = {
  title: "Archives and transfer",
  inbox: "Inbox",
  security: "Security",
  workspace: "Workspace",
  loading: "Loading…",
  loadError: "Could not load this page.",
  denied: "You do not have access to archives for this workspace.",
  unavailable: "Archives and transfer are temporarily unavailable.",
  totpError: "Confirm your authenticator, then try again.",
  permissionError: "You do not have permission for this action.",
  actionError: "Could not complete this action.",
  replayConflict:
    "Source deletions must be read again before this action can continue.",
  capacityConflict: "This workspace does not have room for the archive.",
  conflict:
    "The request conflicts with the current archive state. Reload the page and try again.",
  working: "Working…",
  createArchive: "Create archive",
  exportHelp:
    "Create an archive of this workspace. Download it from the completed job.",
  upload: "Upload and check",
  file: "Archive file",
  zipOnly: "Choose a .zip archive.",
  uploadAccepted: "The archive was accepted and the check is running.",
  notTrusted:
    "Import requires an empty workspace and a separately trusted source. Checking an ordinary archive does not turn it into a trusted import.",
  preserves:
    "The target keeps its current owner and administrators. Historical staff stay inactive until they accept invitations. New keys, the site snippet, and the domain must be proved again.",
  adminTrust:
    "An administrator can import when this workspace already trusts a source.",
  importArchive: "Import",
  download: "Download",
  retry: "Retry",
  cancel: "Cancel",
  kind: "Kind",
  state: "Status",
  progress: "Progress",
  rows: "Rows",
  bytes: "Bytes",
  problem: "Problem",
  completed: "Completed",
  kindExport: "Export",
  kindValidate: "Validation",
  kindImport: "Import",
  kindReplay: "Replay",
  kindOther: "Archive job",
  stateQueued: "Queued",
  stateRunning: "Running",
  stateRetrying: "Retrying",
  stateFailed: "Failed",
  stateCanceled: "Canceled",
  statePreparing: "Preparing",
  stateReady: "Ready",
  stateFinalized: "Finalized",
  stateOther: "In progress",
  dryRunValid: "Dry run is valid",
  dryRunInvalid: "Dry run found problems",
  sites: "Sites",
  invitations: "Invitations",
  sources: "Knowledge sources",
  chunks: "Knowledge chunks",
  warnings: "Warnings",
  errors: "Errors",
  counts: "Counts",
  noWarnings: "No warnings",
  transferTitle: "Owner transfer",
  fenceWarning: "Source writes are fenced before the snapshot is taken.",
  target: "Target workspace identifier",
  targetInvalid: "Enter the target workspace identifier.",
  prepare: "Prepare transfer",
  sameGate: "Preparing again uses the same transfer.",
  createTransferArchive: "Create transfer archive",
  issue: "Issue read credential",
  credential: "Migration read credential",
  hide: "Hide",
  expiry:
    "This read credential expires within 24 hours. It stays only in this page until you hide it or leave the workspace.",
  gate: "Transfer",
  cancelExplain:
    "Cancel only before the target workspace is activated. This avoids a second active copy.",
  cancelTransfer: "Cancel transfer",
  cannotCancelFinal: "A finalized transfer cannot be canceled.",
  confirmation: "Target import confirmation",
  confirmationInvalid:
    "Enter the target import confirmation that matches this transfer.",
  observed: "Owner observed successful target import",
  finalize: "Finalize transfer",
  attestation:
    "This is a manual confirmation by the owner. It is not a cryptographic read-back from the target.",
  sourceStays:
    "The source workspace is disabled after finalizing. Its data stays here until you delete it. Nothing is erased automatically.",
  cleanupConfirm: "Permanently delete the transferred source workspace",
  cleanup: "Delete transferred source",
  deletionProgress: "Deletion progress",
  enrollTitle: "Source trust",
  sourceUrl: "Source HTTPS URL",
  sourceUrlInvalid: "Enter an HTTPS address for the source.",
  passwordCredential: "Password credential",
  saveEnrollment: "Save source trust",
  renewEnrollment: "Renew source trust",
  removeEnrollment: "Remove source trust",
  enrollmentSaved:
    "Source trust is saved. The read credential is no longer shown.",
  importsTitle: "Target imports",
  receipt: "Import receipt",
  refresh: "Refresh source deletions",
  latest: "Latest receipt",
  binding: "Binding identifiers",
  noImports: "This workspace has no target imports.",
  genericProblem: "The job reported a problem.",
};
const ru: Record<keyof typeof en, string> = {
  title: "Архивы и перенос",
  inbox: "Входящие",
  security: "Безопасность",
  workspace: "Пространство",
  loading: "Загружаем…",
  loadError: "Не удалось загрузить страницу.",
  denied: "Недостаточно прав для архивов этого пространства.",
  unavailable: "Архивы и перенос сейчас недоступны.",
  totpError: "Подтвердите аутентификатор и повторите.",
  permissionError: "Недостаточно прав для этого действия.",
  actionError: "Не удалось выполнить действие.",
  replayConflict:
    "Сначала нужно снова прочитать удаления источника, затем действие можно продолжить.",
  capacityConflict: "В этом пространстве нет места для архива.",
  conflict:
    "Запрос конфликтует с текущим состоянием архива. Обновите страницу и повторите.",
  working: "Выполняем…",
  createArchive: "Создать архив",
  exportHelp:
    "Создайте архив этого пространства. Скачайте его из завершённой задачи.",
  upload: "Загрузить и проверить",
  file: "Файл архива",
  zipOnly: "Выберите архив .zip.",
  uploadAccepted: "Архив принят, проверка выполняется.",
  notTrusted: "Проверка обычного архива не делает его доверенным импортом.",
  preserves:
    "Цель сохраняет своего владельца и администраторов. Прежние сотрудники остаются неактивными, пока не примут приглашения. Новые ключи, фрагмент сайта и домен нужно подтвердить заново.",
  adminTrust:
    "Администратор может импортировать, если пространство уже доверяет источнику.",
  importArchive: "Импортировать",
  download: "Скачать",
  retry: "Повторить",
  cancel: "Отменить",
  kind: "Вид",
  state: "Статус",
  progress: "Ход",
  rows: "Строки",
  bytes: "Байты",
  problem: "Проблема",
  completed: "Завершено",
  kindExport: "Экспорт",
  kindValidate: "Проверка",
  kindImport: "Импорт",
  kindReplay: "Повтор чтения",
  kindOther: "Задача архива",
  stateQueued: "В очереди",
  stateRunning: "Выполняется",
  stateRetrying: "Повтор",
  stateFailed: "Ошибка",
  stateCanceled: "Отменено",
  statePreparing: "Готовится",
  stateReady: "Готово",
  stateFinalized: "Зафиксировано",
  stateOther: "Выполняется",
  dryRunValid: "Пробный разбор успешен",
  dryRunInvalid: "Пробный разбор нашёл проблемы",
  sites: "Сайты",
  invitations: "Приглашения",
  sources: "Источники знаний",
  chunks: "Фрагменты знаний",
  warnings: "Предупреждения",
  errors: "Ошибки",
  counts: "Количества",
  noWarnings: "Предупреждений нет",
  transferTitle: "Перенос владельцем",
  fenceWarning: "Запись в источнике закрывается до снятия снимка.",
  target: "Идентификатор целевого пространства",
  targetInvalid: "Введите идентификатор целевого пространства.",
  prepare: "Подготовить перенос",
  sameGate: "Повторная подготовка использует тот же перенос.",
  createTransferArchive: "Создать архив переноса",
  issue: "Выдать ключ чтения",
  credential: "Ключ чтения переноса",
  hide: "Скрыть",
  expiry:
    "Ключ чтения истекает не позже чем через 24 часа. Он остаётся только на этой странице, пока вы его не скроете или не смените пространство.",
  gate: "Перенос",
  cancelExplain:
    "Отмена возможна только до активации целевого пространства. Так не появится вторая активная копия.",
  cancelTransfer: "Отменить перенос",
  cannotCancelFinal: "Зафиксированный перенос отменить нельзя.",
  confirmation: "Подтверждение импорта",
  confirmationInvalid:
    "Введите подтверждение импорта, которое совпадает с этим переносом.",
  observed: "Владелец видел успешный импорт в целевом пространстве",
  finalize: "Завершить перенос",
  attestation:
    "Это ручное подтверждение владельца. Это не криптографическая сверка с целью.",
  sourceStays:
    "После завершения исходное пространство отключается. Его данные остаются здесь, пока вы их не удалите. Автоматически ничего не стирается.",
  cleanupConfirm: "Навсегда удалить перенесённое исходное пространство",
  cleanup: "Удалить перенесённый источник",
  deletionProgress: "Ход удаления",
  enrollTitle: "Доверие к источнику",
  sourceUrl: "HTTPS-адрес источника",
  sourceUrlInvalid: "Введите HTTPS-адрес источника.",
  passwordCredential: "Пароль источника",
  saveEnrollment: "Сохранить доверие к источнику",
  renewEnrollment: "Обновить доверие к источнику",
  removeEnrollment: "Убрать доверие к источнику",
  enrollmentSaved:
    "Доверие к источнику сохранено. Ключ чтения больше не отображается.",
  importsTitle: "Импорты в цель",
  receipt: "Квитанция импорта",
  refresh: "Обновить удаления источника",
  latest: "Последняя квитанция",
  binding: "Идентификаторы привязки",
  noImports: "В этом пространстве нет импортов в цель.",
  genericProblem: "В задаче возникла проблема.",
};

type Words = typeof en;
type WorkspaceRow = {
  id: string;
  name: string;
  role: string;
  lifecycle: string;
  mode: string;
};
type Validation = {
  valid: boolean;
  counts: Record<string, number>;
  sites: number;
  invitations: number;
  knowledgeSources: number;
  knowledgeChunks: number;
  warnings: string[];
  errors: { code: string }[];
};
type Job = {
  id: string;
  kind: string;
  state: string;
  download_ready?: boolean;
  progress?: {
    phase?: string;
    rows?: number | string;
    bytes?: number | string;
  };
  error_code?: string | null;
  validation?: Validation;
};
type Gate = {
  id: string;
  state: string;
  targetWorkspaceId: string;
  exportJobId?: string | null;
  artifactId?: string | null;
  archiveObjectId?: string | null;
  archiveHash?: string | null;
};
type Enrollment = { id: string; sourceUrl: string } | null;
type TargetImport = {
  id: string;
  sourceWorkspaceId: string;
  sourceGateId: string;
  sourceArtifactId: string;
  archiveObjectId: string;
  archiveHash: string;
  targetWorkspaceId: string;
  replayedThrough: { cursor: string; digest: string };
};
type Overview = {
  workspace_id: string;
  lifecycle: string;
  jobs: Job[];
  imports: TargetImport[];
  gates: Gate[];
  enrollment: Enrollment;
};
type Confirmation = {
  artifactId: string;
  archiveObjectId: string;
  archiveHash: string;
  targetWorkspaceId: string;
  replayedThrough: { cursor: string; digest: string };
};

const _UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const HASH_RE = /^[0-9a-f]{64}$/;
const CURSOR_RE = /^(0|[1-9][0-9]{0,19})$/;
const CODE_RE = /^[A-Z0-9_]{1,64}$/;
const COUNT_KEY_RE = /^[A-Za-z0-9_]{1,40}$/;
const TERMINAL = new Set([
  "completed",
  "failed",
  "canceled",
  "cancelled",
  "erased",
  "finalized",
]);

function useWords(): Words {
  return useTranslation().i18n.language.startsWith("ru") ? ru : en;
}

function actionMessage(error: unknown, t: Words): string {
  if (!(error instanceof ApiError)) return t.actionError;
  if (error.code === "TOTP_REQUIRED" || error.code === "FRESH_MFA_REQUIRED")
    return t.totpError;
  if (error.status === 503) return t.unavailable;
  if (error.status === 429) return t.capacityConflict;
  if (error.status === 403) return t.permissionError;
  if (error.status === 409) {
    if (/REPLAY/i.test(error.code)) return t.replayConflict;
    if (/CAPACITY|QUOTA|LIMIT|FULL/i.test(error.code))
      return t.capacityConflict;
    return t.conflict;
  }
  return t.actionError;
}

function kindText(kind: string, t: Words): string {
  if (kind === "export") return t.kindExport;
  if (kind === "validate") return t.kindValidate;
  if (kind === "import") return t.kindImport;
  if (kind === "replay") return t.kindReplay;
  return t.kindOther;
}

function stateText(state: string, t: Words): string {
  if (state === "completed") return t.completed;
  if (state === "queued") return t.stateQueued;
  if (state === "running") return t.stateRunning;
  if (state === "retrying") return t.stateRetrying;
  if (state === "failed") return t.stateFailed;
  if (state === "canceled" || state === "cancelled") return t.stateCanceled;
  if (state === "preparing") return t.statePreparing;
  if (state === "ready") return t.stateReady;
  if (state === "finalized") return t.stateFinalized;
  return t.stateOther;
}

function safeCode(value: unknown): string | null {
  return typeof value === "string" && CODE_RE.test(value) ? value : null;
}

function isValidation(value: unknown): value is Validation {
  if (value === null || typeof value !== "object") return false;
  const row = value as Validation;
  return (
    typeof row.valid === "boolean" &&
    row.counts !== null &&
    typeof row.counts === "object" &&
    typeof row.sites === "number" &&
    typeof row.invitations === "number" &&
    typeof row.knowledgeSources === "number" &&
    typeof row.knowledgeChunks === "number" &&
    Array.isArray(row.warnings) &&
    Array.isArray(row.errors)
  );
}

function isJob(value: unknown): value is Job {
  if (value === null || typeof value !== "object") return false;
  const job = value as Job;
  return (
    isJobUuid(job.id) &&
    typeof job.kind === "string" &&
    typeof job.state === "string"
  );
}

function isGate(value: unknown): value is Gate {
  if (value === null || typeof value !== "object") return false;
  const gate = value as Gate;
  return (
    isJobUuid(gate.id) &&
    typeof gate.state === "string" &&
    typeof gate.targetWorkspaceId === "string"
  );
}

function isImport(value: unknown): value is TargetImport {
  if (value === null || typeof value !== "object") return false;
  const row = value as TargetImport;
  return (
    isJobUuid(row.id) &&
    isJobUuid(row.sourceWorkspaceId) &&
    isJobUuid(row.sourceGateId) &&
    isJobUuid(row.sourceArtifactId) &&
    isJobUuid(row.archiveObjectId) &&
    typeof row.archiveHash === "string" &&
    HASH_RE.test(row.archiveHash) &&
    isJobUuid(row.targetWorkspaceId) &&
    row.replayedThrough !== null &&
    typeof row.replayedThrough === "object" &&
    typeof row.replayedThrough.cursor === "string" &&
    typeof row.replayedThrough.digest === "string"
  );
}

function readOverview(value: unknown): Overview | null {
  if (value === null || typeof value !== "object") return null;
  const row = value as Overview;
  if (!isJobUuid(row.workspace_id) || typeof row.lifecycle !== "string")
    return null;
  if (
    !Array.isArray(row.jobs) ||
    !Array.isArray(row.imports) ||
    !Array.isArray(row.gates)
  )
    return null;
  const enrollment =
    row.enrollment === null
      ? null
      : row.enrollment !== null &&
          typeof row.enrollment === "object" &&
          isJobUuid(row.enrollment.id) &&
          typeof row.enrollment.sourceUrl === "string"
        ? { id: row.enrollment.id, sourceUrl: row.enrollment.sourceUrl }
        : undefined;
  if (enrollment === undefined) return null;
  return {
    workspace_id: row.workspace_id,
    lifecycle: row.lifecycle,
    jobs: row.jobs.filter(isJob),
    imports: row.imports.filter(isImport),
    gates: row.gates.filter(isGate),
    enrollment,
  };
}

function boundProof(gate: Gate): gate is Gate & {
  artifactId: string;
  archiveObjectId: string;
  archiveHash: string;
  targetWorkspaceId: string;
} {
  return (
    isJobUuid(gate.artifactId) &&
    isJobUuid(gate.archiveObjectId) &&
    typeof gate.archiveHash === "string" &&
    HASH_RE.test(gate.archiveHash) &&
    isJobUuid(gate.targetWorkspaceId)
  );
}

function parseConfirmation(raw: string, gate: Gate): Confirmation | null {
  if (!boundProof(gate)) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed))
    return null;
  const row = parsed as Record<string, unknown>;
  const keys = Object.keys(row).sort();
  if (
    keys.length !== 5 ||
    keys[0] !== "archiveHash" ||
    keys[1] !== "archiveObjectId" ||
    keys[2] !== "artifactId" ||
    keys[3] !== "replayedThrough" ||
    keys[4] !== "targetWorkspaceId"
  )
    return null;
  const through = row.replayedThrough;
  if (through === null || typeof through !== "object" || Array.isArray(through))
    return null;
  const throughKeys = Object.keys(through).sort();
  if (
    throughKeys.length !== 2 ||
    throughKeys[0] !== "cursor" ||
    throughKeys[1] !== "digest"
  )
    return null;
  const cursor = (through as { cursor: unknown }).cursor;
  const digest = (through as { digest: unknown }).digest;
  if (
    row.artifactId !== gate.artifactId ||
    row.archiveObjectId !== gate.archiveObjectId ||
    row.archiveHash !== gate.archiveHash ||
    row.targetWorkspaceId !== gate.targetWorkspaceId ||
    typeof cursor !== "string" ||
    !CURSOR_RE.test(cursor) ||
    typeof digest !== "string" ||
    !HASH_RE.test(digest)
  )
    return null;
  return {
    artifactId: gate.artifactId,
    archiveObjectId: gate.archiveObjectId,
    archiveHash: gate.archiveHash,
    targetWorkspaceId: gate.targetWorkspaceId,
    replayedThrough: { cursor, digest },
  };
}

function httpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

function receiptJson(row: TargetImport): string {
  return JSON.stringify({
    artifactId: row.sourceArtifactId,
    archiveObjectId: row.archiveObjectId,
    archiveHash: row.archiveHash,
    targetWorkspaceId: row.targetWorkspaceId,
    replayedThrough: {
      cursor: row.replayedThrough.cursor,
      digest: row.replayedThrough.digest,
    },
  });
}

function postJson<T>(
  path: string,
  body: unknown,
  key?: string,
  signal?: AbortSignal,
) {
  return api<T>(path, {
    method: "POST",
    body: JSON.stringify(body),
    headers: key === undefined ? undefined : { "idempotency-key": key },
    signal,
  });
}

function ErrorLine({ message, t }: { message?: string; t: Words }) {
  if (!message) return null;
  return (
    <p className="settings-error">
      {message}
      {message === t.totpError && (
        <>
          {" "}
          <Link to="/security">{t.security}</Link>
        </>
      )}
    </p>
  );
}

function DryRun({ validation, t }: { validation: Validation; t: Words }) {
  const counts = Object.entries(validation.counts).filter(
    ([key, count]) => COUNT_KEY_RE.test(key) && typeof count === "number",
  );
  const warnings = validation.warnings.filter((item) => CODE_RE.test(item));
  const errors = validation.errors
    .map((item) => safeCode(item?.code))
    .filter((item): item is string => item !== null);
  return (
    <div>
      <p>{validation.valid ? t.dryRunValid : t.dryRunInvalid}</p>
      <p>
        {t.sites}: {validation.sites}
      </p>
      <p>
        {t.invitations}: {validation.invitations}
      </p>
      <p>
        {t.sources}: {validation.knowledgeSources}
      </p>
      <p>
        {t.chunks}: {validation.knowledgeChunks}
      </p>
      <p>{t.counts}</p>
      {counts.map(([key, count]) => (
        <p key={key}>
          {key}: {count}
        </p>
      ))}
      <p>{t.warnings}</p>
      {warnings.length === 0 && <p>{t.noWarnings}</p>}
      {warnings.map((item) => (
        <p key={item}>{item}</p>
      ))}
      <p>{t.errors}</p>
      {errors.map((item) => (
        <p className="settings-error" key={item}>
          {item}
        </p>
      ))}
    </div>
  );
}

function JobArticle({
  workspaceId,
  job,
  canImport,
}: {
  workspaceId: string;
  job: Job;
  canImport: boolean;
}) {
  const t = useWords();
  const client = useQueryClient();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const needsDetail = job.kind === "validate" && !isValidation(job.validation);
  const detail = useQuery({
    queryKey: ["portability-job", workspaceId, job.id],
    enabled: needsDetail,
    retry: false,
    queryFn: ({ signal }) =>
      api<Job>(`/api/v1/workspaces/${workspaceId}/portability/jobs/${job.id}`, {
        signal,
      }),
    refetchInterval: (query) =>
      query.state.error || isValidation(query.state.data?.validation)
        ? false
        : 1000,
  });
  const validation = isValidation(job.validation)
    ? job.validation
    : isValidation(detail.data?.validation)
      ? detail.data.validation
      : undefined;
  const active = job.kind !== "replay" && !TERMINAL.has(job.state);
  const rows = job.progress?.rows;
  const bytes = job.progress?.bytes;
  const problem = safeCode(job.error_code);

  async function retry() {
    if (busy || job.state !== "retrying") return;
    setBusy(true);
    setError(undefined);
    try {
      await postJson(
        `/api/v1/workspaces/${workspaceId}/portability/jobs/${job.id}/retry`,
        {},
      );
      await client.invalidateQueries({
        queryKey: ["portability-overview", workspaceId],
      });
    } catch (caught) {
      setError(actionMessage(caught, t));
    } finally {
      setBusy(false);
    }
  }

  async function cancel() {
    if (busy || !active) return;
    setBusy(true);
    setError(undefined);
    try {
      await postJson(
        `/api/v1/workspaces/${workspaceId}/portability/jobs/${job.id}/cancel`,
        {},
      );
      await client.invalidateQueries({
        queryKey: ["portability-overview", workspaceId],
      });
    } catch (caught) {
      setError(actionMessage(caught, t));
    } finally {
      setBusy(false);
    }
  }

  async function importArchive() {
    if (busy || !canImport || !validation?.valid) return;
    setBusy(true);
    setError(undefined);
    try {
      await postJson(
        `/api/v1/workspaces/${workspaceId}/portability/imports`,
        { validationId: job.id },
        crypto.randomUUID(),
      );
      await client.invalidateQueries({
        queryKey: ["portability-overview", workspaceId],
      });
    } catch (caught) {
      setError(actionMessage(caught, t));
    } finally {
      setBusy(false);
    }
  }

  return (
    <article
      className="settings-card"
      data-testid={`portability-job-${job.id}`}
    >
      <p>
        {t.kind}: {kindText(job.kind, t)}
      </p>
      <p>
        {t.state}: <span>{stateText(job.state, t)}</span>
      </p>
      <p>
        {t.progress}:{" "}
        {typeof job.progress?.phase === "string"
          ? stateText(job.progress.phase, t)
          : t.stateOther}
      </p>
      <p>
        {t.rows}:{" "}
        {typeof rows === "number" || typeof rows === "string"
          ? String(rows)
          : "0"}
      </p>
      <p>
        {t.bytes}:{" "}
        {typeof bytes === "number" || typeof bytes === "string"
          ? String(bytes)
          : "0"}
      </p>
      {problem && (
        <p className="settings-error">
          {t.problem}: {t.genericProblem} ({problem})
        </p>
      )}
      {job.state === "completed" && <p>{t.completed}</p>}
      {validation && <DryRun validation={validation} t={t} />}
      {job.download_ready === true && (
        <p>
          <a
            href={`/api/v1/workspaces/${workspaceId}/portability/jobs/${job.id}/download`}
          >
            {t.download}
          </a>
        </p>
      )}
      {job.state === "retrying" && (
        <button type="button" onClick={() => void retry()} disabled={busy}>
          {busy ? t.working : t.retry}
        </button>
      )}
      {active && (
        <button type="button" onClick={() => void cancel()} disabled={busy}>
          {busy ? t.working : t.cancel}
        </button>
      )}
      {canImport && validation?.valid === true && job.kind === "validate" && (
        <button
          type="button"
          onClick={() => void importArchive()}
          disabled={busy}
        >
          {busy ? t.working : t.importArchive}
        </button>
      )}
      <ErrorLine message={error} t={t} />
    </article>
  );
}

function GateCard({
  workspaceId,
  gate,
  lifecycle,
  onSecret,
}: {
  workspaceId: string;
  gate: Gate;
  lifecycle: string;
  onSecret: (value: string) => void;
}) {
  const t = useWords();
  const client = useQueryClient();
  const confirmId = useId();
  const observedId = useId();
  const cleanupId = useId();
  const textId = useId();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [cleanupJobId, setCleanupJobId] = useState<string>();
  const open = lifecycle === "active";
  const proof = boundProof(gate);
  const unbound =
    gate.state === "ready" && !isJobUuid(gate.exportJobId) && !proof;
  const cancelable =
    open &&
    gate.state !== "finalized" &&
    gate.state !== "canceled" &&
    gate.state !== "erased";

  async function run(task: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await task();
      await client.invalidateQueries({
        queryKey: ["portability-overview", workspaceId],
      });
    } catch (caught) {
      setError(actionMessage(caught, t));
    } finally {
      setBusy(false);
    }
  }

  function prepareAgain(event: FormEvent) {
    event.preventDefault();
    if (!open || !isJobUuid(gate.targetWorkspaceId)) {
      setError(t.targetInvalid);
      return;
    }
    void run(() =>
      postJson(`/api/v1/workspaces/${workspaceId}/portability/transfers`, {
        gateId: gate.id,
        targetWorkspaceId: gate.targetWorkspaceId,
      }).then(() => undefined),
    );
  }

  function createArchive() {
    void run(() =>
      postJson(
        `/api/v1/workspaces/${workspaceId}/portability/transfers/${gate.id}/export`,
        {},
        crypto.randomUUID(),
      ).then(() => undefined),
    );
  }

  function issue() {
    if (!proof) return;
    void run(async () => {
      const issued = await postJson<{
        credential?: unknown;
        expiresAt?: unknown;
      }>(
        `/api/v1/workspaces/${workspaceId}/portability/transfers/${gate.id}/credential`,
        {
          artifactId: gate.artifactId,
          archiveObjectId: gate.archiveObjectId,
          archiveHash: gate.archiveHash,
          targetWorkspaceId: gate.targetWorkspaceId,
        },
      );
      if (
        typeof issued.credential !== "string" ||
        issued.credential.length === 0
      ) {
        setError(t.actionError);
        return;
      }
      onSecret(issued.credential);
    });
  }

  function cancel(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const confirm = event.currentTarget.elements.namedItem("confirm");
    if (!(confirm instanceof HTMLInputElement) || !confirm.checked) return;
    void run(() =>
      postJson(
        `/api/v1/workspaces/${workspaceId}/portability/transfers/${gate.id}/cancel`,
        {},
      ).then(() => undefined),
    );
  }

  function finalize(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const observed = form.elements.namedItem("observed");
    const confirmation = form.elements.namedItem("confirmation");
    if (!(observed instanceof HTMLInputElement) || !observed.checked) return;
    if (!(confirmation instanceof HTMLTextAreaElement)) return;
    const tuple = parseConfirmation(confirmation.value, gate);
    if (!tuple) {
      setError(t.confirmationInvalid);
      return;
    }
    void run(() =>
      postJson(
        `/api/v1/workspaces/${workspaceId}/portability/transfers/${gate.id}/finalize`,
        tuple,
      ).then(() => undefined),
    );
  }

  function cleanup(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const confirm = event.currentTarget.elements.namedItem("permanent");
    if (!(confirm instanceof HTMLInputElement) || !confirm.checked) return;
    void run(async () => {
      const job = await postJson<{ id?: unknown }>(
        `/api/v1/workspaces/${workspaceId}/portability/transfers/${gate.id}/cleanup`,
        {},
      );
      if (!isJobUuid(job.id)) {
        setError(t.actionError);
        return;
      }
      setCleanupJobId(job.id);
    });
  }

  return (
    <div className="settings-card">
      <h3>
        {t.gate} {gate.id}
      </h3>
      <p>
        {t.state}: <span>{stateText(gate.state, t)}</span>
      </p>
      <p>
        {t.target}: {gate.targetWorkspaceId}
      </p>
      {gate.state === "preparing" && open && (
        <form onSubmit={prepareAgain}>
          <p>{t.sameGate}</p>
          <button type="submit" disabled={busy}>
            {busy ? t.working : t.prepare}
          </button>
        </form>
      )}
      {unbound && open && (
        <button type="button" onClick={createArchive} disabled={busy}>
          {busy ? t.working : t.createTransferArchive}
        </button>
      )}
      {proof && open && gate.state !== "finalized" && (
        <>
          <p>{t.expiry}</p>
          <button type="button" onClick={issue} disabled={busy}>
            {busy ? t.working : t.issue}
          </button>
          <form onSubmit={finalize}>
            <label htmlFor={textId}>{t.confirmation}</label>
            <textarea id={textId} name="confirmation" required />
            <input id={observedId} name="observed" type="checkbox" required />
            <label htmlFor={observedId}>{t.observed}</label>
            <p>{t.attestation}</p>
            <p>{t.sourceStays}</p>
            <button type="submit" disabled={busy}>
              {busy ? t.working : t.finalize}
            </button>
          </form>
        </>
      )}
      {cancelable && (
        <form onSubmit={cancel}>
          <input id={confirmId} name="confirm" type="checkbox" required />
          <label htmlFor={confirmId}>{t.cancelExplain}</label>
          <button type="submit" disabled={busy}>
            {busy ? t.working : t.cancelTransfer}
          </button>
        </form>
      )}
      {!cancelable && <p>{t.cannotCancelFinal}</p>}
      {lifecycle === "transferred" && gate.state === "finalized" && (
        <form onSubmit={cleanup}>
          <input id={cleanupId} name="permanent" type="checkbox" required />
          <label htmlFor={cleanupId}>{t.cleanupConfirm}</label>
          <button type="submit" disabled={busy}>
            {busy ? t.working : t.cleanup}
          </button>
          {cleanupJobId && (
            <p>
              <Link to={`/deletion-jobs/${cleanupJobId}`}>
                {t.deletionProgress}
              </Link>
            </p>
          )}
        </form>
      )}
      <ErrorLine message={error} t={t} />
    </div>
  );
}

export function PortabilityPage() {
  const t = useWords();
  const client = useQueryClient();
  const [params, setParams] = useSearchParams();
  const requested = params.get("workspace_id");
  const workspaceId = isJobUuid(requested) ? requested : "";
  const selectId = useId();
  const fileId = useId();
  const targetId = useId();
  const sourceId = useId();
  const credentialId = useId();
  const secretId = useId();
  const uploadAbort = useRef<AbortController | null>(null);
  const [draftGateId, setDraftGateId] = useState<string>(() =>
    crypto.randomUUID(),
  );
  const currentScope = useRef({ id: workspaceId, version: 0 });
  if (currentScope.current.id !== workspaceId)
    currentScope.current = {
      id: workspaceId,
      version: currentScope.current.version + 1,
    };
  const scopeVersion = currentScope.current.version;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [accepted, setAccepted] = useState(false);
  const [secret, setSecret] = useState("");
  const [savedTrust, setSavedTrust] = useState(false);

  const workspaces = useQuery({
    queryKey: ["portability-workspaces"],
    retry: false,
    queryFn: ({ signal }) =>
      api<{ workspaces: WorkspaceRow[] }>(
        "/api/v1/account/portability-workspaces",
        { signal },
      ),
  });
  const rows = (workspaces.data?.workspaces ?? []).filter(
    (row) =>
      isJobUuid(row.id) && (row.role === "owner" || row.role === "admin"),
  );
  const selected = rows.find((row) => row.id === workspaceId) ?? null;
  const overviewQuery = useQuery({
    queryKey: ["portability-overview", selected?.id ?? ""],
    enabled: selected !== null,
    retry: false,
    queryFn: async ({ signal }) => {
      const body = await api<unknown>(
        `/api/v1/workspaces/${selected?.id}/portability/overview`,
        { signal },
      );
      const overview = readOverview(body);
      if (!overview) throw new ApiError("REQUEST_FAILED", 200);
      return overview;
    },
    refetchInterval: (query) => (query.state.error ? false : 1000),
  });
  const overview = overviewQuery.data ?? null;
  const lifecycle = overview?.lifecycle ?? selected?.lifecycle ?? "";
  const active = lifecycle === "active";
  const trusted =
    overview?.enrollment !== null && overview?.enrollment !== undefined;

  useEffect(() => {
    if (!workspaceId && rows[0]) {
      const next = new URLSearchParams(params);
      next.set("workspace_id", rows[0].id);
      setParams(next, { replace: true });
    }
  }, [params, rows, setParams, workspaceId]);

  useEffect(() => {
    setSecret("");
    setDraftGateId(isJobUuid(workspaceId) ? crypto.randomUUID() : "");
    setSavedTrust(false);
    uploadAbort.current?.abort();
    return () => {
      setSecret("");
      uploadAbort.current?.abort();
    };
  }, [workspaceId]);

  function chooseWorkspace(value: string) {
    if (!isJobUuid(value)) return;
    const next = new URLSearchParams(params);
    next.set("workspace_id", value);
    setParams(next);
  }

  async function createArchive() {
    if (!selected || !active || busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await postJson(
        `/api/v1/workspaces/${selected.id}/portability/exports`,
        {},
        crypto.randomUUID(),
      );
      await client.invalidateQueries({
        queryKey: ["portability-overview", selected.id],
      });
    } catch (caught) {
      setError(actionMessage(caught, t));
    } finally {
      setBusy(false);
    }
  }

  async function upload(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!selected || !active || busy) return;
    const input = event.currentTarget.elements.namedItem("archive");
    if (
      !(input instanceof HTMLInputElement) ||
      !input.files ||
      input.files.length !== 1
    ) {
      setError(t.zipOnly);
      return;
    }
    const file = input.files[0];
    if (!file?.name.toLowerCase().endsWith(".zip")) {
      setError(t.zipOnly);
      return;
    }
    const controller = new AbortController();
    uploadAbort.current?.abort();
    uploadAbort.current = controller;
    setBusy(true);
    setAccepted(false);
    setError(undefined);
    try {
      const receipt = await api<{ id?: unknown; sha256?: unknown }>(
        `/api/v1/workspaces/${selected.id}/portability/uploads`,
        {
          method: "POST",
          body: file,
          headers: { "Content-Type": "application/zip" },
          signal: controller.signal,
        },
      );
      if (
        !isJobUuid(receipt.id) ||
        typeof receipt.sha256 !== "string" ||
        !HASH_RE.test(receipt.sha256)
      ) {
        setError(t.actionError);
        return;
      }
      await postJson(
        `/api/v1/workspaces/${selected.id}/portability/validations`,
        { archiveRef: receipt.id, sha256: receipt.sha256 },
        crypto.randomUUID(),
        controller.signal,
      );
      setAccepted(true);
      input.value = "";
      await client.invalidateQueries({
        queryKey: ["portability-overview", selected.id],
      });
    } catch (caught) {
      if (!controller.signal.aborted) setError(actionMessage(caught, t));
    } finally {
      if (uploadAbort.current === controller) uploadAbort.current = null;
      setBusy(false);
    }
  }

  function prepare(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (selected?.role !== "owner" || !active || busy) return;
    const raw = new FormData(event.currentTarget).get("target");
    const target = typeof raw === "string" ? raw.trim() : "";
    if (!isJobUuid(target) || target === selected.id) {
      setError(t.targetInvalid);
      return;
    }
    setBusy(true);
    setError(undefined);
    void postJson(`/api/v1/workspaces/${selected.id}/portability/transfers`, {
      gateId: draftGateId,
      targetWorkspaceId: target,
    })
      .then(() => {
        setDraftGateId(crypto.randomUUID());
        return client.invalidateQueries({
          queryKey: ["portability-overview", selected.id],
        });
      })
      .catch((caught: unknown) => setError(actionMessage(caught, t)))
      .finally(() => setBusy(false));
  }

  function saveEnrollment(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (selected?.role !== "owner") return;
    const form = event.currentTarget;
    const source = new FormData(form).get("sourceUrl");
    const password = form.elements.namedItem("credential");
    const sourceUrl = typeof source === "string" ? source.trim() : "";
    if (!httpsUrl(sourceUrl)) {
      setError(t.sourceUrlInvalid);
      return;
    }
    if (!(password instanceof HTMLInputElement) || password.value.length === 0)
      return;
    const credential = password.value;
    const renew = overview?.enrollment?.id;
    const importingRenew =
      lifecycle === "importing" && typeof renew === "string";
    if (!active && !importingRenew) return;
    password.value = "";
    setBusy(true);
    setError(undefined);
    setSavedTrust(false);
    void postJson(`/api/v1/workspaces/${selected.id}/portability/enrollment`, {
      sourceUrl,
      credential,
      ...(renew ? { enrollmentId: renew } : {}),
    })
      .then(() => {
        setSavedTrust(true);
        return client.invalidateQueries({
          queryKey: ["portability-overview", selected.id],
        });
      })
      .catch((caught: unknown) => setError(actionMessage(caught, t)))
      .finally(() => {
        password.value = "";
        setBusy(false);
      });
  }

  function removeEnrollment() {
    if (selected?.role !== "owner" || !active || !overview?.enrollment || busy)
      return;
    const enrollmentId = overview.enrollment.id;
    setBusy(true);
    setError(undefined);
    void postJson(
      `/api/v1/workspaces/${selected.id}/portability/enrollment/remove`,
      {
        enrollmentId,
      },
    )
      .then(() =>
        client.invalidateQueries({
          queryKey: ["portability-overview", selected.id],
        }),
      )
      .catch((caught: unknown) => setError(actionMessage(caught, t)))
      .finally(() => setBusy(false));
  }

  function refreshDeletions(importJobId: string) {
    if (!selected || !active || busy) return;
    setBusy(true);
    setError(undefined);
    void postJson(
      `/api/v1/workspaces/${selected.id}/portability/replays`,
      { importJobId },
      crypto.randomUUID(),
    )
      .then(() =>
        client.invalidateQueries({
          queryKey: ["portability-overview", selected.id],
        }),
      )
      .catch((caught: unknown) => setError(actionMessage(caught, t)))
      .finally(() => setBusy(false));
  }

  const pageError =
    workspaces.error !== null && workspaces.error !== undefined
      ? actionMessage(workspaces.error, t)
      : overviewQuery.error
        ? actionMessage(overviewQuery.error, t)
        : undefined;
  const showTotp = pageError === t.totpError;
  const preparing = overview?.gates.some(
    (gate) => gate.state === "preparing" || gate.state === "ready",
  );

  return (
    <div className="settings-page">
      <h1>{t.title}</h1>
      <p>
        <Link to={selected ? `/inbox?workspace_id=${selected.id}` : "/inbox"}>
          {t.inbox}
        </Link>
      </p>
      <p>
        <Link to="/security">{t.security}</Link>
      </p>
      {workspaces.isLoading && <p>{t.loading}</p>}
      {pageError && (
        <p className="settings-error">
          {pageError === t.totpError
            ? t.totpError
            : pageError === t.unavailable
              ? t.unavailable
              : showTotp
                ? t.totpError
                : pageError}
          {showTotp && (
            <>
              {" "}
              <Link to="/security">{t.security}</Link>
            </>
          )}
        </p>
      )}
      {workspaces.isSuccess && rows.length === 0 && (
        <p className="settings-error">{t.denied}</p>
      )}
      {rows.length > 0 && (
        <>
          <label htmlFor={selectId}>{t.workspace}</label>
          <select
            id={selectId}
            value={selected?.id ?? ""}
            onChange={(event) => chooseWorkspace(event.target.value)}
          >
            {rows.map((row) => (
              <option key={row.id} value={row.id}>
                {row.name}
              </option>
            ))}
          </select>
        </>
      )}
      {selected && overviewQuery.isLoading && <p>{t.loading}</p>}
      {selected && overview && (
        <>
          {active && (
            <form
              className="settings-card"
              onSubmit={(event) => {
                event.preventDefault();
                void createArchive();
              }}
            >
              <p>{t.exportHelp}</p>
              <button type="submit" disabled={busy}>
                {busy ? t.working : t.createArchive}
              </button>
            </form>
          )}
          {active && (
            <form
              key={`upload-${selected.id}`}
              className="settings-card"
              onSubmit={(event) => void upload(event)}
            >
              <p>{t.notTrusted}</p>
              <p>{t.preserves}</p>
              {selected.role === "admin" && <p>{t.adminTrust}</p>}
              <label htmlFor={fileId}>{t.file}</label>
              <input
                id={fileId}
                name="archive"
                type="file"
                accept=".zip,application/zip"
                required
              />
              {accepted && <p>{t.uploadAccepted}</p>}
              <ErrorLine message={error} t={t} />
              <button type="submit" disabled={busy}>
                {busy ? t.working : t.upload}
              </button>
            </form>
          )}
          {!active && <ErrorLine message={error} t={t} />}
          {overview.jobs.map((job) => (
            <JobArticle
              key={job.id}
              workspaceId={selected.id}
              job={job}
              canImport={
                active &&
                trusted &&
                (selected.role === "owner" || selected.role === "admin")
              }
            />
          ))}
          {selected.role === "owner" && (
            <section className="settings-card">
              <h2>{t.transferTitle}</h2>
              <p>{t.fenceWarning}</p>
              {secret && (
                <>
                  <label htmlFor={secretId}>{t.credential}</label>
                  <textarea id={secretId} readOnly value={secret} />
                  <button type="button" onClick={() => setSecret("")}>
                    {t.hide}
                  </button>
                </>
              )}
              {active && !preparing && (
                <form onSubmit={prepare}>
                  <label htmlFor={targetId}>{t.target}</label>
                  <input
                    id={targetId}
                    name="target"
                    required
                    autoComplete="off"
                  />
                  <button type="submit" disabled={busy}>
                    {busy ? t.working : t.prepare}
                  </button>
                </form>
              )}
              {overview.gates.map((gate) => (
                <GateCard
                  key={gate.id}
                  workspaceId={selected.id}
                  gate={gate}
                  lifecycle={lifecycle}
                  onSecret={(value) => {
                    if (
                      mounted.current &&
                      currentScope.current.id === selected.id &&
                      currentScope.current.version === scopeVersion
                    )
                      setSecret(value);
                  }}
                />
              ))}
            </section>
          )}
          {selected.role === "owner" &&
            (active || (lifecycle === "importing" && trusted)) && (
              <form
                key={`enrollment-${selected.id}`}
                className="settings-card"
                onSubmit={saveEnrollment}
              >
                <h2>{t.enrollTitle}</h2>
                {overview.enrollment && (
                  <p>
                    {overview.enrollment.id} {overview.enrollment.sourceUrl}
                  </p>
                )}
                <label htmlFor={sourceId}>{t.sourceUrl}</label>
                <input
                  id={sourceId}
                  name="sourceUrl"
                  type="url"
                  required
                  autoComplete="off"
                />
                <label htmlFor={credentialId}>{t.passwordCredential}</label>
                <input
                  id={credentialId}
                  name="credential"
                  type="password"
                  required
                  autoComplete="off"
                  maxLength={128}
                />
                {savedTrust && <p>{t.enrollmentSaved}</p>}
                <button type="submit" disabled={busy}>
                  {busy
                    ? t.working
                    : overview.enrollment
                      ? t.renewEnrollment
                      : t.saveEnrollment}
                </button>
                {active && overview.enrollment && (
                  <button
                    type="button"
                    onClick={removeEnrollment}
                    disabled={busy}
                  >
                    {t.removeEnrollment}
                  </button>
                )}
              </form>
            )}
          <section className="settings-card">
            <h2>{t.importsTitle}</h2>
            {overview.imports.length === 0 && <p>{t.noImports}</p>}
            {overview.imports.map((row) => (
              <div key={row.id}>
                <p>{t.binding}</p>
                <p>{row.id}</p>
                <p>{row.sourceWorkspaceId}</p>
                <p>{row.sourceGateId}</p>
                <label htmlFor={`receipt-${row.id}`}>{t.receipt}</label>
                <textarea
                  id={`receipt-${row.id}`}
                  readOnly
                  value={receiptJson(row)}
                />
                <p>{t.latest}</p>
                <p>{row.replayedThrough.cursor}</p>
                <p>{row.replayedThrough.digest}</p>
                {active && (
                  <button
                    type="button"
                    onClick={() => refreshDeletions(row.id)}
                    disabled={busy}
                  >
                    {busy ? t.working : t.refresh}
                  </button>
                )}
              </div>
            ))}
          </section>
        </>
      )}
    </div>
  );
}
