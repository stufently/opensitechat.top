import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api, ApiError } from "../../api.js";
import type { Report } from "../../../../../packages/domain/src/reporting/metrics.js";
export function ReportsPage({ workspace }: { workspace: { id: string } }) {
  const { i18n } = useTranslation();
  const ru = i18n.language.startsWith("ru");
  const t = ru
    ? {
        title: "Отчёты",
        from: "С (UTC)",
        to: "До, не включая (UTC)",
        site: "Сайт",
        all: "Все сайты",
        initial: "Только первый цикл ожидания",
        apply: "Показать",
        csv: "Скачать CSV",
        new: "Новые обращения",
        cycle: "Циклы ожидания",
        answered: "С ответом оператора",
        pending: "Ожидают ответа",
        unanswered: "Без ответа оператора",
        closed: "Закрыты без ответа",
        median: "Медиана рабочего времени, сек.",
        p90: "90-й процентиль, сек.",
        sample: "Число ответов",
        excluded: "Исключено из времени ответа",
        sla: "Циклы в расчёте SLA",
        breach: "Нарушения SLA",
        breachRate: "Доля нарушений SLA",
        good: "Хорошие оценки",
        bad: "Плохие оценки",
        ratings: "Число оценок",
        goodRate: "Доля хороших оценок",
        confirmed: "Посетитель подтвердил помощь ИИ",
        silent: "Молчание после ИИ ≥24 ч",
        asof: "Состояние на",
        empty: "Нет данных",
        hint: "Время первого ответа оператора в цикле ожидания. ИИ и заметки не завершают ожидание. Молчание не означает успех. Период — до 90 дней.",
        error: "Не удалось загрузить отчёт. Проверьте период и доступ.",
      }
    : {
        title: "Reports",
        from: "From (UTC)",
        to: "Until, exclusive (UTC)",
        site: "Site",
        all: "All sites",
        initial: "Initial waiting cycle only",
        apply: "Apply",
        csv: "Download CSV",
        new: "New conversations",
        cycle: "Waiting cycles",
        answered: "Answered by a person",
        pending: "Pending reply",
        unanswered: "Unanswered by a person",
        closed: "Closed without reply",
        median: "Median business seconds",
        p90: "90th percentile seconds",
        sample: "Reply sample size",
        excluded: "Excluded from reply time",
        sla: "SLA eligible cycles",
        breach: "SLA breaches",
        breachRate: "SLA breach rate",
        good: "Good ratings",
        bad: "Bad ratings",
        ratings: "Rating sample size",
        goodRate: "Good rating rate",
        confirmed: "Visitor confirmed AI helped",
        silent: "Silent after AI ≥24h",
        asof: "As of",
        empty: "No data",
        hint: "Time to first human reply in a waiting cycle. AI and notes keep the cycle open. Silence does not mean success. Maximum period: 90 days.",
        error: "Could not load report. Check the period and access.",
      };
  const until = new Date(Date.now() + 86400000).toISOString().slice(0, 10);
  const [from, setFrom] = useState(
      new Date(Date.now() - 29 * 86400000).toISOString().slice(0, 10),
    ),
    [to, setTo] = useState(until),
    [site, setSite] = useState(""),
    [initial, setInitial] = useState(false),
    [filters, setFilters] = useState<string>(),
    [downloadError, setDownloadError] = useState(false),
    [downloading, setDownloading] = useState(false);
  const sites = useQuery({
    queryKey: ["sites", workspace.id],
    queryFn: () =>
      api<{ items: { id: string; name: string }[] }>(
        `/api/v1/workspaces/${workspace.id}/sites`,
      ),
  });
  const report = useQuery({
    queryKey: ["reports", workspace.id, filters],
    enabled: !!filters,
    queryFn: () =>
      api<Report>(`/api/v1/workspaces/${workspace.id}/reports?${filters}`),
  });
  const r = report.data;
  const value = (v: number | null, rate = false) =>
    v === null
      ? t.empty
      : rate
        ? `${(v * 100).toFixed(1)}%`
        : new Intl.NumberFormat(ru ? "ru" : "en", {
            maximumFractionDigits: 2,
          }).format(v);
  async function download() {
    if (!filters || downloading) return;
    setDownloading(true);
    setDownloadError(false);
    try {
      const response = await fetch(
        `/api/v1/workspaces/${workspace.id}/reports.csv?${filters}`,
        { credentials: "same-origin" },
      );
      if (!response.ok) throw new ApiError("REPORT_FAILED", response.status);
      const url = URL.createObjectURL(await response.blob());
      try {
        const link = document.createElement("a");
        link.href = url;
        link.download = "opensitechat-report.csv";
        link.click();
      } finally {
        setTimeout(() => URL.revokeObjectURL(url), 1000);
      }
    } catch {
      setDownloadError(true);
    } finally {
      setDownloading(false);
    }
  }
  const rows: [string, number | null, boolean?][] = r
    ? [
        [t.new, r.new_conversations],
        [t.cycle, r.cycles.total],
        [t.answered, r.cycles.answered],
        [t.pending, r.cycles.pending],
        [t.unanswered, r.cycles.unanswered],
        [t.closed, r.cycles.closed_without_reply],
        [t.median, r.first_reply.median_business_seconds],
        [t.p90, r.first_reply.p90_business_seconds],
        [t.sample, r.first_reply.sample_size],
        [t.excluded, r.first_reply.excluded],
        [t.sla, r.sla.eligible],
        [t.breach, r.sla.breached],
        [t.breachRate, r.sla.breach_rate, true],
        [t.good, r.csat.good],
        [t.bad, r.csat.bad],
        [t.ratings, r.csat.sample_size],
        [t.goodRate, r.csat.good_rate, true],
        [t.confirmed, r.ai.confirmed_resolutions],
        [t.silent, r.ai.silent_24h],
      ]
    : [];
  return (
    <div className="page">
      <header className="page-header">
        <div>
          <h1>{t.title}</h1>
          <p>{t.hint}</p>
        </div>
      </header>
      <form
        className="report-filters"
        onSubmit={(event) => {
          event.preventDefault();
          setDownloadError(false);
          const query = new URLSearchParams({
            from: `${from}T00:00:00Z`,
            to: `${to}T00:00:00Z`,
            initial_only: String(initial),
          });
          if (site) query.set("site_id", site);
          setFilters(query.toString());
        }}
      >
        <label>
          {t.from}
          <input
            type="date"
            required
            value={from}
            onChange={(e) => setFrom(e.target.value)}
          />
        </label>
        <label>
          {t.to}
          <input
            type="date"
            required
            value={to}
            onChange={(e) => setTo(e.target.value)}
          />
        </label>
        <label>
          {t.site}
          <select
            aria-label={t.site}
            value={site}
            onChange={(e) => setSite(e.target.value)}
          >
            <option value="">{t.all}</option>
            {sites.data?.items.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          <input
            type="checkbox"
            checked={initial}
            onChange={(e) => setInitial(e.target.checked)}
          />
          {t.initial}
        </label>
        <button type="submit" disabled={report.isFetching}>
          {t.apply}
        </button>
      </form>
      {(report.error || downloadError || sites.error) && (
        <p role="alert">{t.error}</p>
      )}
      {r && (
        <>
          <p>
            {r.period.from} ≤ UTC &lt; {r.period.to}
          </p>
          <p>
            {t.asof}: {r.as_of}
          </p>
          <button
            type="button"
            disabled={downloading}
            onClick={() => void download()}
          >
            {t.csv}
          </button>
          <dl className="report-metrics">
            {rows.map(([label, n, rate]) => (
              <div key={label}>
                <dt>{label}</dt>
                <dd>{value(n, rate)}</dd>
              </div>
            ))}
          </dl>
        </>
      )}
    </div>
  );
}
