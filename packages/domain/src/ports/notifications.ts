export type NotificationChannel = "email" | "push" | "telegram";
export type NotificationEventType =
  | "message.created"
  | "conversation.handoff"
  | "conversation.assigned"
  | "sla.breached"
  | "sla.escalated";
export type NotificationErrorCode =
  | "UNAVAILABLE"
  | "TIMEOUT"
  | "REJECTED"
  | "INVALID_DESTINATION"
  | "TRANSPORT_FAILURE";
export type NotificationResult =
  | { status: "sent" }
  | {
      status: "transient" | "permanent" | "unknown";
      code: NotificationErrorCode;
    };
export type NotificationMetadata = {
  event_id: string;
  type: NotificationEventType;
  conversation_id: string;
  site_id: string;
  dashboard_url: string;
};
export type PushDestination = {
  endpoint: string;
  keys: { p256dh: string; auth: string };
};
export interface NotificationPort {
  readonly capabilities: { email: boolean; push: boolean; telegram?: boolean };
  allowsPushEndpoint(endpoint: string): boolean;
  email(
    input: NotificationMetadata & { destination: string },
    signal: AbortSignal,
  ): Promise<NotificationResult>;
  telegram?(
    input: Pick<NotificationMetadata, "event_id" | "type" | "dashboard_url"> & {
      destination: string;
      preSend: () => Promise<boolean>;
    },
    signal: AbortSignal,
  ): Promise<NotificationResult>;
  push(
    input: NotificationMetadata & { subscription: PushDestination },
    signal: AbortSignal,
  ): Promise<NotificationResult>;
}
