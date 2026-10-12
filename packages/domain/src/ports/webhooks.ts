export type WebhookErrorCode =
  | "INVALID_DESTINATION"
  | "REJECTED"
  | "TIMEOUT"
  | "TRANSPORT_FAILURE"
  | "BODY_LIMIT";
export type WebhookResult =
  | { status: "sent" }
  | { status: "suppressed" }
  | { status: "permanent" | "retry" | "unknown"; code: WebhookErrorCode };
export interface WebhookPort {
  validate(url: string, signal?: AbortSignal): Promise<void>;
  post(input: {
    url: string;
    body: Buffer;
    headers: Readonly<Record<string, string>>;
    signal: AbortSignal;
    /** Mandatory fresh policy/fence check after final DNS preparation, before TCP/TLS. */
    preSend: () => Promise<boolean>;
  }): Promise<WebhookResult>;
}
