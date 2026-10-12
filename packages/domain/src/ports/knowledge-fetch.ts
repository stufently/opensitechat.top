export interface KnowledgeFetchPort {
  fetch(
    url: string,
    allowedOrigins: readonly string[],
    signal?: AbortSignal,
  ): Promise<{ text: string; url: string }>;
}
export class KnowledgeFetchError extends Error {
  constructor(
    public code:
      | "INVALID_URL"
      | "FETCH_FAILED"
      | "TIMEOUT"
      | "BODY_LIMIT"
      | "CONTENT_TYPE"
      | "INVALID_CONTENT",
  ) {
    super(code);
  }
}

/** Canonical input binding shared by durable imports and the network boundary. */
export function normalizeKnowledgeUrl(
  raw: string,
  allowedOrigins: readonly string[],
): string {
  try {
    if (raw.length > 2048) throw new Error();
    const url = new URL(raw);
    if (
      url.protocol !== "https:" ||
      url.username ||
      url.password ||
      (url.port && url.port !== "443") ||
      !allowedOrigins.includes(url.origin)
    )
      throw new Error();
    url.hash = "";
    for (const key of [...url.searchParams.keys()])
      if (
        /^utm_/i.test(key) ||
        /^(fbclid|gclid|dclid|msclkid|mc_cid|mc_eid)$/i.test(key)
      )
        url.searchParams.delete(key);
    return url.href;
  } catch {
    throw new KnowledgeFetchError("INVALID_URL");
  }
}
