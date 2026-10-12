import { Type, type Static } from "@sinclair/typebox";
import { object, UUID } from "./common.js";
export const API_TOKEN_SCOPES = [
  "conversations:read",
  "conversations:write",
  "contacts:read",
  "contacts:write",
  "knowledge:read",
  "knowledge:write",
  "reports:read",
] as const;
export type APITokenScope = (typeof API_TOKEN_SCOPES)[number];
export const WEBHOOK_EVENT_TYPES = [
  "conversation.created",
  "message.created",
  "conversation.assigned",
  "conversation.resolved",
  "conversation.handoff",
] as const;
export type WebhookEventType = (typeof WEBHOOK_EVENT_TYPES)[number];
export const APITokenIssue = object({
  name: Type.String({ minLength: 1, maxLength: 120 }),
  scopes: Type.Array(Type.Union(API_TOKEN_SCOPES.map((s) => Type.Literal(s))), {
    minItems: 1,
    maxItems: 7,
    uniqueItems: true,
  }),
  expires_in_days: Type.Optional(Type.Integer({ minimum: 1, maximum: 365 })),
});
export const WebhookCreate = object({
  url: Type.String({ minLength: 1, maxLength: 2048 }),
  event_types: Type.Array(
    Type.Union(WEBHOOK_EVENT_TYPES.map((s) => Type.Literal(s))),
    { minItems: 1, maxItems: 5, uniqueItems: true },
  ),
  include_body: Type.Optional(Type.Boolean()),
});
export const WebhookUpdate = object({
  expected_version: Type.Integer({ minimum: 1 }),
  url: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
  event_types: Type.Optional(
    Type.Array(Type.Union(WEBHOOK_EVENT_TYPES.map((s) => Type.Literal(s))), {
      minItems: 1,
      maxItems: 5,
      uniqueItems: true,
    }),
  ),
  include_body: Type.Optional(Type.Boolean()),
  enabled: Type.Optional(Type.Boolean()),
});
export const WebhookVersion = object({
  expected_version: Type.Integer({ minimum: 1 }),
});
export const WebhookRetry = object({ idempotency_key: UUID });
export type WebhookInput = {
  url: string;
  event_types: WebhookEventType[];
  include_body?: boolean;
};
export type WebhookUpdateInput = {
  expected_version: number;
  url?: string;
  event_types?: WebhookEventType[];
  include_body?: boolean;
  enabled?: boolean;
};
export type WebhookEndpoint = {
  id: string;
  url: string;
  event_types: WebhookEventType[];
  include_body: boolean;
  enabled: boolean;
  version: number;
  created_at: string;
  rotated_at: string;
  previous_valid_until: string | null;
};
// Only fixed canonical codes are exported; arbitrary handoff text becomes OTHER.
export const WEBHOOK_HANDOFF_REASONS = [
  "VISITOR_REQUEST",
  "ACTIVATION_REQUIRED",
  "CLARIFICATION_LIMIT",
  "AI_CONTEXT_CHANGED",
  "AI_RATE_LIMIT",
  "AI_PROVIDER_UNAVAILABLE",
  "AI_PENDING_LIMIT",
  "AI_CALL_LIMIT",
  "NO_SOURCES",
  "PROVIDER_HANDOFF",
  "TIMEOUT",
  "ABORTED",
  "INPUT_LIMIT",
  "OUTPUT_LIMIT",
  "INVALID_OUTPUT",
  "TOOLS_ATTEMPTED",
  "AUTH_UNAVAILABLE",
  "PROVIDER_FAILED",
  "BUSY",
  "USAGE_BOUND_EXCEEDED",
  "CREDENTIAL_UNAVAILABLE",
  "OTHER",
] as const;
export type WebhookHandoffReason = (typeof WEBHOOK_HANDOFF_REASONS)[number];
const timestamp = Type.String({ format: "date-time", maxLength: 24 });
export const WebhookDataSchemas = {
  "conversation.created": object({
    conversation_id: UUID,
    site_id: UUID,
    created_at: timestamp,
  }),
  "message.created": object({
    conversation_id: UUID,
    message_id: UUID,
    sender_kind: Type.Union([
      Type.Literal("visitor"),
      Type.Literal("agent"),
      Type.Literal("ai"),
    ]),
    created_at: timestamp,
    body: Type.Optional(Type.String({ maxLength: 8000 })),
  }),
  "conversation.assigned": object({
    conversation_id: UUID,
    assignee_membership_id: Type.Union([UUID, Type.Null()]),
  }),
  "conversation.resolved": object({
    conversation_id: UUID,
    resolved_at: timestamp,
  }),
  "conversation.handoff": object({
    conversation_id: UUID,
    reason: Type.Union(
      WEBHOOK_HANDOFF_REASONS.map((reason) => Type.Literal(reason)),
    ),
  }),
} as const;
function eventSchema<T extends WebhookEventType>(type: T) {
  return object({
    event_id: UUID,
    type: Type.Literal(type),
    schema_version: Type.Literal(1),
    occurred_at: timestamp,
    data: WebhookDataSchemas[type],
  });
}
export const WebhookEnvelopeSchema = Type.Union([
  eventSchema("conversation.created"),
  eventSchema("message.created"),
  eventSchema("conversation.assigned"),
  eventSchema("conversation.resolved"),
  eventSchema("conversation.handoff"),
]);
export type WebhookEnvelope = Static<typeof WebhookEnvelopeSchema>;
