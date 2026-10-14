import { useRef, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api, post } from "./api.js";
import type { AIRequestOptions } from "../../../packages/domain/src/ports/ai-provider.js";
import { SiteActivation } from "./activation.js";
import { KnowledgeGapTopics } from "./knowledge-gaps.js";
import { AnonymousReconciliation } from "./anonymous-ai.js";
import { ArchivedKnowledge } from "./knowledge-archive.js";
export function KnowledgePage({
  workspace: w,
}: {
  workspace: { id: string; role: string };
}) {
  const { t } = useTranslation(),
    client = useQueryClient();
  const [siteId, setSite] = useState(""),
    [editing, setEditing] = useState<any>(),
    [historySource, setHistorySource] = useState<string>(),
    [error, setError] = useState<unknown>();
  const [faqDraft, setFaqDraft] = useState<{
    id: string;
    title: string;
    locale: "en" | "ru";
  }>();
  const sites = useQuery({
    queryKey: ["sites", w.id],
    queryFn: () => api(`/api/v1/workspaces/${w.id}/sites`),
  });
  const site =
    sites.data?.items.find((x: any) => x.id === siteId) ?? sites.data?.items[0];
  const prefix = `/api/v1/workspaces/${w.id}/sites/${site?.id}`;
  const sources = useQuery({
    queryKey: ["knowledge", w.id, site?.id],
    queryFn: () => api(`${prefix}/knowledge`),
    enabled: Boolean(site),
  });
  const settings = useQuery({
    queryKey: ["ai-settings", w.id, site?.id],
    queryFn: () => api(`${prefix}/ai`),
    enabled: Boolean(site),
  });
  const usage = useQuery({
    queryKey: ["ai-usage", w.id],
    queryFn: () => api(`/api/v1/workspaces/${w.id}/ai/usage`),
    enabled: Boolean(w.id),
    refetchInterval: 10000,
  });
  const resolve = useMutation({
    mutationFn: ({ id, reason }: { id: string; reason: string }) =>
      post(`/api/v1/workspaces/${w.id}/ai/runs/${id}/resolve`, {
        actual: null,
        proof: "ACKNOWLEDGED_DUPLICATE_COST_RISK",
        reason,
        acknowledge_duplicate_cost_risk: true,
      }),
    onSuccess: () => {
      void usage.refetch();
    },
  });
  const [provider, setProvider] = useState(""),
    [limit, setLimit] = useState(50);
  const save = useMutation({
    mutationFn: async (data: {
      title: string;
      body: string;
      kind: "text" | "faq";
      locale: "en" | "ru" | "simple";
    }) =>
      post(`${prefix}/knowledge/versions`, {
        ...data,
        ...(editing
          ? { source_id: editing.id, expected_version: editing.version }
          : {}),
      }),
    onSuccess: () => {
      setEditing(undefined);
      setFaqDraft(undefined);
      void client.invalidateQueries({
        queryKey: ["knowledge", w.id, site?.id],
      });
      if (historySource) void versions.refetch();
    },
  });
  const versions = useQuery({
    queryKey: ["knowledge-versions", w.id, site?.id, historySource],
    queryFn: () => api(`${prefix}/knowledge/${historySource}/versions`),
    enabled: Boolean(site && historySource),
  });
  const changeSource = useMutation({
    mutationFn: ({
      source,
      command,
      versionId,
    }: {
      source: any;
      command: "publish" | "unpublish" | "delete";
      versionId?: string;
    }) =>
      command === "delete"
        ? api(`${prefix}/knowledge/${source.id}`, {
            method: "DELETE",
            body: JSON.stringify({ expected_version: source.version }),
          })
        : post(`${prefix}/knowledge/${source.id}/${command}`, {
            expected_version: source.version,
            ...(command === "publish"
              ? { version_id: versionId ?? source.draft_version_id }
              : {}),
          }),
    onSuccess: (_data, variables) => {
      void client.invalidateQueries({ queryKey: ["knowledge-archived", w.id] });
      setEditing(undefined);
      if (
        variables.command === "delete" &&
        variables.source.id === historySource
      )
        setHistorySource(undefined);
      void sources.refetch();
      if (historySource && variables.command !== "delete")
        void versions.refetch();
      void settings.refetch();
    },
    onError: () => {
      void sources.refetch();
    },
  });
  const configure = useMutation({
    mutationFn: (enabled: boolean) =>
      api(`${prefix}/ai`, {
        method: "PUT",
        body: JSON.stringify({
          enabled,
          provider:
            provider || settings.data?.available_providers[0] || "codex",
          call_limit: limit,
        }),
      }),
    onSuccess: () => {
      void settings.refetch();
    },
  });
  return (
    <div className="page">
      <header className="page-header">
        <div>
          <span className="eyebrow">WORKSPACE</span>
          <h1>{t("knowledge")}</h1>
          <p>{t("knowledgeHint")}</p>
        </div>
      </header>
      <select
        aria-label={t("siteName")}
        value={site?.id ?? ""}
        disabled={
          save.isPending || changeSource.isPending || configure.isPending
        }
        onChange={(e) => {
          setSite(e.target.value);
          setEditing(undefined);
          setFaqDraft(undefined);
          setHistorySource(undefined);
        }}
      >
        {sites.data?.items.map((x: any) => (
          <option key={x.id} value={x.id}>
            {x.name}
          </option>
        ))}
      </select>
      {w.role === "owner" && <AnonymousReconciliation workspaceId={w.id} />}
      {!site ? (
        <p>{t("firstSite")}</p>
      ) : (
        <>
          {w.role !== "agent" && (
            <ArchivedKnowledge
              key={prefix}
              prefix={prefix}
              workspaceId={w.id}
            />
          )}
          <section className="site-card">
            <h2>{t("aiCopilot")}</h2>
            <p>{t("copilotHint")}</p>
            <p>{t("remoteCLIHint")}</p>
            {settings.data?.accounting === "unpriced_cli_calls" && (
              <p>{t("cliAccountingHint")}</p>
            )}
            {usage.data && (
              <p>
                {t("aiPendingCount", {
                  count: usage.data.counts
                    .filter((x: any) =>
                      ["reserved", "unknown"].includes(x.state),
                    )
                    .reduce((n: number, x: any) => n + x.count, 0),
                  limit: usage.data.pending_limit,
                })}
              </p>
            )}
            {usage.data?.unresolved.map((run: any) => (
              <div key={run.id} className="site-card">
                <p>{t("aiUnknownHint")}</p>
                <small>{run.id}</small>
                {w.role === "owner" && !run.funding && (
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      const form = new FormData(e.currentTarget);
                      resolve.mutate({
                        id: run.id,
                        reason: String(form.get("reason")),
                      });
                    }}
                  >
                    <label>
                      {t("aiResolutionReason")}
                      <input name="reason" required maxLength={1000} />
                    </label>
                    <label>
                      <input type="checkbox" required />
                      {t("aiResolutionAck")}
                    </label>
                    <button type="submit" disabled={resolve.isPending}>
                      {t("aiResolveHold")}
                    </button>
                  </form>
                )}
              </div>
            ))}
            {settings.data?.available_providers.length ? (
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  configure.mutate(!settings.data.enabled);
                }}
              >
                <label>
                  {t("provider")}
                  <select
                    value={provider || settings.data.provider}
                    onChange={(e) => setProvider(e.target.value)}
                  >
                    {settings.data.available_providers.map((x: string) => (
                      <option key={x} value={x}>
                        {x === "codex" ? "Codex" : "Grok"}
                      </option>
                    ))}
                  </select>
                </label>
                <label>
                  {t("callLimit")}
                  <input
                    type="number"
                    min="1"
                    max="100000"
                    value={limit}
                    onChange={(e) => setLimit(Number(e.target.value))}
                  />
                </label>
                <button
                  type="submit"
                  className="primary"
                  disabled={w.role === "agent" || configure.isPending}
                >
                  {t(settings.data.enabled ? "disableAI" : "enableAI")}
                </button>
              </form>
            ) : (
              <p>{t("noAIProvider")}</p>
            )}
          </section>
          {w.role !== "agent" && settings.data && (
            <SiteActivation
              key={prefix}
              prefix={prefix}
              settings={settings.data}
              onChange={() => {
                void settings.refetch();
              }}
            />
          )}
          {w.role !== "agent" && (
            <KnowledgeGapTopics
              prefix={prefix}
              onDraft={(title, locale) => {
                setEditing(undefined);
                setFaqDraft({ id: crypto.randomUUID(), title, locale });
                requestAnimationFrame(() => {
                  const textarea = document.querySelector<HTMLTextAreaElement>(
                    ".knowledge-form textarea",
                  );
                  textarea?.focus();
                  textarea?.scrollIntoView({
                    block: "center",
                    behavior: "smooth",
                  });
                });
              }}
            />
          )}
          {w.role !== "agent" && (
            <form
              className="site-card knowledge-form"
              key={editing?.id ?? faqDraft?.id ?? "new"}
              onSubmit={(e) => {
                e.preventDefault();
                const data = new FormData(e.currentTarget);
                save.mutate({
                  title: String(data.get("title")),
                  body: String(data.get("body")),
                  kind:
                    editing?.kind ??
                    (data.get("kind") === "faq" ? "faq" : "text"),
                  locale: String(data.get("locale")) as "en" | "ru" | "simple",
                });
              }}
            >
              <h2>{t(editing ? "editSource" : "newSource")}</h2>
              <label>
                {t("sourceTitle")}
                <input
                  name="title"
                  required
                  maxLength={200}
                  defaultValue={editing?.title ?? faqDraft?.title ?? ""}
                />
              </label>
              <label>
                {t("sourceBody")}
                <textarea
                  name="body"
                  required
                  maxLength={102400}
                  rows={8}
                  defaultValue={editing?.body ?? ""}
                />
              </label>
              <label>
                {t("sourceKind")}
                <select
                  name="kind"
                  defaultValue={editing?.kind ?? (faqDraft ? "faq" : "text")}
                  disabled={Boolean(editing)}
                >
                  <option value="text">{t("textSource")}</option>
                  <option value="faq">{t("faqSource")}</option>
                </select>
              </label>
              <label>
                {t("sourceLanguage")}
                <select
                  name="locale"
                  defaultValue={
                    editing?.locale ?? faqDraft?.locale ?? site.default_locale
                  }
                >
                  <option value="en">English</option>
                  <option value="ru">Русский</option>
                  <option value="simple">{t("unknownLanguage")}</option>
                </select>
              </label>
              <p>{t("candidateHint")}</p>
              <button
                className="primary"
                type="submit"
                disabled={save.isPending || changeSource.isPending}
              >
                {t("saveDraft")}
              </button>
              {editing && (
                <button type="button" onClick={() => setEditing(undefined)}>
                  {t("newSource")}
                </button>
              )}
            </form>
          )}
          <KnowledgeImports
            key={site.id}
            prefix={prefix}
            onReady={() => {
              void sources.refetch();
            }}
            onOpen={setHistorySource}
          />
          <div className="site-cards">
            {sources.data?.items.map((x: any) => (
              <article className="site-card" key={x.id}>
                <h3>{x.title}</h3>
                <p>{t(x.published ? "published" : "draft")}</p>
                {w.role !== "agent" && (
                  <button
                    type="button"
                    onClick={() => {
                      setError(undefined);
                      void Promise.all([
                        api(`${prefix}/knowledge/${x.id}`),
                        api(`${prefix}/knowledge/${x.id}/versions`),
                      ])
                        .then(([source, history]) => {
                          const candidate = history.items.find(
                            (version: any) =>
                              version.id === source.draft_version_id,
                          );
                          setEditing({
                            ...source,
                            title: candidate?.title ?? source.title,
                            body: candidate?.body ?? source.body,
                            locale: candidate?.locale ?? source.locale,
                          });
                        })
                        .catch(setError);
                    }}
                  >
                    {t("editSource")}
                  </button>
                )}
                <button type="button" onClick={() => setHistorySource(x.id)}>
                  {t("versionHistory")}
                </button>
                {x.draft_version_id &&
                  (!x.published ||
                    x.draft_version_id !== x.current_version_id) && (
                    <button
                      type="button"
                      disabled={changeSource.isPending || save.isPending}
                      onClick={() =>
                        changeSource.mutate({ source: x, command: "publish" })
                      }
                    >
                      {t("publishVersion")}
                    </button>
                  )}
                {x.published && (
                  <button
                    type="button"
                    disabled={changeSource.isPending || save.isPending}
                    onClick={() =>
                      changeSource.mutate({ source: x, command: "unpublish" })
                    }
                  >
                    {t("unpublishSource")}
                  </button>
                )}
                <button
                  type="button"
                  disabled={changeSource.isPending || save.isPending}
                  onClick={() =>
                    changeSource.mutate({ source: x, command: "delete" })
                  }
                >
                  {t("deleteSource")}
                </button>
              </article>
            ))}
          </div>
          {historySource && versions.data && (
            <section className="site-card" aria-label={t("versionHistory")}>
              <h2>{t("versionHistory")}</h2>
              {versions.data.items.map((version: any) => (
                <div className="site-card" key={version.id}>
                  <h3>
                    {version.title} ·{" "}
                    {t("contentVersion", { version: version.version })}
                  </h3>
                  <p style={{ whiteSpace: "pre-wrap" }}>{version.body}</p>
                  <button
                    type="button"
                    disabled={changeSource.isPending || save.isPending}
                    onClick={() => {
                      const source = sources.data?.items.find(
                        (item: any) => item.id === historySource,
                      );
                      if (source)
                        changeSource.mutate({
                          source,
                          command: "publish",
                          versionId: version.id,
                        });
                    }}
                  >
                    {t("publishVersion")}
                  </button>
                </div>
              ))}
            </section>
          )}
        </>
      )}
      {(error ||
        save.error ||
        configure.error ||
        usage.error ||
        resolve.error ||
        sources.error ||
        settings.error) && (
        <div className="error" role="alert">
          {t("error")}
        </div>
      )}
      {(changeSource.error || versions.error) && (
        <div className="error" role="alert">
          {t("sourceChangedHint")}
        </div>
      )}
    </div>
  );
}
function KnowledgeImports({
  prefix,
  onReady,
  onOpen,
}: {
  prefix: string;
  onReady: () => void;
  onOpen: (id: string) => void;
}) {
  const { t } = useTranslation();
  const storageKey = `osc:knowledge-imports:${prefix}`;
  const [ids, setIds] = useState<string[]>(() => {
    try {
      const value: unknown = JSON.parse(
        localStorage.getItem(storageKey) ?? "[]",
      );
      return Array.isArray(value)
        ? value
            .filter(
              (x): x is string =>
                typeof x === "string" && /^[a-f0-9-]{36}$/i.test(x),
            )
            .slice(-20)
        : [];
    } catch {
      return [];
    }
  });
  const [requestKey, setRequestKey] = useState(() => crypto.randomUUID());
  const jobs = useQuery({
    queryKey: ["knowledge-imports", prefix, ids],
    enabled: Boolean(ids.length),
    queryFn: async () => {
      const results = await Promise.allSettled(
        ids.map((id) => api(`${prefix}/knowledge/imports/${id}`)),
      );
      const items = results.flatMap((result, i) =>
        result.status === "fulfilled"
          ? [result.value]
          : [{ id: ids[i], state: "unavailable" }],
      );
      if (items.some((item) => item.state === "ready")) onReady();
      return items;
    },
    refetchInterval: (query) =>
      query.state.data?.some((item) =>
        ["queued", "running"].includes(item.state),
      )
        ? 1000
        : false,
  });
  const request = useMutation({
    mutationFn: ({ title, url }: { title: string; url: string }) =>
      post(`${prefix}/knowledge/imports`, {
        title,
        url,
        request_key: requestKey,
      }),
    onSuccess: (job) => {
      const updated = [...new Set([...ids, job.id])].slice(-20);
      setIds(updated);
      try {
        localStorage.setItem(storageKey, JSON.stringify(updated));
      } catch {
        /* Server job remains durable. */
      }
      setRequestKey(crypto.randomUUID());
    },
  });
  return (
    <section className="site-card">
      <h2>{t("importPage")}</h2>
      <p>{t("importPageHint")}</p>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          const form = new FormData(event.currentTarget);
          request.mutate({
            title: String(form.get("title")),
            url: String(form.get("url")),
          });
        }}
        onChange={() => {
          if (!request.isPending) setRequestKey(crypto.randomUUID());
        }}
      >
        <label>
          {t("importTitle")}
          <input
            name="title"
            required
            maxLength={200}
            disabled={request.isPending}
          />
        </label>
        <label>
          {t("pageUrl")}
          <input
            name="url"
            type="url"
            required
            maxLength={2048}
            placeholder="https://example.com/help"
            disabled={request.isPending}
          />
        </label>
        <button type="submit" disabled={request.isPending}>
          {t("importPage")}
        </button>
      </form>
      {request.error && (
        <p role="alert" className="error">
          {t("importRequestFailed")}
        </p>
      )}
      {jobs.data?.map((job) => (
        <div className="site-card" key={job.id}>
          <strong>{job.title ?? t("importPage")}</strong>
          <p>{t(`importState_${job.state}`)}</p>
          {job.state === "unavailable" && (
            <button
              type="button"
              disabled={jobs.isFetching}
              onClick={() => void jobs.refetch()}
            >
              {t("retry")}
            </button>
          )}
          {job.state === "ready" && job.source_id && (
            <button type="button" onClick={() => onOpen(job.source_id)}>
              {t("reviewImportedSource")}
            </button>
          )}
        </div>
      ))}
    </section>
  );
}
export function Copilot({
  workspaceId,
  conversationId,
  onApply,
  disabled,
  publicMessages,
}: {
  workspaceId: string;
  conversationId: string;
  onApply: (
    body: string,
    visibility: "public" | "private",
    runId?: string,
  ) => void;
  disabled: boolean;
  publicMessages: { id: string; body: string }[];
}) {
  const { t } = useTranslation();
  const [runId, setRun] = useState<string>();
  const [messageId, setMessage] = useState("");
  const [targetLocale, setTargetLocale] = useState<"en" | "ru">("en");
  const attempt = useRef<{ fingerprint: string; key: string } | null>(null);
  const selectedId = publicMessages.some((message) => message.id === messageId)
    ? messageId
    : (publicMessages.at(-1)?.id ?? "");
  const request = useMutation({
    mutationFn: (options: AIRequestOptions) => {
      const fingerprint = JSON.stringify(options);
      if (attempt.current?.fingerprint !== fingerprint)
        attempt.current = { fingerprint, key: crypto.randomUUID() };
      return post(
        `/api/v1/workspaces/${workspaceId}/conversations/${conversationId}/copilot`,
        { ...options, request_key: attempt.current.key },
      );
    },
    onMutate: () => setRun(undefined),
    onSuccess: (run) => {
      setRun(run.id);
      attempt.current = null;
    },
  });
  const run = useQuery({
    queryKey: ["ai-run", workspaceId, runId],
    queryFn: () => api(`/api/v1/workspaces/${workspaceId}/ai/runs/${runId}`),
    enabled: Boolean(runId),
    refetchInterval: (query) =>
      ["queued", "reserving", "running"].includes(query.state.data?.state)
        ? 1000
        : false,
  });
  const busy =
    request.isPending ||
    ["queued", "reserving", "running"].includes(run.data?.state);
  return (
    <section className="copilot">
      <button
        type="button"
        disabled={busy || disabled}
        onClick={() => request.mutate({ purpose: "draft" })}
      >
        {t(busy ? "aiGenerating" : "aiSuggest")}
      </button>
      <label>
        {t("aiPublicMessage")}
        <select
          value={selectedId}
          disabled={busy || disabled || !publicMessages.length}
          onChange={(event) => setMessage(event.target.value)}
        >
          {!publicMessages.length && <option value="">—</option>}
          {publicMessages.map((message) => (
            <option key={message.id} value={message.id}>
              {message.body.slice(0, 160) || t("aiAttachmentMessage")}
            </option>
          ))}
        </select>
      </label>
      <button
        type="button"
        disabled={busy || disabled || !selectedId}
        onClick={() =>
          request.mutate({ purpose: "rephrase", message_id: selectedId })
        }
      >
        {t("aiRephrase")}
      </button>
      <label>
        {t("aiTranslationLanguage")}
        <select
          value={targetLocale}
          disabled={busy || disabled}
          onChange={(event) =>
            setTargetLocale(event.target.value as "en" | "ru")
          }
        >
          <option value="en">English</option>
          <option value="ru">Русский</option>
        </select>
      </label>
      <button
        type="button"
        disabled={busy || disabled || !selectedId}
        onClick={() =>
          request.mutate({
            purpose: "translate",
            message_id: selectedId,
            target_locale: targetLocale,
          })
        }
      >
        {t("aiTranslate")}
      </button>
      <button
        type="button"
        disabled={busy || disabled || !publicMessages.length}
        onClick={() => request.mutate({ purpose: "summary" })}
      >
        {t("aiSummarize")}
      </button>
      <small>{t("remoteCLIHint")}</small>
      {(request.error || run.error) && (
        <small role="alert">{t("aiUnavailable")}</small>
      )}
      {run.data?.state === "succeeded" && (
        <div>
          <p>{run.data.answer}</p>
          <small>{t(run.data.handoff ? "aiHandoff" : "aiDraftHint")}</small>
          {run.data.citations?.length > 0 && (
            <ul aria-label={t("aiSources")}>
              {run.data.citations.map((citation: any) => (
                <li key={citation.chunk_id}>
                  {citation.title} ·{" "}
                  {t("contentVersion", { version: citation.source_version })}
                </li>
              ))}
            </ul>
          )}
          {!run.data.handoff && (
            <button
              type="button"
              disabled={disabled || busy}
              onClick={() =>
                onApply(
                  run.data.answer,
                  run.data.purpose === "summary" ? "private" : "public",
                  run.data.purpose === "summary" ? undefined : run.data.id,
                )
              }
            >
              {t(run.data.purpose === "summary" ? "aiUseNote" : "useDraft")}
            </button>
          )}
        </div>
      )}
      {run.data?.state === "unknown" ? (
        <small>{t("aiUnknownHint")}</small>
      ) : run.data?.usage_state === "unknown" ? (
        <small>{t("aiCostUnknownHint")}</small>
      ) : null}
      {run.data && ["suppressed", "failed"].includes(run.data.state) && (
        <small>{t("aiDiscarded")}</small>
      )}
    </section>
  );
}
