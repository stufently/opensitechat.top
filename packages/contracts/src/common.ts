import { Type } from "@sinclair/typebox";
export const UUID = Type.String({ format: "uuid" });
export const Name = Type.String({ minLength: 1, maxLength: 120 });
export const object = <T extends Record<string, any>>(properties: T) =>
  Type.Object(properties, { additionalProperties: false });
export class DomainError extends Error {
  constructor(
    public status: number,
    public code: string,
    public details?: Record<string, unknown>,
  ) {
    super(code);
  }
}
export type Member = {
  kind: "member";
  userId: string;
  membershipId: string;
  workspaceId: string;
  role: "owner" | "admin" | "agent";
};
export type Visitor = {
  kind: "visitor";
  workspaceId: string;
  siteId: string;
  visitorId: string;
  sessionId: string;
  identityVersion: number;
};
export type Actor = Member | Visitor;
export function requireRole(actor: Member, role: "admin" | "owner") {
  if (role === "owner" ? actor.role !== "owner" : actor.role === "agent")
    throw new DomainError(403, "FORBIDDEN");
}
