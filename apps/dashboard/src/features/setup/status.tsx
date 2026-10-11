import { useTranslation } from "react-i18next";
export type SetupStatusValue = {
  setup_expires_at: string | null;
  setup_token_expired: boolean;
  email_configured: boolean;
};
export function SetupStatus({ status }: { status: SetupStatusValue }) {
  const { t, i18n } = useTranslation();
  return (
    <div role="status" className="setup-status">
      <p>
        {status.setup_token_expired
          ? t("setupExpired")
          : t("setupExpires", {
              time: status.setup_expires_at
                ? new Date(status.setup_expires_at).toLocaleTimeString(
                    i18n.language,
                    { hour: "2-digit", minute: "2-digit" },
                  )
                : "",
            })}
      </p>
      {!status.email_configured && <p>{t("setupNoMail")}</p>}
    </div>
  );
}
