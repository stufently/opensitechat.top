import { useEffect, useState } from "react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { api, post } from "../../api.js";

export function ContactEditor({
  workspaceId,
  conversationId,
  contactId,
  selectedTagIds,
  onSaved,
}: {
  workspaceId: string;
  conversationId: string;
  contactId: string;
  selectedTagIds: string[];
  onSaved: () => void;
}) {
  const { t } = useTranslation(),
    cache = useQueryClient();
  const prefix = `/api/v1/workspaces/${workspaceId}`;
  const contact = useQuery({
    queryKey: ["contact", workspaceId, contactId],
    queryFn: () => api(`${prefix}/contacts/${contactId}`),
  });
  const tags = useQuery({
    queryKey: ["tags", workspaceId],
    queryFn: () => api<{ items: any[] }>(`${prefix}/tags`),
  });
  const [name, setName] = useState(""),
    [email, setEmail] = useState(""),
    [phone, setPhone] = useState(""),
    [tagName, setTagName] = useState(""),
    [tagColor, setTagColor] = useState("#28694f");
  const [editingTag, setEditingTag] = useState<any>();
  useEffect(() => {
    if (contact.data) {
      setName(contact.data.name ?? "");
      setEmail(contact.data.email ?? "");
      setPhone(contact.data.phone ?? "");
    }
  }, [contact.data]);
  const save = useMutation({
    mutationFn: () =>
      api(`${prefix}/contacts/${contactId}`, {
        method: "PATCH",
        body: JSON.stringify({
          display_name: name || null,
          email: email || null,
          phone: phone || null,
          expected_version: contact.data.version,
        }),
      }),
    onSuccess: (value) => {
      cache.setQueryData(["contact", workspaceId, contactId], value);
      onSaved();
    },
  });
  const tag = useMutation({
    mutationFn: () =>
      editingTag
        ? api(`${prefix}/tags/${editingTag.id}`, {
            method: "PATCH",
            body: JSON.stringify({
              name: tagName,
              color: tagColor,
              expected_version: editingTag.version,
            }),
          })
        : post(`${prefix}/tags`, { name: tagName, color: tagColor }),
    onSuccess: async () => {
      setTagName("");
      setEditingTag(undefined);
      await cache.invalidateQueries({ queryKey: ["tags", workspaceId] });
      onSaved();
    },
  });
  const removeTag = useMutation({
    mutationFn: (value: any) =>
      api(`${prefix}/tags/${value.id}`, {
        method: "DELETE",
        body: JSON.stringify({ expected_version: value.version }),
      }),
    onSuccess: async () => {
      setEditingTag(undefined);
      setTagName("");
      await cache.invalidateQueries({ queryKey: ["tags", workspaceId] });
      onSaved();
    },
  });
  const assign = useMutation({
    mutationFn: async (tagId: string) => {
      const current = await api(`${prefix}/conversations/${conversationId}`);
      const ids = (current.tags ?? []).map((x: any) => x.id);
      return post(`${prefix}/conversations/${conversationId}/tags`, {
        tag_ids: ids.includes(tagId)
          ? ids.filter((x: string) => x !== tagId)
          : [...ids, tagId],
        expected_version: current.version,
      });
    },
    onSuccess: onSaved,
  });
  if (contact.isLoading) return <p>{t("loading")}</p>;
  return (
    <div className="contact-editor">
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (contact.data && !save.isPending) save.mutate();
        }}
      >
        <label>
          {t("contactName")}
          <input
            value={name}
            maxLength={120}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        <label>
          {t("email")}
          <input
            type="email"
            value={email}
            maxLength={254}
            onChange={(e) => setEmail(e.target.value)}
          />
        </label>
        <small>
          {t(
            contact.data?.email_verified ? "emailVerified" : "emailUnverified",
          )}
        </small>
        <label>
          {t("phone")}
          <input
            value={phone}
            maxLength={64}
            onChange={(e) => setPhone(e.target.value)}
          />
        </label>
        <button type="submit" disabled={!contact.data || save.isPending}>
          {t("saveContact")}
        </button>
      </form>
      {(contact.error ||
        save.error ||
        tag.error ||
        assign.error ||
        removeTag.error) && <p role="alert">{t("contactSaveFailed")}</p>}
      <h4>{t("tags")}</h4>
      <div className="tag-options">
        {tags.data?.items.map((x) => (
          <div key={x.id} className="tag-control">
            <button
              type="button"
              aria-pressed={selectedTagIds.includes(x.id)}
              disabled={assign.isPending}
              onClick={() => assign.mutate(x.id)}
              style={{ borderColor: x.color }}
            >
              {x.name}
            </button>
            <button
              type="button"
              aria-label={`${t("editTag")} ${x.name}`}
              onClick={() => {
                setEditingTag(x);
                setTagName(x.name);
                setTagColor(x.color);
              }}
            >
              {t("editTag")}
            </button>
            <button
              type="button"
              disabled={removeTag.isPending}
              aria-label={`${t("deleteTag")} ${x.name}`}
              onClick={() => removeTag.mutate(x)}
            >
              {t("deleteTag")}
            </button>
          </div>
        ))}
      </div>
      <form
        onSubmit={(e) => {
          e.preventDefault();
          if (tagName.trim() && !tag.isPending) tag.mutate();
        }}
      >
        <label>
          {t("newTag")}
          <input
            maxLength={60}
            value={tagName}
            onChange={(e) => setTagName(e.target.value)}
          />
        </label>
        <label>
          {t("tagColor")}
          <input
            type="color"
            value={tagColor}
            onChange={(e) => setTagColor(e.target.value)}
          />
        </label>
        <button type="submit" disabled={!tagName.trim() || tag.isPending}>
          {t(editingTag ? "saveTag" : "createTag")}
        </button>
        {editingTag && (
          <button
            type="button"
            onClick={() => {
              setEditingTag(undefined);
              setTagName("");
            }}
          >
            {t("cancel")}
          </button>
        )}
      </form>
    </div>
  );
}
