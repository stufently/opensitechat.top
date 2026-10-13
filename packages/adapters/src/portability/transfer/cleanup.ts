import type { Pool } from "pg";
import { DomainError } from "../../../../contracts/src/common.js";
import { withTenant } from "../../../../db/src/tenant-transaction.js";
import type { PrivacyService } from "../../../../domain/src/privacy/deletion.js";
import type { TransferPrincipal } from "./finalizer.js";
import { FreshTransferOwnerSessions } from "./owner-session.js";
export class ProjectTransferCleanup {
  private readonly owners: FreshTransferOwnerSessions;
  constructor(
    private readonly tenants: Pool,
    auth: Pool,
    private readonly privacy: PrivacyService,
  ) {
    this.owners = new FreshTransferOwnerSessions(auth);
  }
  erase(
    principal: TransferPrincipal,
    input: { workspaceId: string; gateId: string },
  ) {
    return this.owners.transferred(
      principal,
      input.workspaceId,
      async (owner) => {
        const result = await withTenant(this.tenants, input.workspaceId, (tx) =>
          tx.query("SELECT transfer_owner_metadata($1,$2,$3) AS value", [
            input.gateId,
            owner.membershipId,
            principal.userId,
          ]),
        );
        if (
          result.rows[0]?.value?.state !== "finalized" ||
          result.rows[0]?.value?.lifecycle !== "transferred"
        )
          throw new DomainError(409, "TRANSFER_NOT_FINALIZED");
        await owner.recheck();
        return this.privacy.requestTransferredWorkspaceDeletion(
          {
            kind: "member",
            workspaceId: input.workspaceId,
            membershipId: owner.membershipId,
            userId: principal.userId,
            role: "owner",
          },
          input.gateId,
        );
      },
    );
  }
}
