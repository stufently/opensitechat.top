import { FreeSignup, CreateCloudWorkspace, DomainSetup } from "./onboarding.js";
import { StrictMode, useState, useEffect, useRef } from "react";
import { createRoot } from "react-dom/client";
import {
  QueryClient,
  QueryClientProvider,
  useQuery,
  useMutation,
  useInfiniteQuery,
} from "@tanstack/react-query";
import {
  BrowserRouter,
  NavLink,
  Routes,
  Route,
  Navigate,
  useNavigate,
  useSearchParams,
  useLocation,
  useParams,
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
import {
  InvitationAccept,
  InvitationRegister,
  TeamPage,
  UsagePage,
} from "./quotas.js";
import { PortabilityPage } from "./portability.js";
import { IntegrationsPage } from "./integrations.js";
import { OwnershipPage } from "./governance.js";
import { FactorChallenge, SecurityPage, SecurityBoundary } from "./security.js";
import { KnowledgePage, Copilot } from "./knowledge.js";
import { ReportsPage } from "./features/reports/index.js";
import { EngagementEditor } from "./features/sites/engagement.js";
import {
  PrivacyPage,
  DeleteVisitorAction,
  AccountDeletionJob,
} from "./privacy.js";
import { SetupStatus, type SetupStatusValue } from "./features/setup/status.js";
import { TemplatesPage, TemplatePreview } from "./features/templates/index.js";
import { ContactEditor } from "./features/contacts/panel.js";
import {
  NotificationsPage,
  PresenceToggle,
} from "./features/notifications/index.js";
import {
  PrivateImage,
  ImagePicker,
  type ImageAttachment,
} from "./features/inbox/images.js";
import i18n from "./i18n.js";
import { api, post, ApiError } from "./api.js";
import "./style.css";

function isAbortError(error: unknown) {
  return (
    (typeof DOMException !== "undefined" &&
      error instanceof DOMException &&
      error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  );
}

function abortError() {
  return new DOMException("Aborted", "AbortError");
}

function isDecimal(value: unknown): value is string {
  return typeof value === "string" && /^\d+$/.test(value);
}

function isEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

const client = new QueryClient({
  defaultOptions: {
    queries: {
      retry: (failureCount, error) => !isAbortError(error) && failureCount < 1,
      refetchOnWindowFocus: true,
    },
  },
});
type Workspace = {
  id: string;
  name: string;
  role: string;
  membership_id: string;
};
type Conversation = {
  visitor_id?: string;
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
  contact?: { id: string; name?: string; email?: string; version: number };
  tags?: { id: string; name: string; color: string }[];
  latest_public_preview?: { body: string };
  unseen_count?: number;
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
  if (isAbortError(error)) return null;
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
function DeletionJobRoute() {
  const { jobId = "" } = useParams();
  return <AccountDeletionJob jobId={jobId} />;
}
function App() {
  const { t } = useTranslation();
  const [inviteToken, setInviteToken] = useState(() => {
    const hash = window.location.hash.replace(/^#/, "");
    return new URLSearchParams(hash).get("invite") ?? "";
  });
  useEffect(() => {
    if (!window.location.hash.includes("invite=")) return;
    const next = `${window.location.pathname}${window.location.search}`;
    window.history.replaceState(null, "", next);
  }, []);
  const session = useQuery({
      queryKey: ["session"],
      queryFn: () => api("/api/auth/get-session"),
      retry: false,
    }),
    setup = useQuery({
      queryKey: ["setup"],
      queryFn: () => api("/api/v1/setup"),
      refetchInterval: (query) => (query.state.data?.installed ? false : 10000),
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
  if (!setup.data?.installed) return <Auth setup setupStatus={setup.data} />;
  if (!session.data?.user) return <Auth inviteToken={inviteToken} />;
  if (inviteToken)
    return (
      <div className="auth-layout">
        <main>
          <div className="auth-top">
            <Language />
          </div>
          <InvitationAccept
            token={inviteToken}
            onDone={() => setInviteToken("")}
          />
        </main>
      </div>
    );
  return (
    <SecurityBoundary>
      <Shell user={session.data.user} />
    </SecurityBoundary>
  );
}
function Auth({
  setup = false,
  setupStatus,
  inviteToken = "",
}: {
  setup?: boolean;
  setupStatus?: SetupStatusValue;
  inviteToken?: string;
}) {
  const { t } = useTranslation();
  const [signup, setSignup] = useState(false);
  const onboarding = useQuery({
    queryKey: ["onboarding"],
    queryFn: () =>
      api<{ enabled: boolean; email_configured: boolean }>(
        "/api/v1/onboarding",
      ),
  });
  const [challenge, setChallenge] = useState(false);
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
        setChallenge(true);
        return;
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
        {signup ? (
          <FreeSignup onBack={() => setSignup(false)} />
        ) : challenge ? (
          <FactorChallenge
            onSuccess={async () => {
              await client.invalidateQueries({ queryKey: ["session"] });
              await client.invalidateQueries({
                queryKey: ["account-security"],
              });
              navigate("/");
            }}
          />
        ) : inviteToken ? (
          <InvitationRegister token={inviteToken} />
        ) : (
          <form onSubmit={submit}>
            <span className="eyebrow">
              {setup ? "GET STARTED" : "YOUR WORKSPACE"}
            </span>
            <h2>{t(setup ? "setup" : "welcome")}</h2>
            <p>{t(setup ? "setupHint" : "loginHint")}</p>
            {setup && setupStatus && <SetupStatus status={setupStatus} />}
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
              <input
                name="email"
                type="email"
                required
                autoComplete="username"
              />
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
            {!setup &&
              onboarding.data?.enabled &&
              onboarding.data.email_configured && (
                <button type="button" onClick={() => setSignup(true)}>
                  {t("createAccount")}
                </button>
              )}
            <button
              type="submit"
              className="primary"
              disabled={
                busy || Boolean(setup && setupStatus?.setup_token_expired)
              }
            >
              {busy ? t("loading") : t(setup ? "create" : "login")}
              <ArrowUpRight size={17} />
            </button>
          </form>
        )}
      </main>
    </div>
  );
}
function Shell({ user }: { user: { name: string; email: string } }) {
  const { t } = useTranslation();
  const routerLocation = useLocation();
  const [search, setSearch] = useSearchParams();
  const workspaces = useQuery({
      queryKey: ["workspaces"],
      queryFn: () => api<{ items: Workspace[] }>("/api/v1/workspaces"),
    }),
    [workspaceId, setWorkspace] = useState(
      localStorage.getItem("osc:workspace") ?? "",
    );
  const w =
    workspaces.data?.items.find(
      (x) => x.id === (search.get("workspace_id") ?? workspaceId),
    ) ?? workspaces.data?.items[0];
  const linkedWorkspace = search.get("workspace_id");
  useEffect(() => {
    if (
      linkedWorkspace &&
      workspaces.data?.items.some((item) => item.id === linkedWorkspace)
    ) {
      setWorkspace(linkedWorkspace);
      localStorage.setItem("osc:workspace", linkedWorkspace);
    }
  }, [linkedWorkspace, workspaces.data]);
  if (routerLocation.pathname === "/portability")
    return (
      <main className="main">
        <Language />
        <PortabilityPage />
      </main>
    );
  const jobRoute = /^\/deletion-jobs\/[^/]+$/.test(routerLocation.pathname);
  if (jobRoute) {
    return (
      <main className="main">
        <Routes>
          <Route path="/deletion-jobs/:jobId" element={<DeletionJobRoute />} />
        </Routes>
      </main>
    );
  }
  if (!w && routerLocation.pathname === "/security" && !workspaces.isLoading) {
    return (
      <main className="main">
        <SecurityPage />
      </main>
    );
  }
  if (!w)
    return (
      <main className="loading">
        <ErrorNotice error={workspaces.error} />
        {workspaces.isLoading ? (
          t("loading")
        ) : (
          <CreateCloudWorkspace onCreated={() => void workspaces.refetch()} />
        )}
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
            const next = new URLSearchParams(search);
            next.delete("workspace_id");
            next.delete("conversation_id");
            setSearch(next, { replace: true });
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
          {w.role !== "agent" && (
            <NavLink to="/reports">
              <Globe size={19} />
              {i18n.language.startsWith("ru") ? "Отчёты" : "Reports"}
            </NavLink>
          )}
          <NavLink to="/inbox">
            <Inbox size={19} />
            {t("inbox")}
          </NavLink>
          {(w.role === "owner" || w.role === "admin") && (
            <NavLink to="/usage">
              <Globe size={19} />
              {t("usage")}
            </NavLink>
          )}
          {(w.role === "owner" || w.role === "admin") && (
            <NavLink to="/team">
              <Globe size={19} />
              {t("team")}
            </NavLink>
          )}
          {w.role !== "agent" && (
            <NavLink to="/knowledge">
              <Globe size={19} />
              {t("knowledge")}
            </NavLink>
          )}
          <NavLink to="/sites">
            <Globe size={19} />
            {t("sites")}
          </NavLink>
          <NavLink to="/templates">
            <Copy size={19} />
            {t("savedReplies")}
          </NavLink>
          <NavLink to="/notifications">
            <Globe size={19} />
            {t("notifications")}
          </NavLink>
          {w.role !== "agent" && (
            <NavLink to="/integrations">
              <Globe size={19} />
              {i18n.language.startsWith("ru") ? "Интеграции" : "Integrations"}
            </NavLink>
          )}
          {(w.role === "owner" || w.role === "admin") && (
            <NavLink to="/privacy">
              <Lock size={19} />
              {i18n.language.startsWith("ru") ? "Приватность" : "Privacy"}
            </NavLink>
          )}
          {w.role !== "agent" && (
            <NavLink to="/portability">
              <Globe size={19} />
              {i18n.language.startsWith("ru")
                ? "Архивы и перенос"
                : "Archives and transfer"}
            </NavLink>
          )}
          <NavLink to="/security">
            <Lock size={19} />
            {i18n.language.startsWith("ru")
              ? "Безопасность аккаунта"
              : "Account security"}
          </NavLink>
          <NavLink to="/ownership">
            <Lock size={19} />
            {i18n.language.startsWith("ru")
              ? "Владелец пространства"
              : "Workspace ownership"}
          </NavLink>
        </nav>
        <div className="sidebar-bottom">
          <PresenceToggle key={w.id} workspace={w} />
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
          <Route path="/security" element={<SecurityPage />} />
          <Route path="/deletion-jobs/:jobId" element={<DeletionJobRoute />} />
          <Route
            path="/privacy"
            element={
              w.role === "owner" || w.role === "admin" ? (
                <PrivacyPage key={w.id} workspace={w} />
              ) : (
                <Navigate to="/inbox" replace />
              )
            }
          />
          <Route
            path="/ownership"
            element={<OwnershipPage key={w.id} workspace={w} />}
          />
          <Route
            path="/integrations"
            element={
              w.role === "agent" ? (
                <Navigate to="/inbox" replace />
              ) : (
                <IntegrationsPage key={w.id} workspace={w} />
              )
            }
          />
          <Route
            path="/reports"
            element={
              w.role === "agent" ? (
                <Navigate to="/inbox" replace />
              ) : (
                <ReportsPage key={w.id} workspace={w} />
              )
            }
          />
          <Route
            path="/notifications"
            element={<NotificationsPage key={w.id} workspace={w} />}
          />
          <Route
            path="/templates"
            element={<TemplatesPage key={w.id} workspace={w} />}
          />
          <Route
            path="/knowledge"
            element={
              w.role === "agent" ? (
                <Navigate to="/inbox" replace />
              ) : (
                <KnowledgePage key={w.id} workspace={w} />
              )
            }
          />
          <Route path="/sites" element={<Sites key={w.id} workspace={w} />} />
          <Route
            path="/usage"
            element={
              w.role === "owner" || w.role === "admin" ? (
                <UsagePage key={w.id} workspace={w} />
              ) : (
                <Navigate to="/inbox" replace />
              )
            }
          />
          <Route
            path="/team"
            element={
              w.role === "owner" || w.role === "admin" ? (
                <TeamPage key={w.id} workspace={w} />
              ) : (
                <Navigate to="/inbox" replace />
              )
            }
          />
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
  const [routeSearch] = useSearchParams();
  const [status, setStatus] = useState("open"),
    [selected, setSelected] = useState<string | undefined>(
      routeSearch.get("conversation_id") ?? undefined,
    ),
    [search, setSearch] = useState(""),
    [query, setQuery] = useState(""),
    [assignee, setAssignee] = useState("all"),
    [siteFilter, setSiteFilter] = useState(""),
    [tagFilter, setTagFilter] = useState("");
  useEffect(() => {
    const timer = setTimeout(() => setQuery(search), 250);
    return () => clearTimeout(timer);
  }, [search]);
  const sites = useQuery({
    queryKey: ["sites", w.id],
    queryFn: () => api<{ items: any[] }>(`/api/v1/workspaces/${w.id}/sites`),
  });
  const tags = useQuery({
    queryKey: ["tags", w.id],
    queryFn: () => api<{ items: any[] }>(`/api/v1/workspaces/${w.id}/tags`),
  });
  const list = useInfiniteQuery({
    queryKey: ["inbox", w.id, status, query, assignee, siteFilter, tagFilter],
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (page: {
      items: Conversation[];
      next_cursor?: string | null;
    }) => page.next_cursor ?? undefined,
    queryFn: ({ pageParam }) => {
      const filters = new URLSearchParams({ status, limit: "30" });
      if (query) filters.set("search", query);
      if (siteFilter) filters.set("site_id", siteFilter);
      if (tagFilter) filters.set("tag_ids", tagFilter);
      if (assignee !== "all")
        filters.set(
          "assignee_id",
          assignee === "mine" ? w.membership_id : "none",
        );
      if (pageParam) filters.set("cursor", pageParam);
      return api<{ items: Conversation[]; next_cursor?: string | null }>(
        `/api/v1/workspaces/${w.id}/conversations?${filters}`,
      );
    },
    refetchInterval: 5000,
  });
  const rows = [
    ...new Map(
      (list.data?.pages.flatMap((p) => p.items) ?? []).map((x) => [x.id, x]),
    ).values(),
  ];
  return (
    <div className={`inbox-layout ${selected ? "has-selection" : ""}`}>
      <section className="conversation-list">
        <header>
          <div className="eyebrow">WORKSPACE</div>
          <h1>
            {t("inbox")}
            <span className="count">{rows.length}</span>
          </h1>
          <input
            type="search"
            aria-label={t("searchConversations")}
            placeholder={t("searchConversations")}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
          />
          <div className="inbox-filters">
            <select
              aria-label={t("assignee")}
              value={assignee}
              onChange={(e) => setAssignee(e.target.value)}
            >
              <option value="all">{t("anyAssignee")}</option>
              <option value="none">{t("unassigned")}</option>
              <option value="mine">{t("mine")}</option>
            </select>
            <select
              aria-label={t("sites")}
              value={siteFilter}
              onChange={(e) => setSiteFilter(e.target.value)}
            >
              <option value="">{t("allSites")}</option>
              {sites.data?.items.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </select>
            <select
              aria-label={t("tags")}
              value={tagFilter}
              onChange={(e) => setTagFilter(e.target.value)}
            >
              <option value="">{t("tags")}</option>
              {tags.data?.items.map((x) => (
                <option key={x.id} value={x.id}>
                  {x.name}
                </option>
              ))}
            </select>
          </div>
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
                  {(
                    x.contact?.name ??
                    x.contact?.email ??
                    x.display_name ??
                    x.email ??
                    "V"
                  )
                    .slice(0, 1)
                    .toUpperCase()}
                </span>
                <span>
                  <strong>
                    {x.contact?.name ??
                      x.contact?.email ??
                      x.display_name ??
                      x.email ??
                      `${t("visitor")} #${x.id.slice(0, 4)}`}
                  </strong>
                  <small>
                    {t(x.status)} ·{" "}
                    {x.handling_mode === "ai_active" ? "AI" : t("reply")}
                  </small>
                  {x.latest_public_preview && (
                    <small className="public-preview">
                      {x.latest_public_preview.body || t("image")}
                    </small>
                  )}
                  {!!x.unseen_count && (
                    <span className="unread-count">{x.unseen_count}</span>
                  )}
                </span>
                <time>
                  {new Date(x.updated_at).toLocaleTimeString(i18n.language, {
                    hour: "2-digit",
                    minute: "2-digit",
                  })}
                </time>
              </button>
            ))}
            {list.hasNextPage && (
              <button
                type="button"
                disabled={list.isFetchingNextPage}
                onClick={() => void list.fetchNextPage()}
              >
                {t("loadMore")}
              </button>
            )}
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
    images?: ImageAttachment[];
    ai_run_id?: string;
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
    [images, setImages] = useState<ImageAttachment[]>(savedDraft.images ?? []),
    [uploadingImage, setUploadingImage] = useState(false),
    [visibility, setVisibility] = useState<"public" | "private">(
      savedDraft.visibility,
    ),
    [connection, setConnection] = useState(false),
    [contactOpen, setContactOpen] = useState(false);
  const [proposalRunId, setProposalRun] = useState<string | undefined>(
    typeof savedDraft.ai_run_id === "string" &&
      /^[a-f0-9-]{36}$/i.test(savedDraft.ai_run_id)
      ? savedDraft.ai_run_id
      : undefined,
  );
  const [sourceChanged, setSourceChanged] = useState(false);
  const [sourceAcknowledged, setSourceAcknowledged] = useState(false);
  const [peerTyping, setPeerTyping] = useState(false),
    [peerRead, setPeerRead] = useState("0"),
    [peerDelivered, setPeerDelivered] = useState("0");
  const [olderMessages, setOlderMessages] = useState<any[]>([]),
    [historyDone, setHistoryDone] = useState(false);
  const historyGen = useRef(0);
  const epochSeen = useRef<number | null>(null);
  const floorSeen = useRef<string | null>(null);
  const onBackRef = useRef(onBack);
  onBackRef.current = onBack;
  const pendingKey = `osc:pending:${w.membership_id}:${w.id}:${id}`;
  type PendingMessage = {
    client_message_id: string;
    body: string;
    visibility: "public" | "private";
    attachment_ids: string[];
    expected_version: number;
    ai_run_id?: string;
    ai_source_changed_ack?: boolean;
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
    queryFn: async ({ signal }) => {
      const gen = historyGen.current;
      const data = await api<Conversation>(prefix, { signal });
      if (gen !== historyGen.current) throw abortError();
      return data;
    },
    refetchInterval: connection ? false : 5000,
  });
  const siteAI = useQuery<{
    autopilot_enabled: boolean;
    approval_current: boolean;
  }>({
    queryKey: ["ai-settings", w.id, conversation.data?.site_id],
    enabled: Boolean(conversation.data?.site_id),
    queryFn: () =>
      api(`/api/v1/workspaces/${w.id}/sites/${conversation.data!.site_id}/ai`),
  });
  const events = useQuery({
    queryKey: ["events", w.id, id],
    queryFn: async ({ signal }) => {
      const gen = historyGen.current;
      const conv = await api<Conversation>(prefix, { signal });
      if (gen !== historyGen.current) throw abortError();
      const page = await api<{ items: any[] }>(
        `${prefix}/events?cursor=${BigInt(conv.next_seq) > 201n ? BigInt(conv.next_seq) - 201n : 0n}`,
        { signal },
      );
      if (gen !== historyGen.current) throw abortError();
      return page;
    },
    refetchInterval: connection ? false : 5000,
  });
  useEffect(() => {
    sessionStorage.setItem(
      `osc:draft:${w.membership_id}:${w.id}:${id}`,
      JSON.stringify({ body, visibility, images, ai_run_id: proposalRunId }),
    );
  }, [body, visibility, images, proposalRunId, w.membership_id, w.id, id]);
  useEffect(() => {
    if (!events.data?.items.length) return;
    const last = events.data.items.at(-1).seq;
    const acknowledge = () =>
      void post(`${prefix}/receipts`, {
        delivered_seq: last,
        read_seq: document.visibilityState === "visible" ? last : "0",
      }).catch(() => {});
    acknowledge();
    document.addEventListener("visibilitychange", acknowledge);
    return () => document.removeEventListener("visibilitychange", acknowledge);
  }, [events.data, prefix]);
  useEffect(() => {
    if (pending) return;
    const timer = setTimeout(
      () =>
        void post(`${prefix}/typing`, {
          active: Boolean(body.trim()),
          visibility,
        }).catch(() => {}),
      400,
    );
    return () => clearTimeout(timer);
  }, [body, visibility, prefix, pending]);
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
        if (p.type === "ready") {
          setConnection(true);
          void client.invalidateQueries({
            queryKey: ["conversation", w.id, id],
          });
          void client.invalidateQueries({ queryKey: ["events", w.id, id] });
        }
        if (p.type === "typing.updated") setPeerTyping(p.active === true);
        if (p.type === "receipt.updated") {
          setPeerRead((old) =>
            BigInt(p.read_public_seq) > BigInt(old) ? p.read_public_seq : old,
          );
          setPeerDelivered((old) =>
            BigInt(p.delivered_public_seq) > BigInt(old)
              ? p.delivered_public_seq
              : old,
          );
        }
        if (p.type === "cursor") {
          void client.invalidateQueries({ queryKey: ["events", w.id, id] });
          void client.invalidateQueries({
            queryKey: ["conversation", w.id, id],
          });
        }
        if (p.type === "history.truncated") {
          if (p.conversation_id !== id) return;
          if (!isDecimal(p.retention_floor) || !isEpoch(p.visibility_epoch))
            return;
          const epoch = p.visibility_epoch;
          const floor = p.retention_floor;
          const prev = epochSeen.current;
          if (prev !== null && epoch < prev) return;
          const sameFloor =
            floorSeen.current !== null &&
            BigInt(floorSeen.current) === BigInt(floor);
          if (prev !== null && prev === epoch && sameFloor) return;
          const initial = prev === null;
          epochSeen.current = epoch;
          floorSeen.current = floor;
          if (initial && epoch === 0) return;
          historyGen.current += 1;
          setOlderMessages([]);
          setHistoryDone(false);
          setProposalRun(undefined);
          setSourceChanged(false);
          setSourceAcknowledged(false);
          void client.cancelQueries({ queryKey: ["events", w.id, id] });
          void client.cancelQueries({ queryKey: ["conversation", w.id, id] });
          void client.resetQueries({ queryKey: ["events", w.id, id] });
          void client.resetQueries({ queryKey: ["conversation", w.id, id] });
          void client.invalidateQueries({ queryKey: ["inbox", w.id] });
        }
      };
      ws.onclose = (event) => {
        setConnection(false);
        if (event.code === 1008) {
          alive = false;
          clearTimeout(timer);
          historyGen.current += 1;
          epochSeen.current = null;
          floorSeen.current = null;
          setOlderMessages([]);
          setHistoryDone(false);
          setProposalRun(undefined);
          setSourceChanged(false);
          setSourceAcknowledged(false);
          const cached = client.getQueryData<Conversation>([
            "conversation",
            w.id,
            id,
          ]);
          const contactId = cached?.contact?.id;
          void client.cancelQueries({ queryKey: ["conversation", w.id, id] });
          void client.cancelQueries({ queryKey: ["events", w.id, id] });
          client.removeQueries({
            predicate: (query) => {
              const key = query.queryKey;
              if (!key.includes(w.id)) return false;
              if (key.includes(id)) return true;
              if (contactId && key.includes(contactId)) return true;
              return key[0] === "inbox" && key[1] === w.id;
            },
          });
          onBackRef.current();
          return;
        }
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
    mutationFn: async () => {
      const gen = historyGen.current;
      const payload = pending ?? {
        client_message_id: crypto.randomUUID(),
        body,
        visibility,
        attachment_ids: images.map((x) => x.id),
        expected_version: conversation.data!.version,
        ...(visibility === "public" && proposalRunId
          ? {
              ai_run_id: proposalRunId,
              ...(sourceAcknowledged ? { ai_source_changed_ack: true } : {}),
            }
          : {}),
      };
      sessionStorage.setItem(pendingKey, JSON.stringify(payload));
      setPending(payload);
      const result = await post(`${prefix}/messages`, payload);
      if (gen !== historyGen.current) throw abortError();
      return { result, gen };
    },
    onError: (error) => {
      if (isAbortError(error)) {
        sessionStorage.removeItem(pendingKey);
        setPending(undefined);
        return;
      }
      if (error instanceof ApiError && error.code === "AI_SOURCE_CHANGED") {
        setSourceChanged(true);
        setSourceAcknowledged(false);
      }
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
    onSuccess: ({ result, gen }: { result: any; gen: number }) => {
      if (gen !== historyGen.current) {
        sessionStorage.removeItem(pendingKey);
        setPending(undefined);
        return;
      }
      client.setQueryData(["conversation", w.id, id], result.conversation);
      sessionStorage.removeItem(pendingKey);
      setPending(undefined);
      setBody("");
      setProposalRun(undefined);
      setSourceChanged(false);
      setSourceAcknowledged(false);
      setImages([]);
      void post(`${prefix}/typing`, { active: false, visibility }).catch(
        () => {},
      );
      refresh();
    },
  });
  const command = useMutation({
    mutationFn: async ({ path, payload }: { path: string; payload: any }) => {
      const gen = historyGen.current;
      const result = await post(`${prefix}/${path}`, {
        ...payload,
        expected_version: conversation.data!.version,
      });
      if (gen !== historyGen.current) throw abortError();
      return { result, gen };
    },
    onSuccess: ({ result, gen }: { result: any; gen: number }) => {
      if (gen !== historyGen.current) return;
      client.setQueryData(["conversation", w.id, id], result);
      refresh();
    },
  });
  const conv = conversation.data,
    recentMessages =
      events.data?.items
        .filter((x) => x.payload?.message)
        .map((x) => x.payload.message) ?? [];
  const messages = [
    ...new Map(
      [...olderMessages, ...recentMessages].map((m) => [m.id, m]),
    ).values(),
  ].sort((a, b) =>
    BigInt(a.seq) < BigInt(b.seq) ? -1 : BigInt(a.seq) > BigInt(b.seq) ? 1 : 0,
  );
  const history = useMutation({
    mutationFn: async () => {
      const gen = historyGen.current;
      const page = await api<{
        items: any[];
        next_before_message_id: string | null;
      }>(`${prefix}/messages?before_message_id=${messages[0].id}&limit=50`);
      if (gen !== historyGen.current) throw abortError();
      return { page, gen };
    },
    onSuccess: ({
      page,
      gen,
    }: {
      page: { items: any[]; next_before_message_id: string | null };
      gen: number;
    }) => {
      if (gen !== historyGen.current) return;
      setOlderMessages((old) => [...page.items, ...old]);
      setHistoryDone(page.next_before_message_id === null);
    },
  });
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
              {conv?.contact?.name ??
                conv?.display_name ??
                `${t("visitor")} #${id.slice(0, 4)}`}
            </strong>
            <small>
              <span className={`status-dot ${connection ? "" : "offline"}`} />
              {t(connection ? "online" : "offline")}
            </small>
          </div>
          <div className="header-actions">
            {conv &&
              ["open", "pending"].includes(conv.status) &&
              siteAI.data?.autopilot_enabled &&
              siteAI.data.approval_current &&
              conv.handling_mode !== "ai_active" && (
                <button
                  type="button"
                  disabled={command.isPending}
                  onClick={() =>
                    command.mutate({ path: "ai/resume", payload: {} })
                  }
                >
                  {t("resumeAutopilot")}
                </button>
              )}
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
            conversation.error ??
            events.error ??
            (send.error instanceof ApiError &&
            send.error.code === "AI_SOURCE_CHANGED"
              ? undefined
              : send.error) ??
            command.error ??
            history.error
          }
        />
        <div className="messages" aria-live="polite">
          {!!messages.length && !historyDone && (
            <button
              type="button"
              disabled={history.isPending}
              onClick={() => history.mutate()}
            >
              {t("previousMessages")}
            </button>
          )}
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
              {m.attachments?.map((image: ImageAttachment) => (
                <PrivateImage
                  key={image.id}
                  id={image.id}
                  prefix={`/api/v1/workspaces/${w.id}`}
                />
              ))}
              <time>
                {new Date(m.created_at).toLocaleTimeString(i18n.language, {
                  hour: "2-digit",
                  minute: "2-digit",
                })}
              </time>
              {m.sender_kind !== "visitor" &&
                m.visibility !== "private" &&
                m.public_seq &&
                BigInt(m.public_seq) <= BigInt(peerDelivered) && (
                  <small>
                    {t(
                      BigInt(m.public_seq) <= BigInt(peerRead)
                        ? "read"
                        : "delivered",
                    )}
                  </small>
                )}
            </article>
          ))}
        </div>
        {peerTyping && (
          <p className="typing-status" role="status">
            {t("typing")}
          </p>
        )}
        {conv && (
          <TemplatePreview
            workspaceId={w.id}
            conversationId={id}
            siteId={conv.site_id}
            disabled={Boolean(pending)}
            onApply={(answer) => {
              setBody(answer);
              setVisibility("public");
              setProposalRun(undefined);
              setSourceChanged(false);
              setSourceAcknowledged(false);
            }}
          />
        )}
        <Copilot
          key={`${w.id}:${id}`}
          workspaceId={w.id}
          conversationId={id}
          disabled={Boolean(pending) || !conv}
          publicMessages={messages.filter(
            (message) => message.visibility === "public",
          )}
          onApply={(answer, targetVisibility, runId) => {
            setBody(answer);
            setVisibility(targetVisibility);
            setProposalRun(runId);
            setSourceChanged(false);
            setSourceAcknowledged(false);
          }}
        />
        <form
          className={`composer ${visibility === "private" ? "note-composer" : ""}`}
          onSubmit={(e) => {
            e.preventDefault();
            if (
              (body.trim() || images.length || pending) &&
              conv &&
              !send.isPending &&
              !uploadingImage &&
              images.every((x) => x.state === "ready")
            )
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
            onChange={(e) => {
              setBody(e.target.value);
              setSourceAcknowledged(false);
            }}
            maxLength={16000}
            rows={3}
          />
          {sourceChanged && visibility === "public" && proposalRunId && (
            <div role="alert" className="error">
              <p>{t("aiSourceChanged")}</p>
              <label>
                <input
                  type="checkbox"
                  checked={sourceAcknowledged}
                  disabled={Boolean(pending) || send.isPending}
                  onChange={(event) =>
                    setSourceAcknowledged(event.target.checked)
                  }
                />
                {t("aiSourceAcknowledge")}
              </label>
            </div>
          )}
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
                uploadingImage ||
                (visibility === "public" &&
                  sourceChanged &&
                  !sourceAcknowledged) ||
                (!pending && !body.trim() && !images.length) ||
                images.some((x) => x.state !== "ready") ||
                [...body].length > 8000 ||
                !conv
              }
            >
              {t(pending ? "retry" : "send")}
              <Send size={14} />
            </button>
          </footer>
          <ImagePicker
            prefix={`/api/v1/workspaces/${w.id}`}
            conversationId={id}
            items={images}
            onChange={setImages}
            disabled={Boolean(pending) || send.isPending}
            onBusyChange={setUploadingImage}
          />
        </form>
      </section>
      <aside className={`contact-panel ${contactOpen ? "show" : ""}`}>
        <h3>{t("contact")}</h3>
        <div className="contact-avatar">V</div>
        <h4>{conv?.contact?.name ?? conv?.display_name ?? t("visitor")}</h4>
        {conv?.contact?.id && (
          <ContactEditor
            key={conv.contact.id}
            workspaceId={w.id}
            conversationId={id}
            contactId={conv.contact.id}
            selectedTagIds={(conv.tags ?? []).map((tag: any) => tag.id)}
            onSaved={refresh}
          />
        )}
        {(w.role === "owner" || w.role === "admin") &&
          typeof conv?.visitor_id === "string" &&
          conv.visitor_id.length > 0 && (
            <DeleteVisitorAction
              workspaceId={w.id}
              visitorId={conv.visitor_id}
              onDeleted={() => {
                historyGen.current += 1;
                setOlderMessages([]);
                setHistoryDone(false);
                client.removeQueries({ queryKey: ["conversation", w.id, id] });
                client.removeQueries({ queryKey: ["events", w.id, id] });
                client.removeQueries({ queryKey: ["inbox", w.id] });
                onBack();
              }}
            />
          )}
        <dl>
          <dt>{t("email")}</dt>
          <dd>{conv?.contact?.email ?? conv?.email ?? t("unknown")}</dd>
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
            {w.role !== "agent" && (
              <>
                <DomainSetup workspaceId={w.id} siteId={site.id} />
                <EngagementEditor workspaceId={w.id} siteId={site.id} />
              </>
            )}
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
