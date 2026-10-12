export type InvitationRule = {
  enabled: boolean;
  path_prefix: string;
  delay_seconds: number;
  text: string;
};
type Store = Pick<Storage, "getItem" | "setItem">;
export class InvitationSession {
  private shown = false;
  private dismissedUntil = 0;
  constructor(
    private key: string,
    private local?: Store,
    private session?: Store,
  ) {
    try {
      this.shown = session?.getItem(`${key}:shown`) === "1";
    } catch {}
    try {
      const value = Number(local?.getItem(`${key}:dismissed`));
      this.dismissedUntil = Number.isFinite(value) ? value : 0;
    } catch {}
  }
  mayShow(
    rule: InvitationRule | null | undefined,
    pathname: string | undefined,
    consent: boolean,
    elapsed: number,
    now: number,
  ) {
    return (
      !!rule?.enabled &&
      consent &&
      !this.shown &&
      now >= this.dismissedUntil &&
      typeof pathname === "string" &&
      pathname.startsWith(rule.path_prefix) &&
      elapsed >= rule.delay_seconds * 1000
    );
  }
  markShown() {
    this.shown = true;
    try {
      this.session?.setItem(`${this.key}:shown`, "1");
    } catch {}
  }
  dismiss(now: number) {
    this.markShown();
    this.dismissedUntil = now + 86400000;
    try {
      this.local?.setItem(`${this.key}:dismissed`, String(this.dismissedUntil));
    } catch {}
  }
}
