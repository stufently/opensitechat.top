import { test, expect } from "vitest";
import { serializeRequest } from "../apps/api/src/plugins/logging.js";
test("request logging excludes query tokens, cookies, body and user-supplied headers", () => {
  const data = serializeRequest({
    id: "request-1",
    method: "POST",
    url: "/api/auth/verify-email?token=secret-token",
    headers: { authorization: "secret-key", cookie: "secret-cookie" },
    body: { password: "secret-password" },
  });
  expect(data).toEqual({
    id: "request-1",
    method: "POST",
    url: "/api/auth/verify-email",
  });
  expect(JSON.stringify(data)).not.toContain("secret");
});
