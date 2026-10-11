import { StrictMode, useState, useEffect } from "react";
import { createRoot } from "react-dom/client";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
  useMutation,
} from "@tanstack/react-query";
import {
  BrowserRouter,
  NavLink,
  Routes,
  Route,
  Navigate,
  useNavigate,
} from "react-router-dom";
import { useTranslation } from "react-i18next";
import {
  MessageSquare,
  Inbox,
  Globe,
  LogOut,
  ArrowUpRight,
  Check,
  ArrowLeft,
  Plus,
  Copy,
  Lock,
  Send,
  PanelRight,
} from "lucide-react";
import { KnowledgePage, Copilot } from "./knowledge.js";
import i18n from "./i18n.js";
import { api, post, ApiError } from "./api.js";
import "./style.css";
const client = new QueryClient({
  defaultOptions: { queries: { retry: 1, refetchOnWindowFocus: true } },
});
type Workspace = {
  id: string;
  name: string;
  role: string;
  membership_id: string;
};
type Conversation = {
  id: string;
  site_id: string;
  version: number;
  status: "open" | "pending" | "resolved" | "spam";
  handling_mode: string;
  assignee_id: string | null;
  next_seq: string;
  last_public_seq: string;
  email?: string;
  display_name?: string;
  updated_at: string;
};
function Language() {
  const { t } = useTranslation();
  return (
    <select
      aria-label={t("language")}
      value={i18n.language}
      onChange={(e) => {
        void i18n.changeLanguage(e.target.value);
        localStorage.setItem("osc:language", e.target.value);
      }}
    >
      <option value="en">EN</option>
      <option value="ru">RU</option>
    </select>
  );
}
function ErrorNotice({ error }: { error: unknown }) {
  const { t } = useTranslation();
  if (!error) return null;
  return (
    <div className="error" role="alert">
      {error instanceof ApiError && error.code === "VERSION_CONFLICT"
        ? t("versionConflict")
        : t("error")}{" "}
      <small>{error instanceof Error ? error.message : ""}</small>
    </div>
  );
}
function App() {
  const { t } = useTranslation();
  const session = useQuery({
      queryKey: ["session"],
      queryFn: () => api("/api/auth/get-session"),
      retry: false,
    }),
    setup = useQuery({
      queryKey: ["setup"],
      queryFn: () => api("/api/v1/setup"),
    });
  if (session.isLoading || setup.isLoading)
    return <div className="loading">{t("loading")}</div>;
  if (setup.isError)
    return (
      <main className="auth">
        <ErrorNotice error={setup.error} />
        <button type="button" onClick={() => void setup.refetch()}>
          {t("retry")}
        </button>
      </main>
    );
  if (!setup.data?.installed) return <Auth setup />;
  if (!session.data?.user) return <Auth />;
  return <Shell user={session.data.user} />;
}
function Auth({ setup = false }: { setup?: boolean }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false),
    [error, setError] = useState<unknown>();
  const navigate = useNavigate();
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setBusy(true);
    setError(undefined);
    const form = new FormData(event.currentTarget);
    try {
      if (setup) {
        await api("/api/v1/setup", {
          method: "POST",
          headers: { "X-Setup-Token": String(form.get("token")) },
          body: JSON.stringify({
            email: form.get("email"),
            password: form.get("password"),
            name: form.get("name"),
            workspace_name: form.get("workspace"),
          }),
        });
        await client.invalidateQueries({ queryKey: ["setup"] });
      }
      const result = await post("/api/auth/sign-in/email", {
        email: form.get("email"),
        password: form.get("password"),
      });
      if (result.twoFactorRedirect) {
        throw new ApiError("TOTP_REQUIRED", 401);
      }
      await client.invalidateQueries({ queryKey: ["session"] });
      navigate("/");
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="auth-layout">
      <aside>
        <div className="brand">
          <MessageSquare />
          <span>OpenSiteChat</span>
        </div>
        <div>
          <span className="eyebrow">OPEN SOURCE · APACHE 2.0</span>
          <h1>{t("title")}</h1>
          <p>{t("subtitle")}</p>
        </div>
        <small>OpenSiteChat</small>
      </aside>
      <main>
        <div className="auth-top">
          <Language />
        </div>
        <form onSubmit={submit}>
          <span className="eyebrow">
            {setup ? "GET STARTED" : "YOUR WORKSPACE"}
          </span>
          <h2>{t(setup ? "setup" : "welcome")}</h2>
          <p>{t(setup ? "setupHint" : "loginHint")}</p>
          {setup && (
            <>
              <label>
                {t("name")}
                <input
                  name="name"
                  required
                  autoComplete="name"
                  maxLength={120}
                />
              </label>
              <label>
                {t("workspace")}
                <input name="workspace" required maxLength={120} />
              </label>
              <label>
                {t("token")}
                <input
                  name="token"
                  type="password"
                  required
                  autoComplete="off"
                />
              </label>
            </>
          )}
          <label>
            {t("email")}
            <input name="email" type="email" required autoComplete="username" />
          </label>
          <label>
            {t("password")}
            <input
              name="password"
              type="password"
              required
              minLength={12}
              maxLength={128}
              autoComplete={setup ? "new-password" : "current-password"}
            />
          </label>
          <ErrorNotice error={error} />
          <button type="submit" className="primary" disabled={busy}>
            {busy ? t("loading") : t(setup ? "create" : "login")}
            <ArrowUpRight size={17} />
          </button>
        </form>
      </main>
    </div>
  );
}
function Shell({ user }: { user: { name: string; email: string } }) {
  const { t } = useTranslation();
  const workspaces = useQuery({
      queryKey: ["workspaces"],
      queryFn: () => api<{ items: Workspace[] }>("/api/v1/workspaces"),
    }),
    [workspaceId, setWorkspace] = useState(
      localStorage.getItem("osc:workspace") ?? "",
    );
  const w =
    workspaces.data?.items.find((x) => x.id === workspaceId) ??
    workspaces.data?.items[0];
  if (!w)
    return (
      <main className="loading">
        <ErrorNotice error={workspaces.error} />
        {t("loading")}
      </main>
    );
  return (
    <div className="app-layout">
      <aside className="sidebar">
        <div className="brand">
          <MessageSquare size={24} />
          <span>OpenSiteChat</span>
        </div>
        <select
          className="workspace-select"
          aria-label={t("workspace")}
          value={w.id}
          onChange={(e) => {
            setWorkspace(e.target.value);
            localStorage.setItem("osc:workspace", e.target.value);
            client.removeQueries({ queryKey: ["conversation"] });
          }}
        >
          {workspaces.data!.items.map((x) => (
            <option key={x.id} value={x.id}>
              {x.name}
            </option>
          ))}
        </select>
        <nav>
          <NavLink to="/inbox">
            <Inbox size={19} />
            {t("inbox")}
          </NavLink>
          <NavLink to="/knowledge">
            <Globe size={19} />
            {t("knowledge")}
          </NavLink>
          <NavLink to="/sites">
            <Globe size={19} />
            {t("sites")}
          </NavLink>
        </nav>
        <div className="sidebar-bottom">
          <Language />
          <div className="identity">
            <span className="avatar">
              {user.name.slice(0, 1).toUpperCase()}
            </span>
            <div>
              <strong>{user.name}</strong>
              <small>{w.role}</small>
            </div>
            <button
              type="button"
              aria-label={t("signout")}
              className="icon-button"
              onClick={async () => {
                await post("/api/auth/sign-out", {});
                client.clear();
                for (const key of Object.keys(sessionStorage)) {
                  if (
                    key.startsWith("osc:draft:") ||
                    key.startsWith("osc:pending:")
                  )
                    sessionStorage.removeItem(key);
                }
                location.assign("/");
              }}
            >
              <LogOut size={16} />
            </button>
          </div>
        </div>
      </aside>
      <main className="main">
        <Routes>
          <Route
            path="/knowledge"
            element={<KnowledgePage key={w.id} workspace={w} />}
          />
          <Route path="/sites" element={<Sites key={w.id} workspace={w} />} />
          <Route
            path="/inbox"
            element={<InboxPage key={w.id} workspace={w} />}
          />
          <Route path="*" element={<Navigate to="/inbox" replace />} />
        </Routes>
      </main>
    </div>
  );
}
function InboxPage({ workspace: w }: { workspace: Workspace }) {
  const { t } = useTranslation();
  const [status, setStatus] = useState("open"),
    [selected, setSelected] = useState<string>(),
    [search, setSearch] = useState("");
  const list = useQuery({
    queryKey: ["inbox", w.id, status],
    queryFn: () =>
      api<{ items: Conversation[] }>(
        `/api/v1/workspaces/${w.id}/conversations?status=${status}`,
      ),
    refetchInterval: 5000,
  });
  const rows =
    list.data?.items.filter((x) =>
      `${x.display_name ?? ""} ${x.email ?? ""} ${x.id}`
        .toLowerCase()
        .includes(search.toLowerCase()),
    ) ?? [];
  return (
    <div className={`inbox-layout ${selected ? "has-selection" : ""}`}>
      <section className="conversation-list">
        <header>
          <div className="eyebrow">WORKSPACE</div>
          <h1>
            {t("inbox")}
            <span className="count">{list.data?.items.length ?? 0}</span>
          </h1>
          <input
            type="search"
            aria-label={t("all")}
            placeholder={t("all")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <div className="tabs">
            {["open", "pending", "resolved", "spam"].map((x) => (
              <button
                type="button"
                className={status === x ? "active" : ""}
                key={x}
                onClick={() => setStatus(x)}
              >
                {t(x)}
              </button>
            ))}
          </div>
        </header>
        <ErrorNotice error={list.error} />
        {list.isLoading ? (
          <p className="muted">{t("loading")}</p>
        ) : !rows.length ? (
          <div className="empty-list">
            <Inbox size={32} />
            <h3>{t("empty")}</h3>
            <p>{t("emptyHint")}</p>
            <NavLink to="/sites">
              {t("sites")}
              <ArrowUpRight size={15} />
            </NavLink>
          </div>
        ) : (
          <div className="list-scroll">
            {rows.map((x, index) => (
              <button
                type="button"
                key={x.id}
                className={`conversation-item ${x.id === selected ? "selected" : ""}`}
                onClick={() => setSelected(x.id)}
              >
                <span className={`avatar color-${index % 3}`}>
                  {(x.display_name ?? x.email ?? "V").slice(0, 1).toUpperCase()}
                </span>
                <span>
                  <strong>
                    {x.display_name ??
                      x.email ??
                      `${t("visitor")} #${x.id.slice(0, 4)}`}
                  </strong>
                  <small>
                    {t(x.status)} ·{" "}
                    {x.handling_mode === "ai_active" ? "AI" : t("reply")}
                  </small>
                </span>
                <time>
                  {new Date(x.updated_at).toLocaleTimeString(i18n.language, {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </time>
              </button>
            ))}
          </div>
        )}
      </section>
      {selected ? (
        <ConversationView
          key={`${w.id}:${selected}`}
          workspace={w}
          id={selected}
          onBack={() => setSelected(undefined)}
        />
      ) : (
        <section className="empty-conversation">
          <div className="illustration">
            <MessageSquare size={50} />
            <span>
              <Check size={17} />
            </span>
          </div>
          <h2>{t("selectConversation")}</h2>
          <p>{t("selectedHint")}</p>
          <small>{t("privacy")}</small>
        </section>
      )}
    </div>
  );
}
function ConversationView({
  workspace: w,
  id,
  onBack,
}: {
  workspace: Workspace;
  id: string;
  onBack: () => void;
}) {
  const { t } = useTranslation();
  const [savedDraft] = useState<{
    body: string;
    visibility: "public" | "private";
  }>(() => {
    const raw = sessionStorage.getItem(
      `osc:draft:${w.membership_id}:${w.id}:${id}`,
    );
    if (!raw) return { body: "", visibility: "public" };
    try {
      const value = JSON.parse(raw);
      if (
        typeof value?.body === "string" &&
        ["public", "private"].includes(value.visibility)
      )
        return value;
    } catch {}
    // Older text-only drafts cannot prove visibility, so preserve them as private notes.
    return { body: raw, visibility: "private" };
  });
  const [body, setBody] = useState(savedDraft.body),
    [visibility, setVisibility] = useState<"public" | "private">(
      savedDraft.visibility,
    ),
    [connection, setConnection] = useState(false),
    [contactOpen, setContactOpen] = useState(false);
  const pendingKey = `osc:pending:${w.membership_id}:${w.id}:${id}`;
  type PendingMessage = {
    client_message_id: string;
    body: string;
    visibility: "public" | "private";
    attachment_ids: string[];
    expected_version: number;
  };
  const [pending, setPending] = useState<PendingMessage | undefined>(() => {
    try {
      return (
        JSON.parse(sessionStorage.getItem(pendingKey) ?? "null") ?? undefined
      );
    } catch {
      return undefined;
    }
  });
  const prefix = `/api/v1/workspaces/${w.id}/conversations/${id}`;
  const conversation = useQuery({
    queryKey: ["conversation", w.id, id],
    queryFn: () => api<Conversation>(prefix),
    refetchInterval: 5000,
  });
  const events = useQuery({
    queryKey: ["events", w.id, id],
    queryFn: async () => {
      const conv = await api<Conversation>(prefix);
      return api<{ items: any[] }>(
        `${prefix}/events?cursor=${BigInt(conv.next_seq) > 201n ? BigInt(conv.next_seq) - 201n : 0n}`,
      );
    },
    refetchInterval: 5000,
  });
  useEffect(() => {
    sessionStorage.setItem(
      `osc:draft:${w.membership_id}:${w.id}:${id}`,
      JSON.stringify({ body, visibility }),
    );
  }, [body, visibility, w.membership_id, w.id, id]);
  useEffect(() => {
    let ws: WebSocket | undefined,
      timer: ReturnType<typeof setTimeout> | undefined,
      alive = true;
    const connect = () => {
      if (!alive) return;
      ws = new WebSocket(
        `${location.protocol === "https:" ? "wss:" : "ws:"}//${location.host}/api/v1/realtime`,
      );
      ws.onopen = () =>
        ws!.send(
          JSON.stringify({
            type: "authenticate",
            workspace_id: w.id,
            conversation_id: id,
          }),
        );
      ws.onmessage = (e) => {
        const p = JSON.parse(e.data);
        if (p.type === "ready") setConnection(true);
        if (p.type === "cursor") {
          void client.invalidateQueries({ queryKey: ["events", w.id, id] });
          void client.invalidateQueries({
            queryKey: ["conversation", w.id, id],
          });
        }
      };
      ws.onclose = () => {
        setConnection(false);
        if (alive) timer = setTimeout(connect, 2000);
      };
    };
    connect();
    return () => {
      alive = false;
      clearTimeout(timer);
      ws?.close();
    };
  }, [w.id, id]);
  const refresh = () => {
    void client.invalidateQueries({ queryKey: ["conversation", w.id, id] });
    void client.invalidateQueries({ queryKey: ["events", w.id, id] });
    void client.invalidateQueries({ queryKey: ["inbox", w.id] });
  };
  const send = useMutation({
    mutationFn: () => {
      const payload = pending ?? {
        client_message_id: crypto.randomUUID(),
        body,
        visibility,
        attachment_ids: [],
        expected_version: conversation.data!.version,
      };
      sessionStorage.setItem(pendingKey, JSON.stringify(payload));
      setPending(payload);
      return post(`${prefix}/messages`, payload);
    },
    onError: (error) => {
      // A transport error leaves an uncertain outcome. Retry with the same UUID and content.
      if (
        error instanceof ApiError &&
        error.status >= 400 &&
        error.status < 500
      ) {
        sessionStorage.removeItem(pendingKey);
        setPending(undefined);
        refresh();
      }
    },
    onSuccess: (result) => {
      client.setQueryData(["conversation", w.id, id], result.conversation);
      sessionStorage.removeItem(pendingKey);
      setPending(undefined);
      setBody("");
      refresh();
    },
  });
  const command = useMutation({
    mutationFn: ({ path, payload }: { path: string; payload: any }) =>
      post(`${prefix}/${path}`, {
        ...payload,
        expected_version: conversation.data!.version,
      }),
    onSuccess: (result) => {
      client.setQueryData(["conversation", w.id, id], result);
      refresh();
    },
  });
  const conv = conversation.data,
    messages =
      events.data?.items
        .filter((x) => x.payload?.message)
        .map((x) => x.payload.message) ?? [];
  return (
    <>
      <section className="conversation-view">
        <header className="conversation-header">
          <button
            type="button"
            className="icon-button mobile-back"
            onClick={onBack}
            aria-label={t("back")}
          >
            <ArrowLeft size={20} />
          </button>
          <span className="avatar">V</span>
          <div>
            <strong>
              {conv?.display_name ?? `${t("visitor")} #${id.slice(0, 4)}`}
            </strong>
            <small>
              <span className={`status-dot ${connection ? "" : "offline"}`} />
              {t(connection ? "online" : "offline")}
            </small>
          </div>
          <div className="header-actions">
            <button
              type="button"
              disabled={!conv || command.isPending}
              onClick={() =>
                command.mutate({
                  path: "assign",
                  payload: { assignee_id: w.membership_id },
                })
              }
            >
              {t("take")}
            </button>
            <button
              type="button"
              className="resolve"
              disabled={!conv || command.isPending}
              onClick={() =>
                command.mutate({
                  path: "status",
                  payload: {
                    status: conv?.status === "resolved" ? "open" : "resolved",
                  },
                })
              }
            >
              <Check size={16} />
              {t(conv?.status === "resolved" ? "reopen" : "resolve")}
            </button>
            <button
              type="button"
              className="icon-button"
              aria-label={t("contact")}
              onClick={() => setContactOpen(!contactOpen)}
            >
              <PanelRight size={18} />
            </button>
          </div>
        </header>
        <ErrorNotice
          error={
            conversation.error ?? events.error ?? send.error ?? command.error
          }
        />
        <div className="messages" aria-live="polite">
          {messages.map((m: any) => (
            <article
              key={m.id}
              className={`bubble ${m.sender_kind === "visitor" ? "incoming" : "outgoing"} ${m.visibility === "private" ? "private" : ""}`}
            >
              <div className="message-meta">
                {m.visibility === "private" ? (
                  <>
                    <Lock size={12} />
                    {t("private")}
                  </>
                ) : m.sender_kind === "visitor" ? (
                  t("visitor")
                ) : m.sender_kind === "ai" ? (
                  "AI"
                ) : (
                  t("member")
                )}
              </div>
              <p>{m.body}</p>
              <time>
                {new Date(m.created_at).toLocaleTimeString(i18n.language, {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </time>
            </article>
          ))}
        </div>
        <Copilot
          key={`${w.id}:${id}`}
          workspaceId={w.id}
          conversationId={id}
          disabled={Boolean(pending) || !conv}
          onApply={(answer) => {
            setBody(answer);
            setVisibility("public");
          }}
        />
        <form
          className={`composer ${visibility === "private" ? "note-composer" : ""}`}
          onSubmit={(e) => {
            e.preventDefault();
            if ((body.trim() || pending) && conv && !send.isPending)
              send.mutate();
          }}
        >
          <div className="composer-tabs">
            <button
              type="button"
              className={visibility === "public" ? "active" : ""}
              disabled={Boolean(pending)}
              onClick={() => setVisibility("public")}
            >
              <MessageSquare size={14} />
              {t("reply")}
            </button>
            <button
              type="button"
              className={visibility === "private" ? "active" : ""}
              disabled={Boolean(pending)}
              onClick={() => setVisibility("private")}
            >
              <Lock size={13} />
              {t("note")}
            </button>
          </div>
          <textarea
            aria-label={t("message")}
            placeholder={
              visibility === "private" ? t("noteHint") : t("message")
            }
            disabled={Boolean(pending)}
            value={pending?.body ?? body}
            onChange={(e) => setBody(e.target.value)}
            maxLength={16000}
            rows={3}
          />
          <footer>
            <small>
              {visibility === "private"
                ? t("noteHint")
                : `${[...body].length}/8000`}
            </small>
            <button
              type="submit"
              className="primary"
              disabled={
                send.isPending ||
                (!pending && !body.trim()) ||
                [...body].length > 8000 ||
                !conv
              }
            >
              {t(pending ? "retry" : "send")}
              <Send size={14} />
            </button>
          </footer>
        </form>
      </section>
      <aside className={`contact-panel ${contactOpen ? "show" : ""}`}>
        <h3>{t("contact")}</h3>
        <div className="contact-avatar">V</div>
        <h4>{conv?.display_name ?? t("visitor")}</h4>
        <dl>
          <dt>{t("email")}</dt>
          <dd>{conv?.email ?? t("unknown")}</dd>
          <dt>{t("status")}</dt>
          <dd>{conv ? t(conv.status) : "—"}</dd>
          <dt>ID</dt>
          <dd className="identifier">{id}</dd>
        </dl>
        <p>{t("privacy")}</p>
      </aside>
    </>
  );
}
function Sites({ workspace: w }: { workspace: Workspace }) {
  const { t } = useTranslation();
  const [error, setError] = useState<unknown>(),
    [busy, setBusy] = useState(false),
    [copied, setCopied] = useState<string>();
  const sites = useQuery({
    queryKey: ["sites", w.id],
    queryFn: () => api<{ items: any[] }>(`/api/v1/workspaces/${w.id}/sites`),
  });
  async function create(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget,
      data = new FormData(form);
    setBusy(true);
    setError(undefined);
    try {
      await post(`/api/v1/workspaces/${w.id}/sites`, {
        name: data.get("name"),
        origin: data.get("origin"),
        default_locale: i18n.language === "ru" ? "ru" : "en",
      });
      form.reset();
      await client.invalidateQueries({ queryKey: ["sites", w.id] });
    } catch (e) {
      setError(e);
    } finally {
      setBusy(false);
    }
  }
  return (
    <div className="page">
      <header className="page-header">
        <div>
          <span className="eyebrow">YOUR WEBSITES</span>
          <h1>{t("sites")}</h1>
          <p>{t("siteHint")}</p>
        </div>
        <Globe size={32} />
      </header>
      <ErrorNotice error={sites.error ?? error} />
      {w.role !== "agent" && (
        <form className="site-form" onSubmit={create}>
          <label>
            {t("siteName")}
            <input
              name="name"
              required
              maxLength={120}
              placeholder="My website"
            />
          </label>
          <label>
            {t("origin")}
            <input
              name="origin"
              type="url"
              required
              placeholder="https://example.com"
            />
          </label>
          <button type="submit" className="primary" disabled={busy}>
            <Plus size={16} />
            {t("newsite")}
          </button>
        </form>
      )}
      {sites.data?.items.map((site) => {
        const code = `<script src="${location.origin}/widget/loader.js" data-site="${site.public_key}" defer></script>`;
        return (
          <article className="site-card" key={site.id}>
            <header>
              <span className="avatar">
                <Globe size={20} />
              </span>
              <div>
                <h3>{site.name}</h3>
                <small>{site.origins?.join(", ") ?? "—"}</small>
              </div>
              <span className="badge">{site.default_locale.toUpperCase()}</span>
            </header>
            <p>{t("install")}</p>
            <pre>
              <code>{code}</code>
            </pre>
            <button
              type="button"
              onClick={async () => {
                await navigator.clipboard.writeText(code);
                setCopied(site.id);
              }}
            >
              {copied === site.id ? <Check size={14} /> : <Copy size={14} />}{" "}
              {t(copied === site.id ? "copied" : "copy")}
            </button>
          </article>
        );
      })}
      {sites.data?.items.length === 0 && (
        <div className="empty-sites">
          <Globe size={40} />
          <h2>{t("firstSite")}</h2>
          <p>{t("firstSiteHint")}</p>
        </div>
      )}
    </div>
  );
}
createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={client}>
      <BrowserRouter>
        <App />
      </BrowserRouter>
    </QueryClientProvider>
  </StrictMode>,
);
