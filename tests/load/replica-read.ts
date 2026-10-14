// Model the readonly failover of a single gateway over the two isolated APIs.
// Application denials and malformed replies must never select another backend.
export async function replicaRead<T>(
  preferred: number,
  read: (replica: number) => Promise<T>,
) {
  try {
    return { value: await read(preferred), replica: preferred };
  } catch (error) {
    const failure = error as {
      status?: number;
      cause?: { code?: string };
    } | null;
    if (
      (failure?.status !== undefined && failure.status !== 0) ||
      !["ECONNREFUSED", "ECONNRESET", "UND_ERR_SOCKET"].includes(
        failure?.cause?.code ?? "",
      )
    )
      throw error;
    const replica = 1 - preferred;
    return { value: await read(replica), replica };
  }
}
