import { useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api, post } from "./api.js";

type ReviewLabel = "grounded" | "correct_handoff" | "bad";
type ActivationCase = {
  id: string;
  question: string;
  state: string;
  answer: string | null;
  answer_sha256: string | null;
  handoff: boolean | null;
  label: ReviewLabel | null;
  citation_ids: string[] | null;
};
type ActivationSuite = {
  id: string;
  state: string;
  snapshot_sha256: string;
  cases: ActivationCase[];
  can_approve: boolean;
  identity?: { provider: string; model: string };
};
export function SiteActivation({
  prefix,
  settings,
  onChange,
}: {
  prefix: string;
  settings: {
    available_providers: string[];
    autopilot_enabled: boolean;
    autopilot_version: number;
    approval_current: boolean;
    provider: string;
  };
  onChange: () => void;
}) {
  const { t } = useTranslation();
  const storageKey = `osc:ai-activation:${prefix}`;
  const [suiteId, setSuite] = useState<string>(() => {
    try {
      return localStorage.getItem(storageKey) ?? "";
    } catch {
      return "";
    }
  });
  const [questions, setQuestions] = useState("");
  const [requestKey, setRequestKey] = useState(() => crypto.randomUUID());
  const [acknowledge, setAcknowledge] = useState(false);
  const suite = useQuery({
    queryKey: ["ai-activation", prefix, suiteId],
    enabled: /^[a-f0-9-]{36}$/i.test(suiteId),
    queryFn: () => api<ActivationSuite>(`${prefix}/ai/activations/${suiteId}`),
    refetchInterval: (query) =>
      query.state.data?.cases.some((item) =>
        ["pending", "queued"].includes(item.state),
      )
        ? 1000
        : false,
  });
  const begin = useMutation({
    mutationFn: () =>
      post(`${prefix}/ai/activations`, {
        questions: questions
          .split("\n")
          .map((line) => line.trim())
          .filter(Boolean),
        request_key: requestKey,
      }),
    onSuccess: (result) => {
      setSuite(result.id);
      setAcknowledge(false);
      setRequestKey(crypto.randomUUID());
      try {
        localStorage.setItem(storageKey, result.id);
      } catch {
        /* Server suite remains durable. */
      }
    },
  });
  const review = useMutation({
    mutationFn: ({
      item,
      label,
    }: {
      item: ActivationCase;
      label: ReviewLabel;
    }) =>
      post(`${prefix}/ai/activations/${suiteId}/cases/${item.id}/review`, {
        label,
        answer_sha256: item.answer_sha256,
      }),
    onSuccess: () => void suite.refetch(),
  });
  const approve = useMutation({
    mutationFn: () =>
      post(`${prefix}/ai/activations/${suiteId}/approve`, {
        acknowledge: true,
        snapshot_sha256: suite.data!.snapshot_sha256,
      }),
    onSuccess: () => {
      setAcknowledge(false);
      void suite.refetch();
      onChange();
    },
  });
  const toggle = useMutation({
    mutationFn: () =>
      api(`${prefix}/ai/autopilot`, {
        method: "PUT",
        body: JSON.stringify({
          enabled: !settings.autopilot_enabled,
          expected_version: settings.autopilot_version,
        }),
      }),
    onSuccess: onChange,
    onError: onChange,
  });
  const busy =
    begin.isPending ||
    review.isPending ||
    approve.isPending ||
    toggle.isPending;
  const count = questions.split("\n").filter((line) => line.trim()).length;
  return (
    <section className="site-card" aria-label={t("autopilot")}>
      <h2>{t("autopilot")}</h2>
      <p>{t("activationHint")}</p>
      <p>
        {t(
          settings.approval_current
            ? "activationCurrent"
            : "activationRequired",
        )}
      </p>
      <button
        type="button"
        disabled={
          busy || (!settings.autopilot_enabled && !settings.approval_current)
        }
        onClick={() => toggle.mutate()}
      >
        {t(settings.autopilot_enabled ? "disableAutopilot" : "enableAutopilot")}
      </button>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          if (count === 20) begin.mutate();
        }}
      >
        <label>
          {t("activationQuestions")}
          <textarea
            rows={10}
            maxLength={160020}
            required
            value={questions}
            disabled={busy}
            onChange={(event) => {
              setQuestions(event.target.value);
              setRequestKey(crypto.randomUUID());
            }}
          />
        </label>
        <small>{t("activationQuestionCount", { count })}</small>
        <button
          type="submit"
          disabled={
            busy ||
            !settings.available_providers.includes(settings.provider) ||
            count !== 20
          }
        >
          {t("activationRun")}
        </button>
      </form>
      {suite.data && (
        <div>
          {suite.data.identity && (
            <p>
              {t("activationModel", {
                provider: suite.data.identity.provider,
                model: suite.data.identity.model,
              })}
            </p>
          )}
          <small>
            {t("activationProgress", {
              count: suite.data.cases.filter(
                (item) => item.state === "succeeded",
              ).length,
            })}
          </small>
          {suite.data.cases.map((item) => (
            <ActivationCaseReview
              key={`${item.id}:${item.answer_sha256}:${item.label}`}
              item={item}
              busy={busy}
              onReview={(label) => review.mutate({ item, label })}
            />
          ))}
          <label>
            <input
              type="checkbox"
              checked={acknowledge}
              disabled={busy}
              onChange={(event) => setAcknowledge(event.target.checked)}
            />
            {t("activationAcknowledge")}
          </label>
          <button
            type="button"
            disabled={busy || !acknowledge || !suite.data.can_approve}
            onClick={() => approve.mutate()}
          >
            {t("activationApprove")}
          </button>
        </div>
      )}
      {(suite.error ||
        begin.error ||
        review.error ||
        approve.error ||
        toggle.error) && (
        <p role="alert" className="error">
          {t("activationError")}
        </p>
      )}
    </section>
  );
}
function ActivationCaseReview({
  item,
  busy,
  onReview,
}: {
  item: ActivationCase;
  busy: boolean;
  onReview: (label: ReviewLabel) => void;
}) {
  const { t } = useTranslation();
  const [label, setLabel] = useState<ReviewLabel | "">(item.label ?? "");
  const ready = item.state === "succeeded" && Boolean(item.answer_sha256);
  return (
    <article className="site-card activation-case">
      <h3>{item.question}</h3>
      <p style={{ whiteSpace: "pre-wrap" }}>
        {item.answer ??
          t(item.state === "failed" ? "activationCaseFailed" : "aiGenerating")}
      </p>
      {ready && (
        <small>
          {t(item.handoff ? "aiHandoff" : "activationCited", {
            count: item.citation_ids?.length ?? 0,
          })}
        </small>
      )}
      <label>
        {t("activationReview")}
        <select
          value={label}
          disabled={busy || !ready}
          onChange={(event) => setLabel(event.target.value as ReviewLabel | "")}
        >
          <option value="">{t("activationChooseReview")}</option>
          {!item.handoff && (
            <option value="grounded">{t("activationGrounded")}</option>
          )}
          {item.handoff && (
            <option value="correct_handoff">
              {t("activationCorrectHandoff")}
            </option>
          )}
          <option value="bad">{t("activationBad")}</option>
        </select>
      </label>
      <button
        type="button"
        disabled={busy || !ready || !label || label === item.label}
        onClick={() => label && onReview(label)}
      >
        {t("activationSaveReview")}
      </button>
    </article>
  );
}
