export class ApiError extends Error {
  constructor(
    public code: string,
    public status: number,
  ) {
    super(code);
  }
}
export async function api<T = any>(
  path: string,
  options: RequestInit = {},
): Promise<T> {
  const response = await fetch(path, {
    ...options,
    credentials: "same-origin",
    headers: {
      ...(options.body !== undefined &&
      options.body !== null &&
      !(options.body instanceof FormData)
        ? { "Content-Type": "application/json" }
        : {}),
      ...options.headers,
    },
  });
  const body = response.status === 204 ? null : await response.json();
  if (!response.ok) {
    const code = body?.error?.code ?? body?.code ?? "REQUEST_FAILED";
    if (code === "TOTP_REQUIRED")
      window.dispatchEvent(new Event("osc:security-required"));
    if (code === "AUTH_REQUIRED")
      window.dispatchEvent(new Event("osc:session-expired"));
    throw new ApiError(code, response.status);
  }
  return body;
}
export const post = (path: string, body: unknown) =>
  api(path, { method: "POST", body: JSON.stringify(body) });
