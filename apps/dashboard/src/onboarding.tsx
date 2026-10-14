import { useState, useId } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { ApiError, api, post } from "./api.js";

type IssuedChallenge = {
  challengeId: string;
  token: string;
  expiresAt: string;
  txtName: string | null;
  fileUrl: string | null;
  origin: string;
  method: "dns" | "file";
};

type DomainOrigin = { origin: string; verified_at: string | null };

type DomainState = {
  public_key: string;
  status: "admitted" | "gated";
  origins: DomainOrigin[];
};

function passwordFrom(form: HTMLFormElement, field: string) {
  const value = new FormData(form).get(field);
  return typeof value === "string" ? value : "";
}

function ErrorNotice({ error }: { error: unknown }) {
  const { t } = useTranslation();
  if (!error) return null;
  if (
    (typeof DOMException !== "undefined" &&
      error instanceof DOMException &&
      error.name === "AbortError") ||
    (error instanceof Error && error.name === "AbortError")
  ) {
    return null;
  }
  return (
    <div className="error" role="alert">
      {error instanceof ApiError && error.code === "VERSION_CONFLICT"
        ? t("versionConflict")
        : t("error")}{" "}
      <small>{error instanceof ApiError ? error.code : ""}</small>
    </div>
  );
}

export function FreeSignup({ onBack }: { onBack: () => void }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [email, setEmail] = useState("");
  const [sent, setSent] = useState(false);
  const [resent, setResent] = useState(false);
  const callbackURL = `${location.origin}/`;

  async function signup(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const nextEmail = String(data.get("email") ?? "");
    setBusy(true);
    setError(undefined);
    try {
      await post("/api/auth/sign-up/email", {
        email: nextEmail,
        name: data.get("name"),
        password: passwordFrom(form, "password"),
        callbackURL,
      });
      setEmail(nextEmail);
      setSent(true);
      form.reset();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }

  async function resend(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setError(undefined);
    setResent(false);
    try {
      await post("/api/auth/send-verification-email", {
        email: data.get("email"),
        callbackURL,
      });
      setResent(true);
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="page">
      <button type="button" onClick={onBack}>
        {t("back")}
      </button>
      {sent ? (
        <>
          <p>{t("checkverificationemail")}</p>
          <form onSubmit={resend}>
            <label>
              {t("email")}
              <input
                name="email"
                type="email"
                required
                autoComplete="username"
                defaultValue={email}
              />
            </label>
            <ErrorNotice error={error} />
            {resent ? <p>{t("verificationemailsent")}</p> : null}
            <button type="submit" className="primary" disabled={busy}>
              {busy ? t("loading") : t("resendverification")}
            </button>
          </form>
        </>
      ) : (
        <form onSubmit={signup}>
          <h2>{t("createAccount")}</h2>
          <label>
            {t("email")}
            <input name="email" type="email" required autoComplete="username" />
          </label>
          <label>
            {t("name")}
            <input name="name" required autoComplete="name" maxLength={120} />
          </label>
          <label>
            {t("password")}
            <input
              name="password"
              type="password"
              required
              minLength={12}
              maxLength={128}
              autoComplete="new-password"
            />
          </label>
          <ErrorNotice error={error} />
          <button type="submit" className="primary" disabled={busy}>
            {busy ? t("loading") : t("createAccount")}
          </button>
        </form>
      )}
    </section>
  );
}

export function CreateCloudWorkspace({ onCreated }: { onCreated: () => void }) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const onboarding = useQuery({
    queryKey: ["onboarding"],
    queryFn: () =>
      api<{ enabled: boolean; email_configured: boolean; mode: string }>(
        "/api/v1/onboarding",
      ),
  });

  async function create(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setError(undefined);
    try {
      await post("/api/v1/workspaces", { name: data.get("name") });
      await client.invalidateQueries({ queryKey: ["workspaces"] });
      await client.invalidateQueries({ queryKey: ["account-security"] });
      form.reset();
      onCreated();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }

  if (onboarding.isPending) return <p>{t("loading")}</p>;
  if (onboarding.isError) return <ErrorNotice error={onboarding.error} />;
  if (!onboarding.data.enabled) {
    return (
      <section className="page">
        <h2>{t("workspace")}</h2>
        <p>{t("emptyworkspace")}</p>
      </section>
    );
  }
  return (
    <form className="page" onSubmit={create}>
      <label>
        {t("workspace")}
        <input name="name" required maxLength={120} />
      </label>
      <ErrorNotice error={error} />
      <button type="submit" className="primary" disabled={busy}>
        {busy ? t("loading") : t("create")}
      </button>
    </form>
  );
}

export function DomainSetup({
  workspaceId,
  siteId,
}: {
  workspaceId: string;
  siteId: string;
}) {
  const { t } = useTranslation();
  const client = useQueryClient();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [issued, setIssued] = useState<IssuedChallenge | null>(null);
  const [copied, setCopied] = useState(false);
  const cloud = useQuery({
    queryKey: ["onboarding"],
    queryFn: () => api<{ mode: string }>("/api/v1/onboarding"),
  });
  const tokenFieldId = useId();
  const issueOriginId = useId();
  const revokeOriginId = useId();
  const key = ["domain", workspaceId, siteId] as const;
  const domain = useQuery({
    queryKey: key,
    enabled: cloud.data?.mode === "saas",
    queryFn: () =>
      api<DomainState>(
        `/api/v1/workspaces/${workspaceId}/sites/${siteId}/domain`,
      ),
  });

  async function refresh() {
    await client.invalidateQueries({ queryKey: key });
  }

  async function issue(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    const method = data.get("method") === "file" ? "file" : "dns";
    setBusy(true);
    setError(undefined);
    try {
      const body = await post(
        `/api/v1/workspaces/${workspaceId}/sites/${siteId}/domain-challenges`,
        {
          origin: data.get("origin"),
          method,
          password: passwordFrom(form, "issue-password"),
        },
      );
      setIssued({
        challengeId: String(body.challengeId),
        token: String(body.token),
        expiresAt: String(body.expiresAt),
        txtName: body.txtName == null ? null : String(body.txtName),
        fileUrl: body.fileUrl == null ? null : String(body.fileUrl),
        origin: String(body.origin),
        method,
      });
      form.reset();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }

  async function verify(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!issued) return;
    const form = event.currentTarget;
    setBusy(true);
    setError(undefined);
    try {
      await post(
        `/api/v1/workspaces/${workspaceId}/sites/${siteId}/domain-challenges/${issued.challengeId}/verify`,
        { password: passwordFrom(form, "verify-password") },
      );
      setIssued(null);
      form.reset();
      await refresh();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }

  async function revoke(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const data = new FormData(form);
    setBusy(true);
    setError(undefined);
    try {
      await post(
        `/api/v1/workspaces/${workspaceId}/sites/${siteId}/domain/revoke`,
        {
          origin: data.get("origin"),
          password: passwordFrom(form, "revoke-password"),
        },
      );
      form.reset();
      await refresh();
    } catch (cause) {
      setError(cause);
    } finally {
      setBusy(false);
    }
  }

  if (cloud.data?.mode !== "saas") return null;
  if (domain.isPending) return <p>{t("loading")}</p>;
  if (domain.isError) return <ErrorNotice error={domain.error} />;

  const state = domain.data;
  const origins = Array.isArray(state.origins) ? state.origins : [];
  const first = origins[0]?.origin ?? "";
  const canonical = origins.find((item) => item.verified_at)?.origin ?? first;
  const snippet = `<script src="${location.origin}/widget/loader.js" data-site="${state.public_key}" defer></script>`;

  return (
    <section className="page">
      <p>
        {state.status === "admitted"
          ? t("domainverified")
          : t("domainawaiting")}
      </p>
      <p>{t("domaininstructions")}</p>
      <ErrorNotice error={error} />
      <form key={first} onSubmit={issue}>
        <div>
          <label htmlFor={issueOriginId}>{t("origin")}</label>
          {origins.length > 0 ? (
            <select
              id={issueOriginId}
              name="origin"
              required
              defaultValue={first}
            >
              {origins.map((item) => (
                <option key={item.origin} value={item.origin}>
                  {item.origin}
                </option>
              ))}
            </select>
          ) : (
            <input
              id={issueOriginId}
              name="origin"
              type="url"
              required
              defaultValue={first}
            />
          )}
        </div>
        <label>
          {t("proofmethod")}
          <select name="method" defaultValue="dns">
            <option value="dns">{t("proofdns")}</option>
            <option value="file">{t("prooffile")}</option>
          </select>
        </label>
        <label>
          {t("issuedomainpassword")}
          <input
            name="issue-password"
            type="password"
            required
            autoComplete="current-password"
          />
        </label>
        <button type="submit" className="primary" disabled={busy}>
          {busy ? t("loading") : t("issuechallenge")}
        </button>
      </form>
      {issued ? (
        <article>
          {issued.txtName ? (
            <p>
              {t("txtname")}: <code>{issued.txtName}</code>
            </p>
          ) : null}
          {issued.fileUrl ? (
            <p>
              {t("fileurl")}: <code>{issued.fileUrl}</code>
            </p>
          ) : null}
          <label htmlFor={tokenFieldId}>{t("domaintoken")}</label>
          <textarea id={tokenFieldId} readOnly value={issued.token} rows={3} />
          <button
            type="button"
            onClick={() => {
              void navigator.clipboard.writeText(issued.token).then(() => {
                setCopied(true);
              });
            }}
          >
            {copied ? t("copied") : t("copy")}
          </button>
          <p>{t("domainexpires", { time: issued.expiresAt })}</p>
          <form onSubmit={verify}>
            <label>
              {t("verifydomainpassword")}
              <input
                name="verify-password"
                type="password"
                required
                autoComplete="current-password"
              />
            </label>
            <button type="submit" disabled={busy}>
              {busy ? t("loading") : t("verifydomain")}
            </button>
          </form>
        </article>
      ) : null}
      <form onSubmit={revoke}>
        <div>
          <label htmlFor={revokeOriginId}>{t("origin")}</label>
          {origins.length > 0 ? (
            <select
              id={revokeOriginId}
              name="origin"
              required
              defaultValue={canonical || first}
            >
              {origins.map((item) => (
                <option key={item.origin} value={item.origin}>
                  {item.origin}
                </option>
              ))}
            </select>
          ) : (
            <input id={revokeOriginId} name="origin" type="url" required />
          )}
        </div>
        <label>
          {t("revokedomainpassword")}
          <input
            name="revoke-password"
            type="password"
            required
            autoComplete="current-password"
          />
        </label>
        <button type="submit" disabled={busy}>
          {busy ? t("loading") : t("revokedomain")}
        </button>
      </form>
      <p>{t("install")}</p>
      <pre>
        <code>{snippet}</code>
      </pre>
      {canonical ? (
        <p>
          <a href={canonical} target="_blank" rel="noopener noreferrer">
            {t("openwebsite")}
          </a>{" "}
          <button
            type="button"
            onClick={() => {
              window.open(canonical, "_blank", "noopener,noreferrer");
            }}
          >
            {t("testwidget")}
          </button>
        </p>
      ) : null}
    </section>
  );
}
