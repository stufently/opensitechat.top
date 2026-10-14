import { useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "react-router-dom";
import { useTranslation } from "react-i18next";
import { ApiError, api, post } from "./api.js";
import { FactorChallenge } from "./security.js";

type Resource =
  | "sites"
  | "staff"
  | "monthlyDialogs"
  | "retentionDays"
  | "storageBytes"
  | "knowledgeSources"
  | "knowledgeChunks";

type Usage = {
  mode: string;
  version: number;
  month: string;
  limits: Record<Resource, number | null>;
  used: Record<Resource, string>;
  state: Record<Resource, "normal" | "warning" | "exhausted" | "unlimited">;
  retentionPendingNotice?: { days: string; deleteAfter: string };
};

type Invitation = {
  id: string;
  email: string;
  role: "admin" | "agent";
  expires_at: string;
  accepted_at: string | null;
};

const RESOURCES: Resource[] = [
  "sites",
  "staff",
  "monthlyDialogs",
  "retentionDays",
  "storageBytes",
  "knowledgeSources",
  "knowledgeChunks",
];

function mib(value: string) {
  const bytes = BigInt(value);
  const whole = bytes / 1048576n;
  const hundredths = ((bytes % 1048576n) * 100n) / 1048576n;
  return `${whole.toString()}.${hundredths.toString().padStart(2, "0")}`;
}

function QuotaError({
  error,
  onRetry,
}: {
  error: unknown;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  if (!error) return null;
  const quota = error instanceof ApiError && error.code === "QUOTA_EXCEEDED";
  const verify =
    error instanceof ApiError && error.code === "EMAIL_VERIFICATION_REQUIRED";
  return (
    <div className="error" role="alert">
      <p>
        {quota
          ? t("quotaExceeded")
          : verify
            ? t("inviteVerifyEmail")
            : t("quotaLoadFailed")}
      </p>
      {!quota && !verify && (
        <button type="button" onClick={onRetry}>
          {t("retry")}
        </button>
      )}
    </div>
  );
}

export function UsagePage({
  workspace,
}: {
  workspace: { id: string; role: string };
}) {
  const { t } = useTranslation();
  const usage = useQuery({
    queryKey: ["usage", workspace.id],
    queryFn: () => api<Usage>(`/api/v1/workspaces/${workspace.id}/usage`),
  });
  const row = usage.data;
  return (
    <main>
      <h1>{t("usage")}</h1>
      <QuotaError error={usage.error} onRetry={() => void usage.refetch()} />
      {row && (
        <table>
          <tbody>
            {RESOURCES.map((name) => {
              const limit = row.limits[name];
              const used = row.used[name];
              const cap =
                limit === null
                  ? t("unlimited")
                  : name === "storageBytes"
                    ? `${mib(String(limit))} MiB`
                    : String(limit);
              const amount =
                name === "storageBytes" ? `${mib(used)} MiB` : used;
              return (
                <tr key={name}>
                  <th scope="row">{t(`quota_${name}`)}</th>
                  <td>
                    {amount} / {cap}
                  </td>
                  <td>
                    {row.state[name] === "unlimited"
                      ? t("unlimited")
                      : t(`quotaState_${row.state[name]}`)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      {row?.retentionPendingNotice && (
        <p>
          {t("retentionNotice", {
            days: row.retentionPendingNotice.days,
            date: new Date(
              row.retentionPendingNotice.deleteAfter,
            ).toLocaleDateString(),
          })}
        </p>
      )}
    </main>
  );
}

export function TeamPage({
  workspace,
}: {
  workspace: { id: string; role: string };
}) {
  const { t } = useTranslation();
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<"admin" | "agent">("agent");
  const [link, setLink] = useState("");
  const [error, setError] = useState<unknown>();
  const list = useQuery({
    queryKey: ["invitations", workspace.id],
    queryFn: () =>
      api<{ items: Invitation[] }>(
        `/api/v1/workspaces/${workspace.id}/invitations`,
      ),
  });
  async function invite(event: React.FormEvent) {
    event.preventDefault();
    setError(undefined);
    try {
      const created = await post(
        `/api/v1/workspaces/${workspace.id}/invitations`,
        { email, role },
      );
      setLink(
        `${location.origin}/#invite=${encodeURIComponent(created.token)}`,
      );
      setEmail("");
      await list.refetch();
    } catch (cause) {
      setLink("");
      setError(cause);
    }
  }
  async function reissue(id: string) {
    setError(undefined);
    try {
      const created = await post(
        `/api/v1/workspaces/${workspace.id}/invitations/${id}/reissue`,
        {},
      );
      setLink(
        `${location.origin}/#invite=${encodeURIComponent(created.token)}`,
      );
      await list.refetch();
    } catch (cause) {
      setLink("");
      setError(cause);
    }
  }
  return (
    <main>
      <h1>{t("team")}</h1>
      <QuotaError
        error={error ?? list.error}
        onRetry={() => void list.refetch()}
      />
      <form onSubmit={invite}>
        <label>
          {t("email")}
          <input
            type="email"
            required
            value={email}
            onChange={(event) => setEmail(event.target.value)}
          />
        </label>
        <label>
          {t("inviteRole")}
          <select
            value={role}
            onChange={(event) =>
              setRole(event.target.value === "admin" ? "admin" : "agent")
            }
          >
            <option value="agent">{t("roleAgent")}</option>
            <option value="admin">{t("roleAdmin")}</option>
          </select>
        </label>
        <button type="submit">{t("inviteTeammate")}</button>
      </form>
      {link && (
        <div>
          <label>
            {t("invitationLink")}
            <textarea readOnly aria-label={t("invitationLink")} value={link} />
          </label>
          <button type="button" onClick={() => setLink("")}>
            {t("hideInvitation")}
          </button>
        </div>
      )}
      <ul>
        {(list.data?.items ?? []).map((item) => {
          const accepted = Boolean(item.accepted_at);
          const expired =
            !accepted && new Date(item.expires_at).getTime() < Date.now();
          return (
            <li key={item.id}>
              <span>{item.email}</span>
              <span>
                {item.role === "admin" ? t("roleAdmin") : t("roleAgent")}
              </span>
              <span>
                {accepted
                  ? t("inviteAccepted")
                  : expired
                    ? t("inviteExpired")
                    : t("invitePending")}
              </span>
              <time dateTime={item.expires_at}>
                {new Date(item.expires_at).toLocaleString()}
              </time>
              {workspace.role === "owner" && !accepted && (
                <button type="button" onClick={() => void reissue(item.id)}>
                  {t("reissueInvitation")}
                </button>
              )}
            </li>
          );
        })}
      </ul>
    </main>
  );
}

export function InvitationRegister({ token }: { token: string }) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const [mode, setMode] = useState<"register" | "signin">("register");
  const [challenge, setChallenge] = useState(false);
  const [error, setError] = useState<unknown>();
  async function signIn(email: string, password: string) {
    const result = await post("/api/auth/sign-in/email", { email, password });
    if (result.twoFactorRedirect) {
      setChallenge(true);
      return;
    }
    await client.invalidateQueries({ queryKey: ["session"] });
  }
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(undefined);
    const form = new FormData(event.currentTarget);
    const email = String(form.get("email") ?? "");
    const password = String(form.get("password") ?? "");
    try {
      if (mode === "register") {
        await post("/api/v1/account/invitations/register", {
          token,
          email,
          password,
          name: String(form.get("name") ?? ""),
        });
      }
      await signIn(email, password);
    } catch (cause) {
      if (cause instanceof ApiError && cause.code === "ACCOUNT_EXISTS") {
        setMode("signin");
      }
      setError(cause);
    }
  }
  if (challenge) {
    return (
      <FactorChallenge
        onSuccess={async () => {
          await client.invalidateQueries({ queryKey: ["session"] });
        }}
      />
    );
  }
  return (
    <form onSubmit={submit}>
      <h1>{mode === "register" ? t("createAccount") : t("login")}</h1>
      {mode === "register" && (
        <label>
          {t("inviteName")}
          <input name="name" required maxLength={120} autoComplete="name" />
        </label>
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
          autoComplete={
            mode === "register" ? "new-password" : "current-password"
          }
        />
      </label>
      {error instanceof ApiError && error.code === "ACCOUNT_EXISTS" && (
        <p role="alert">{t("inviteAccountExists")}</p>
      )}
      {error instanceof ApiError && error.code !== "ACCOUNT_EXISTS" && (
        <p role="alert">{t("quotaLoadFailed")}</p>
      )}
      <button type="submit">
        {mode === "register" ? t("createAccount") : t("login")}
      </button>
      {mode === "register" && (
        <button type="button" onClick={() => setMode("signin")}>
          {t("login")}
        </button>
      )}
    </form>
  );
}

export function InvitationAccept({
  token,
  onDone,
}: {
  token: string;
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const navigate = useNavigate();
  const [error, setError] = useState<unknown>();
  async function accept() {
    setError(undefined);
    try {
      await post("/api/v1/account/invitations/accept", { token });
      await client.invalidateQueries({ queryKey: ["workspaces"] });
      onDone();
      navigate("/");
    } catch (cause) {
      setError(cause);
    }
  }
  return (
    <main>
      <h1>{t("acceptInvitation")}</h1>
      <QuotaError error={error} onRetry={() => void accept()} />
      <button type="button" onClick={() => void accept()}>
        {t("acceptInvitation")}
      </button>
    </main>
  );
}
