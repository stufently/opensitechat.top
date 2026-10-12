import { useEffect, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import i18n from "./i18n.js";
import { api, post } from "./api.js";

i18n.addResourceBundle("en", "security", {
  title: "Account security",
  required: "Your SaaS role requires two-factor verification in this session.",
  code: "Authenticator code",
  backup: "Recovery code",
  useBackup: "Use a recovery code",
  useAuthenticator: "Use an authenticator",
  verify: "Verify",
  enable: "Set up two-factor authentication",
  password: "Current password",
  busy: "Please wait…",
  setup:
    "Add this account to your authenticator, save the recovery codes, then enter its six-digit code.",
  uri: "Authenticator setup URI",
  codes: "Recovery codes — save them now",
  dismiss: "Hide saved codes",
  verified: "This session is verified.",
  regenerate: "Replace recovery codes",
  disable: "Disable two-factor authentication",
  logout: "Sign out",
  error: "The request failed. Check your input and try again.",
});
i18n.addResourceBundle("ru", "security", {
  title: "Безопасность аккаунта",
  required: "Для вашей роли в SaaS нужен второй фактор в текущей сессии.",
  code: "Код из приложения",
  backup: "Код восстановления",
  useBackup: "Использовать код восстановления",
  useAuthenticator: "Использовать приложение",
  verify: "Проверить",
  enable: "Настроить двухфакторную защиту",
  password: "Текущий пароль",
  busy: "Подождите…",
  setup:
    "Добавьте аккаунт в приложение-аутентификатор, сохраните коды восстановления и введите шестизначный код.",
  uri: "URI для настройки приложения",
  codes: "Коды восстановления — сохраните их сейчас",
  dismiss: "Скрыть сохранённые коды",
  verified: "Текущая сессия подтверждена.",
  regenerate: "Заменить коды восстановления",
  disable: "Отключить двухфакторную защиту",
  logout: "Выйти",
  error: "Запрос не выполнен. Проверьте ввод и попробуйте ещё раз.",
});
export type AccountSecurity = {
  enabled: boolean;
  verified: boolean;
  session_verified: boolean;
  required: boolean;
};

export function FactorChallenge({
  onSuccess,
}: {
  onSuccess: () => Promise<void>;
}) {
  const { t } = useTranslation("security");
  const [backup, setBackup] = useState(false),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(false);
  async function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const code = String(new FormData(form).get("code") ?? "");
    form.reset();
    setBusy(true);
    setError(false);
    try {
      await post(
        `/api/auth/two-factor/${backup ? "verify-backup-code" : "verify-totp"}`,
        { code, trustDevice: false },
      );
      await onSuccess();
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  return (
    <form onSubmit={submit}>
      <label>
        {t(backup ? "backup" : "code")}
        <input
          key={String(backup)}
          name="code"
          required
          autoComplete="one-time-code"
          inputMode={backup ? "text" : "numeric"}
          pattern={backup ? undefined : "[0-9]{6}"}
          maxLength={backup ? 128 : 6}
        />
      </label>
      {error && <p role="alert">{t("error")}</p>}
      <button type="submit" className="primary" disabled={busy}>
        {t(busy ? "busy" : "verify")}
      </button>
      <button
        type="button"
        disabled={busy}
        onClick={() => {
          setBackup(!backup);
          setError(false);
        }}
      >
        {t(backup ? "useAuthenticator" : "useBackup")}
      </button>
    </form>
  );
}

export function SecurityPage({ forced = false }: { forced?: boolean }) {
  const { t } = useTranslation("security"),
    client = useQueryClient();
  const security = useQuery<AccountSecurity>({
    queryKey: ["account-security"],
    queryFn: () => api("/api/v1/account/security"),
    retry: false,
  });
  const [uri, setURI] = useState(""),
    [codes, setCodes] = useState<string[]>([]),
    [busy, setBusy] = useState(false),
    [error, setError] = useState(false);
  async function refresh() {
    setURI("");
    await client.invalidateQueries({ queryKey: ["account-security"] });
    await client.invalidateQueries({ queryKey: ["session"] });
  }
  async function manage(
    event: React.FormEvent<HTMLFormElement>,
    action: "enable" | "generate-backup-codes" | "disable",
  ) {
    event.preventDefault();
    const form = event.currentTarget,
      password = String(new FormData(form).get("password") ?? "");
    form.reset();
    setError(false);
    setBusy(true);
    setCodes([]);
    setURI("");
    try {
      const result = await post(`/api/auth/two-factor/${action}`, { password });
      if (action === "enable") {
        setURI(result.totpURI);
        setCodes(result.backupCodes);
      }
      if (action === "generate-backup-codes") setCodes(result.backupCodes);
      await client.invalidateQueries({ queryKey: ["account-security"] });
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }
  const state = security.data;
  const passwordForm = (
    action: "enable" | "generate-backup-codes" | "disable",
    label: string,
  ) => (
    <form onSubmit={(event) => manage(event, action)}>
      <label>
        {t("password")}
        <input
          name="password"
          type="password"
          required
          autoComplete="current-password"
          maxLength={128}
        />
      </label>
      <button type="submit" disabled={busy}>
        {t(busy ? "busy" : label)}
      </button>
    </form>
  );
  return (
    <main className={forced ? "auth" : "content"}>
      <h1>{t("title")}</h1>
      {state?.required && !state.session_verified && <p>{t("required")}</p>}
      {(error || security.isError) && <p role="alert">{t("error")}</p>}
      {state && !state.enabled && !uri && passwordForm("enable", "enable")}
      {uri && (
        <>
          <p>{t("setup")}</p>
          <label>
            {t("uri")}
            <input
              readOnly
              value={uri}
              onFocus={(event) => event.currentTarget.select()}
            />
          </label>
        </>
      )}
      {codes.length > 0 && (
        <section aria-label={t("codes")}>
          <h2>{t("codes")}</h2>
          <pre>{codes.join("\n")}</pre>
          <button type="button" onClick={() => setCodes([])}>
            {t("dismiss")}
          </button>
        </section>
      )}
      {state && !state.session_verified && (state.enabled || uri) && (
        <FactorChallenge onSuccess={refresh} />
      )}
      {state?.session_verified && (
        <>
          <p>{t("verified")}</p>
          {passwordForm("generate-backup-codes", "regenerate")}
          {!state.required && passwordForm("disable", "disable")}
        </>
      )}
      <button
        type="button"
        onClick={async () => {
          setURI("");
          setCodes([]);
          await post("/api/auth/sign-out", {});
          client.clear();
          location.assign("/");
        }}
      >
        {t("logout")}
      </button>
    </main>
  );
}

export function SecurityBoundary({ children }: { children: React.ReactNode }) {
  const client = useQueryClient();
  useEffect(() => {
    const required = () => {
      void client.invalidateQueries({ queryKey: ["account-security"] });
    };
    const expired = () => {
      void client.invalidateQueries({ queryKey: ["session"] });
    };
    window.addEventListener("osc:security-required", required);
    window.addEventListener("osc:session-expired", expired);
    return () => {
      window.removeEventListener("osc:security-required", required);
      window.removeEventListener("osc:session-expired", expired);
    };
  }, [client]);
  const security = useQuery<AccountSecurity>({
    queryKey: ["account-security"],
    queryFn: () => api("/api/v1/account/security"),
    retry: false,
  });
  if (security.isLoading) return <p>…</p>;
  if (
    security.isError ||
    (security.data?.required && !security.data.session_verified)
  )
    return <SecurityPage forced />;
  return children;
}
