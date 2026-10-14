import { randomUUID } from "node:crypto";
import { withTransferTls } from "./transfer-tls.js";
import { withPublishedTransfer } from "./project-transfer-fixture.js";
import { ProjectTransferReadAuthority } from "../../../packages/adapters/src/portability/transfer/read-authority.js";
import { registerTransferReadAuthority } from "../../../apps/api/src/routes/transfer-authority.js";
import { SafeTransferHttps } from "../../../packages/adapters/src/portability/transfer/safe-https.js";
import { RemoteTransferEnrollmentService } from "../../../packages/adapters/src/portability/transfer/enrollment.js";
async function principal(f: any, actor = f.actor) {
  const sessionId = randomUUID(),
    factorId = randomUUID();
  await f.db.auth.query(
    'UPDATE "user" SET "twoFactorEnabled"=true WHERE id=$1',
    [actor.userId],
  );
  await f.db.auth.query(
    'INSERT INTO "twoFactor"(id,secret,"backupCodes","userId",verified)VALUES($1,$2,$3,$4,true)',
    [factorId, "fixture-transfer-factor", "[]", actor.userId],
  );
  await f.db.auth.query(
    `INSERT INTO session(id,"expiresAt",token,"userId")VALUES($1,now()+interval '1 hour',$2,$3)`,
    [sessionId, randomUUID(), actor.userId],
  );
  await f.db.auth.query(
    "INSERT INTO auth_factor_session_proofs(session_id,user_id,factor_id,factor_fingerprint)VALUES($1,$2,$3,encode(digest($4::text,'sha256'),'hex'))",
    [sessionId, actor.userId, factorId, "fixture-transfer-factor"],
  );
  return { userId: actor.userId, sessionId };
}
function scope(f: any) {
  return {
    workspaceId: f.actor.workspaceId,
    gateId: f.gateId,
    artifactId: f.artifactId,
    archiveObjectId: f.objectId,
    archiveHash: f.hash,
    targetWorkspaceId: f.targetWorkspaceId,
  };
}
function source(f: any) {
  return new ProjectTransferReadAuthority(
    f.db.jobs,
    f.db.auth,
    f.gates,
    f.journal,
    {
      originId: f.enrollment.originId,
      ledgerId: f.ledgerId,
      requiredFrom: f.enrollment.requiredFrom,
      gateLedgerId: f.enrollment.gateLedgerId,
      gateRequiredFrom: f.enrollment.gateRequiredFrom,
      hashingKey: f.db.config.hashingKey,
    },
  );
}
function _intent(f: any, w = f.actor.workspaceId) {
  return {
    version: 1 as const,
    id: randomUUID(),
    origin_id: f.enrollment.originId,
    workspace_id: w,
    requested_at: new Date().toISOString(),
    subject: { kind: "visitor" as const, visitor_id: randomUUID() },
    command_key_id: randomUUID(),
    deleted_command_hashes: [],
  };
}
export async function withEnrolledTransfer(fn: (f: any) => Promise<void>) {
  await withPublishedTransfer(async (f) => {
    await withTransferTls(async (tls) => {
      const owner = await principal(f),
        targetOwner = await principal(f, f.target),
        read = source(f);
      registerTransferReadAuthority(tls.app, read);
      await tls.app.listen({ host: "127.0.0.1", port: 0 });
      const https = new SafeTransferHttps({
        resolve: async () => [{ address: "8.8.8.8", family: 4 }],
        request: tls.request,
      });
      const service = new RemoteTransferEnrollmentService(
        f.db.pool,
        f.db.jobs,
        f.db.auth,
        { masterKey: f.db.config.hashingKey, https },
      );
      const issued = await read.issue(owner, scope(f));
      await fn({ ...f, tls, https, owner, targetOwner, read, service, issued });
    });
  });
}
