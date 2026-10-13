const PRIVACY_JOB_ERROR = /^PRIVACY_(JOURNAL|COVERAGE)_UNAVAILABLE$/;
const JOB_UUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const httpStatus = new WeakMap<object, number>();

export function isJobUuid(value: unknown): value is string {
  return typeof value === "string" && JOB_UUID.test(value);
}

export function httpStatusOf(body: unknown): number | undefined {
  return body !== null && typeof body === "object"
    ? httpStatus.get(body)
    : undefined;
}

export class ApiError extends Error {
  public jobId?: string;
  constructor(
    public code: string,
    public status: number,
    jobId?: string,
  ) {
    super(code);
    if (jobId !== undefined) this.jobId = jobId;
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
    const jobRaw = body?.error?.details?.job_id;
    const jobId =
      PRIVACY_JOB_ERROR.test(code) && isJobUuid(jobRaw) ? jobRaw : undefined;
    throw new ApiError(code, response.status, jobId);
  }
  if (body !== null && typeof body === "object")
    httpStatus.set(body, response.status);
  return body;
}
export const post = (path: string, body: unknown) =>
  api(path, { method: "POST", body: JSON.stringify(body) });
