import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api } from "./api.js";
import type {
  KnowledgeGaps,
  KnownGapTopic,
} from "../../../packages/domain/src/knowledge/gaps.js";

export function KnowledgeGapTopics({
  prefix,
  onDraft,
}: {
  prefix: string;
  onDraft: (title: string, locale: "en" | "ru") => void;
}) {
  const { t, i18n } = useTranslation();
  const gaps = useQuery({
    queryKey: ["knowledge-gaps", prefix],
    queryFn: () => api<KnowledgeGaps>(`${prefix}/knowledge/gaps`),
  });
  const draft = (topic: KnownGapTopic) =>
    onDraft(
      t(`gapQuestion_${topic}`),
      i18n.resolvedLanguage?.startsWith("ru") ? "ru" : "en",
    );
  return (
    <section className="site-card" aria-label={t("knowledgeGaps")}>
      <h2>{t("knowledgeGaps")}</h2>
      <p>{t("knowledgeGapsHint")}</p>
      <button
        type="button"
        disabled={gaps.isFetching}
        onClick={() => void gaps.refetch()}
      >
        {t("refreshGapTopics")}
      </button>
      {gaps.data?.truncated && <small>{t("gapTopicsTruncated")}</small>}
      {gaps.data && !gaps.data.topics.length && <p>{t("noGapTopics")}</p>}
      {gaps.data?.topics.map((item) => (
        <article className="site-card" key={item.topic}>
          <h3>{t(`gapTopic_${item.topic}`)}</h3>
          <p>{t("gapTopicCount", { count: item.count })}</p>
          <button type="button" onClick={() => draft(item.topic)}>
            {t("createFaqDraft")}
          </button>
        </article>
      ))}
      {gaps.error && (
        <p className="error" role="alert">
          {t("error")}
        </p>
      )}
    </section>
  );
}
