import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { api } from "../../api.js";

export type ImageAttachment = {
  id: string;
  state: string;
  mime?: string;
  byte_size?: number;
  width?: number;
  height?: number;
};
export function PrivateImage({ prefix, id }: { prefix: string; id: string }) {
  const { t } = useTranslation();
  const [url, setUrl] = useState<string>(),
    [failed, setFailed] = useState(false),
    [attempt, setAttempt] = useState(0);
  // biome-ignore lint/correctness/useExhaustiveDependencies: The retry counter deliberately restarts this fetch.
  useEffect(() => {
    const controller = new AbortController();
    let alive = true,
      objectUrl: string | undefined;
    setUrl(undefined);
    setFailed(false);
    void fetch(`${prefix}/attachments/${id}/content`, {
      credentials: "same-origin",
      signal: controller.signal,
    })
      .then(async (response) => {
        if (
          !response.ok ||
          !["image/png", "image/jpeg", "image/webp"].includes(
            response.headers.get("content-type")?.split(";")[0] ?? "",
          )
        )
          throw new Error("UNAVAILABLE");
        const blob = await response.blob();
        if (!alive) return;
        objectUrl = URL.createObjectURL(blob);
        setUrl(objectUrl);
      })
      .catch(() => {
        if (alive) setFailed(true);
      });
    return () => {
      alive = false;
      controller.abort();
      if (objectUrl) URL.revokeObjectURL(objectUrl);
    };
  }, [prefix, id, attempt]);
  return url ? (
    <a href={url} download="image">
      <img src={url} alt={t("image")} loading="lazy" />
    </a>
  ) : failed ? (
    <button type="button" onClick={() => setAttempt((x) => x + 1)}>
      {t("imageUnavailable")}
    </button>
  ) : (
    <span>{t("loadingImage")}</span>
  );
}

export function ImagePicker({
  prefix,
  conversationId,
  items,
  onChange,
  disabled,
  onBusyChange,
}: {
  prefix: string;
  conversationId: string;
  items: ImageAttachment[];
  onChange: (items: ImageAttachment[]) => void;
  disabled: boolean;
  onBusyChange: (busy: boolean) => void;
}) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState(false);
  const alive = useRef(true),
    latest = useRef(items),
    change = useRef(onChange);
  latest.current = items;
  change.current = onChange;
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
    };
  }, []);
  const processing = items.some((x) =>
    ["uploading", "processing"].includes(x.state),
  );
  useEffect(() => {
    if (!processing) return;
    let running = false,
      active = true;
    const timer = setInterval(async () => {
      if (running) return;
      running = true;
      try {
        const values = await Promise.all(
          latest.current.map(async (x) =>
            ["uploading", "processing"].includes(x.state)
              ? api<ImageAttachment>(`${prefix}/attachments/${x.id}`)
              : x,
          ),
        );
        if (active) change.current(values);
      } catch {
        if (active) setError(true);
      } finally {
        running = false;
      }
    }, 1000);
    return () => {
      active = false;
      clearInterval(timer);
    };
  }, [prefix, processing]);
  return (
    <div className="attachment-picker">
      <label>
        {t("attachImage")}
        <input
          type="file"
          accept="image/jpeg,image/png,image/webp"
          multiple
          disabled={disabled || busy || items.length >= 3}
          onChange={async (e) => {
            const files = Array.from(e.target.files ?? []);
            e.target.value = "";
            if (busy || disabled) return;
            if (
              files.length + latest.current.length > 3 ||
              files.some(
                (f) =>
                  f.size > 5 * 1024 * 1024 ||
                  !["image/jpeg", "image/png", "image/webp"].includes(f.type),
              )
            ) {
              setError(true);
              return;
            }
            setBusy(true);
            onBusyChange(true);
            setError(false);
            try {
              for (const file of files) {
                const data = new FormData();
                data.append("conversation_id", conversationId);
                data.append("image", file);
                const uploaded = await api<ImageAttachment>(
                  `${prefix}/attachments`,
                  { method: "POST", body: data },
                );
                if (!alive.current) return;
                change.current([...latest.current, uploaded]);
                latest.current = [...latest.current, uploaded];
              }
            } catch {
              if (alive.current) setError(true);
            } finally {
              if (alive.current) {
                setBusy(false);
                onBusyChange(false);
              }
            }
          }}
        />
      </label>
      {busy && <span role="status">{t("uploading")}</span>}
      {error && <p role="alert">{t("imageUploadFailed")}</p>}
      {items.map((x) => (
        <div className="attachment-item" key={x.id}>
          <span>
            {t(
              x.state === "ready"
                ? "imageReady"
                : x.state === "rejected"
                  ? "imageRejected"
                  : "imageProcessing",
            )}
          </span>
          <button
            type="button"
            disabled={disabled}
            aria-label={t("removeImage")}
            onClick={() => onChange(items.filter((y) => y.id !== x.id))}
          >
            ×
          </button>
        </div>
      ))}
    </div>
  );
}
