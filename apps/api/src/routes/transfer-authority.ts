import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { DomainError } from "../../../../packages/contracts/src/common.js";
import {
  parseTransferSourceProof,
  type ProjectTransferReadAuthority,
} from "../../../../packages/adapters/src/portability/transfer/read-authority.js";
import type { TombstoneRecord } from "../../../../packages/domain/src/ports/tombstones.js";

const PROOF_PATH = "/api/v1/transfer-authority/proof";
const CURRENT_PATH = "/api/v1/transfer-authority/current";
const RECORDS_PATH = "/api/v1/transfer-authority/records";
const BODY_LIMIT = 16 * 1024;
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_TOTAL_BYTES = 10 * 1024 * 1024 * 1024;
const SAFE_CODE = /^[A-Z0-9_]{1,64}$/;

function stamp(reply: FastifyReply): void {
  reply.header("Cache-Control", "no-store");
  reply.header("Referrer-Policy", "no-referrer");
}

function sendSafe(reply: FastifyReply, error: unknown): void {
  stamp(reply);
  if (
    error instanceof DomainError &&
    Number.isInteger(error.status) &&
    error.status >= 400 &&
    error.status <= 599 &&
    typeof error.code === "string" &&
    SAFE_CODE.test(error.code)
  ) {
    reply.status(error.status).send({ code: error.code });
    return;
  }
  reply.status(503).send({ code: "TRANSFER_AUTHORITY_UNAVAILABLE" });
}

function bearer(request: FastifyRequest): string {
  const header = request.headers.authorization;
  if (typeof header !== "string" || !header.startsWith("Bearer ")) {
    throw new DomainError(401, "TRANSFER_CREDENTIAL_INVALID");
  }
  const credential = header.slice("Bearer ".length);
  if (credential.length === 0 || /\s/.test(credential)) {
    throw new DomainError(401, "TRANSFER_CREDENTIAL_INVALID");
  }
  return credential;
}

function routeError(
  error: unknown,
  _request: FastifyRequest,
  reply: FastifyReply,
): void {
  if (reply.sent) {
    reply.raw.destroy();
    return;
  }
  sendSafe(reply, error);
}

const routeOptions = {
  bodyLimit: BODY_LIMIT,
  errorHandler: routeError,
  onRequest(
    _request: FastifyRequest,
    reply: FastifyReply,
    done: (error?: Error) => void,
  ) {
    stamp(reply);
    done();
  },
};

export function registerTransferReadAuthority(
  app: FastifyInstance,
  service: ProjectTransferReadAuthority,
): void {
  app.get(PROOF_PATH, routeOptions, async (request, reply) => {
    stamp(reply);
    try {
      const proof = await service.proof(bearer(request));
      return reply.status(200).send(proof);
    } catch (error) {
      sendSafe(reply, error);
    }
  });

  app.post(CURRENT_PATH, routeOptions, async (request, reply) => {
    stamp(reply);
    try {
      await service.assertCurrent(bearer(request), request.body);
      return reply.status(204).send();
    } catch (error) {
      sendSafe(reply, error);
    }
  });

  app.post(RECORDS_PATH, routeOptions, async (request, reply) => {
    stamp(reply);
    const credential = bearer(request);
    const proof = parseTransferSourceProof(request.body);
    await service.assertCurrent(credential, request.body);
    const hash = createHash("sha256");
    let count = 0;
    let total = 0;
    const source = service.records(credential, request.body);
    const iterator = source[Symbol.asyncIterator]();
    const readable = Readable.from(
      (async function* () {
        try {
          const proofLine = Buffer.from(
            `${JSON.stringify({ kind: "proof", proof })}\n`,
            "utf8",
          );
          if (
            proofLine.length > MAX_LINE_BYTES ||
            proofLine.length > MAX_TOTAL_BYTES
          ) {
            throw new Error("TRANSFER_STREAM_LIMIT");
          }
          total += proofLine.length;
          yield proofLine;
          while (true) {
            const step = await iterator.next();
            if (step.done) break;
            const record = step.value as TombstoneRecord;
            const line = Buffer.from(
              `${JSON.stringify({ kind: "record", record })}\n`,
              "utf8",
            );
            const nextCount = count + 1;
            const nextTotal = total + line.length;
            if (
              line.length > MAX_LINE_BYTES ||
              nextTotal > MAX_TOTAL_BYTES ||
              !Number.isSafeInteger(nextCount)
            ) {
              throw new Error("TRANSFER_STREAM_LIMIT");
            }
            count = nextCount;
            total = nextTotal;
            hash.update(line);
            yield line;
          }
          const end = Buffer.from(
            `${JSON.stringify({ kind: "end", count, sha256: hash.digest("hex") })}\n`,
            "utf8",
          );
          if (
            end.length > MAX_LINE_BYTES ||
            total + end.length > MAX_TOTAL_BYTES
          ) {
            throw new Error("TRANSFER_STREAM_LIMIT");
          }
          yield end;
        } finally {
          await iterator.return?.();
        }
      })(),
    );
    const abort = () => {
      readable.destroy();
    };
    request.raw.once("aborted", abort);
    reply.raw.once("close", () => {
      if (!reply.raw.writableFinished) abort();
    });
    reply.status(200).type("application/x-ndjson; charset=utf-8");
    return reply.send(readable);
  });
}
