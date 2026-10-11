export function serializeRequest<
  T extends { id: string; method: string; url: string },
>(req: T) {
  return { id: req.id, method: req.method, url: req.url.split("?")[0]! };
}
