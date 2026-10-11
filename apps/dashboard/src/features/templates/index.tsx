import { useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api, post } from "../../api.js";

type Reply = {
  id: string;
  title: string;
  shortcut: string;
  body: string;
  version: number;
  site_id?: string | null;
};
export function TemplatesPage({
  workspace,
}: {
  workspace: { id: string; role: string };
}) {
  const { t } = useTranslation(),
    cache = useQueryClient();
  const prefix = `/api/v1/workspaces/${workspace.id}/canned-replies`;
  const replies = useQuery({
    queryKey: ["templates", workspace.id],
    queryFn: () => api<{ items: Reply[] }>(prefix),
  });
  const [editing, setEditing] = useState<Reply>(),
    [title, setTitle] = useState(""),
    [shortcut, setShortcut] = useState(""),
    [body, setBody] = useState("");
  const canEdit = workspace.role !== "agent";
  const save = useMutation({
    mutationFn: () =>
      editing
        ? api(`${prefix}/${editing.id}`, {
            method: "PATCH",
            body: JSON.stringify({
              title,
              shortcut,
              body,
              expected_version: editing.version,
            }),
          })
        : post(prefix, { title, shortcut, body }),
    onSuccess: async () => {
      setEditing(undefined);
      setTitle("");
      setShortcut("");
      setBody("");
      await cache.invalidateQueries({ queryKey: ["templates", workspace.id] });
    },
  });
  const remove = useMutation({
    mutationFn: (reply: Reply) =>
      api(`${prefix}/${reply.id}`, {
        method: "DELETE",
        body: JSON.stringify({ expected_version: reply.version }),
      }),
    onSuccess: () =>
      cache.invalidateQueries({ queryKey: ["templates", workspace.id] }),
  });
  return (
    <section className="page">
      <div className="eyebrow">WORKSPACE</div>
      <h1>{t("savedReplies")}</h1>
      <p className="muted">{t("savedRepliesHint")}</p>
      {canEdit && (
        <form
          className="knowledge-form"
          onSubmit={(e) => {
            e.preventDefault();
            if (!save.isPending) save.mutate();
          }}
        >
          <label>
            {t("replyTitle")}
            <input
              required
              maxLength={120}
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
          <label>
            {t("shortcut")}
            <input
              required
              maxLength={40}
              value={shortcut}
              onChange={(e) => setShortcut(e.target.value)}
            />
          </label>
          <label>
            {t("replyText")}
            <textarea
              required
              maxLength={16000}
              rows={4}
              value={body}
              onChange={(e) => setBody(e.target.value)}
            />
          </label>
          <small>{t("templateVariables")}</small>
          <button
            type="submit"
            className="primary"
            disabled={save.isPending || [...body].length > 8000}
          >
            {t("saveReply")}
          </button>
          {editing && (
            <button
              type="button"
              onClick={() => {
                setEditing(undefined);
                setTitle("");
                setShortcut("");
                setBody("");
              }}
            >
              {t("cancel")}
            </button>
          )}
        </form>
      )}
      {(replies.error || save.error || remove.error) && (
        <p role="alert" className="notice error">
          {t("templateFailed")}
        </p>
      )}
      {replies.isLoading && <p>{t("loading")}</p>}
      <div className="template-list">
        {replies.data?.items.map((reply) => (
          <article key={reply.id}>
            <h3>{reply.title}</h3>
            <code>/{reply.shortcut}</code>
            <p>{reply.body}</p>
            {canEdit && (
              <>
                <button
                  type="button"
                  onClick={() => {
                    setEditing(reply);
                    setTitle(reply.title);
                    setShortcut(reply.shortcut);
                    setBody(reply.body);
                  }}
                >
                  {t("editReply")}
                </button>
                <button
                  type="button"
                  disabled={remove.isPending}
                  onClick={() => remove.mutate(reply)}
                >
                  {t("deleteReply")}
                </button>
              </>
            )}
          </article>
        ))}
      </div>
    </section>
  );
}

export function TemplatePreview({
  workspaceId,
  conversationId,
  siteId,
  disabled,
  onApply,
}: {
  workspaceId: string;
  conversationId: string;
  siteId: string;
  disabled: boolean;
  onApply: (body: string) => void;
}) {
  const { t } = useTranslation();
  const prefix = `/api/v1/workspaces/${workspaceId}/canned-replies`;
  const list = useQuery({
    queryKey: ["templates", workspaceId, siteId],
    queryFn: () => api<{ items: Reply[] }>(`${prefix}?site_id=${siteId}`),
  });
  const [selected, setSelected] = useState("");
  const preview = useMutation({
    mutationFn: () =>
      post(`${prefix}/${selected}/preview`, {
        conversation_id: conversationId,
      }),
  });
  return (
    <div className="template-preview">
      <div>
        <label>
          {t("savedReply")}
          <select
            aria-label={t("savedReply")}
            value={selected}
            disabled={disabled}
            onChange={(e) => {
              setSelected(e.target.value);
              preview.reset();
            }}
          >
            <option value="">{t("selectReply")}</option>
            {list.data?.items.map((x) => (
              <option key={x.id} value={x.id}>
                {x.title}
              </option>
            ))}
          </select>
        </label>
        <button
          type="button"
          disabled={disabled || !selected || preview.isPending}
          onClick={() => preview.mutate()}
        >
          {t("previewReply")}
        </button>
      </div>
      {(list.error || preview.error) && (
        <p role="alert">{t("templateFailed")}</p>
      )}
      {preview.data && (
        <div>
          <p>{preview.data.body}</p>
          <button
            type="button"
            disabled={disabled}
            onClick={() => {
              onApply(preview.data.body);
              preview.reset();
            }}
          >
            {t("useDraft")}
          </button>
        </div>
      )}
    </div>
  );
}
