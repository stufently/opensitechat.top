import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api, post } from "./api.js";
export function KnowledgePage({
  workspace: w,
}: {
  workspace: { id: string; role: string };
}) {
  const { t } = useTranslation(),
    client = useQueryClient();
  const [siteId, setSite] = useState(""),
    [editing, setEditing] = useState<any>(),
    [error, setError] = useState<unknown>();
  const sites = useQuery({
    queryKey: ["sites", w.id],
    queryFn: () => api("/api/v1/workspaces/" + w.id + "/sites"),
  });
  const site =
    sites.data?.items.find((x: any) => x.id === siteId) ?? sites.data?.items[0];
  const prefix = `/api/v1/workspaces/${w.id}/sites/${site?.id}`;
  const sources = useQuery({
    queryKey: ["knowledge", w.id, site?.id],
    queryFn: () => api(prefix + "/knowledge"),
    enabled: Boolean(site),
  });
  const settings = useQuery({
    queryKey: ["ai-settings", w.id, site?.id],
    queryFn: () => api(prefix + "/ai"),
    enabled: Boolean(site),
  });
  const usage = useQuery({
    queryKey: ["ai-usage", w.id],
    queryFn: () => api(`/api/v1/workspaces/${w.id}/ai/usage`),
    enabled: Boolean(site),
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
      published: boolean;
    }) =>
      editing
        ? api(prefix + "/knowledge/" + editing.id, {
            method: "PATCH",
            body: JSON.stringify({
              ...data,
              expected_version: editing.version,
            }),
          })
        : post(prefix + "/knowledge", data),
    onSuccess: () => {
      setEditing(undefined);
      void client.invalidateQueries({
        queryKey: ["knowledge", w.id, site?.id],
      });
    },
  });
  const configure = useMutation({
    mutationFn: (enabled: boolean) =>
      api(prefix + "/ai", {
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
        onChange={(e) => {
          setSite(e.target.value);
          setEditing(undefined);
        }}
      >
        {sites.data?.items.map((x: any) => (
          <option key={x.id} value={x.id}>
            {x.name}
          </option>
        ))}
      </select>
      {!site ? (
        <p>{t("firstSite")}</p>
      ) : (
        <>
          <section className="site-card">
            <h2>{t("aiCopilot")}</h2>
            <p>{t("copilotHint")}</p>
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
          {w.role !== "agent" && (
            <form
              className="site-card knowledge-form"
              key={editing?.id ?? "new"}
              onSubmit={(e) => {
                e.preventDefault();
                const data = new FormData(e.currentTarget);
                save.mutate({
                  title: String(data.get("title")),
                  body: String(data.get("body")),
                  published: data.get("published") === "on",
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
                  defaultValue={editing?.title ?? ""}
                />
              </label>
              <label>
                {t("sourceBody")}
                <textarea
                  name="body"
                  required
                  maxLength={100000}
                  rows={8}
                  defaultValue={editing?.body ?? ""}
                />
              </label>
              <label>
                <input
                  name="published"
                  type="checkbox"
                  defaultChecked={editing?.published ?? false}
                />
                {t("published")}
              </label>
              <button
                className="primary"
                type="submit"
                disabled={save.isPending}
              >
                {t("save")}
              </button>
              {editing && (
                <button type="button" onClick={() => setEditing(undefined)}>
                  {t("newSource")}
                </button>
              )}
            </form>
          )}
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
                      void api(prefix + "/knowledge/" + x.id)
                        .then(setEditing)
                        .catch(setError);
                    }}
                  >
                    {t("editSource")}
                  </button>
                )}
              </article>
            ))}
          </div>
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
    </div>
  );
}
export function Copilot({
  workspaceId,
  conversationId,
  onApply,
  disabled,
}: {
  workspaceId: string;
  conversationId: string;
  onApply: (body: string) => void;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const [requestKey, setRequestKey] = useState(() => crypto.randomUUID()),
    [runId, setRun] = useState<string>();
  const request = useMutation({
    mutationFn: () =>
      post(
        `/api/v1/workspaces/${workspaceId}/conversations/${conversationId}/copilot`,
        { request_key: requestKey },
      ),
    onSuccess: (run) => {
      setRun(run.id);
      setRequestKey(crypto.randomUUID());
    },
  });
  const run = useQuery({
    queryKey: ["ai-run", workspaceId, runId],
    queryFn: () => api(`/api/v1/workspaces/${workspaceId}/ai/runs/${runId}`),
    enabled: Boolean(runId),
    refetchInterval: (query) =>
      ["queued", "running"].includes(query.state.data?.state) ? 1000 : false,
  });
  const busy =
    request.isPending || ["queued", "running"].includes(run.data?.state);
  return (
    <section className="copilot">
      <button
        type="button"
        disabled={busy || disabled}
        onClick={() => request.mutate()}
      >
        {t(busy ? "aiGenerating" : "aiSuggest")}
      </button>
      {(request.error || run.error) && (
        <small role="alert">{t("aiUnavailable")}</small>
      )}
      {run.data?.state === "succeeded" && (
        <div>
          <p>{run.data.answer}</p>
          <small>{t(run.data.handoff ? "aiHandoff" : "aiDraftHint")}</small>
          {!run.data.handoff && (
            <button
              type="button"
              disabled={disabled}
              onClick={() => onApply(run.data.answer)}
            >
              {t("useDraft")}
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
