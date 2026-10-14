import type { Pool } from "pg";
import { DomainError } from "../../../packages/contracts/src/common.js";
import type { PrivacyService } from "../../../packages/domain/src/privacy/deletion.js";
import type {
  PortabilityService,
  PortabilityActor,
} from "../../../packages/adapters/src/portability/portability-service.js";
import type { RemoteTransferEnrollmentService } from "../../../packages/adapters/src/portability/transfer/enrollment.js";
import type {
  ProjectTransferGateService,
  TransferActor,
} from "../../../packages/adapters/src/portability/transfer/gate-service.js";
import type { ProjectTransferReadAuthority } from "../../../packages/adapters/src/portability/transfer/read-authority.js";
import { ProjectTransferCancellation } from "../../../packages/adapters/src/portability/transfer/cancellation.js";
import { ProjectTransferCleanup } from "../../../packages/adapters/src/portability/transfer/cleanup.js";
import { FreshTransferOwnerSessions } from "../../../packages/adapters/src/portability/transfer/owner-session.js";
import type { TransferPrincipal } from "../../../packages/adapters/src/portability/transfer/finalizer.js";
import type { PortabilityOperators } from "./portability-operators.js";

export type TransferArtifactScope = {
  workspaceId: string;
  gateId: string;
  artifactId: string;
  archiveObjectId: string;
  archiveHash: string;
  targetWorkspaceId: string;
};

export type TransferReplay = {
  cursor: string;
  digest: string;
};

export type PortabilityTransferDependencies = {
  tenants: Pool;
  jobs: Pool;
  auth: Pool;
  privacy: PrivacyService;
  gates?: ProjectTransferGateService;
  read?: ProjectTransferReadAuthority;
  enrollment: RemoteTransferEnrollmentService;
  service: PortabilityService;
  operators: PortabilityOperators;
};

function unavailable(): DomainError {
  return new DomainError(503, "TRANSFER_UNAVAILABLE");
}

export class PortabilityTransferActions {
  private readonly owners: FreshTransferOwnerSessions;

  constructor(private readonly deps: PortabilityTransferDependencies) {
    this.owners = new FreshTransferOwnerSessions(deps.auth);
  }

  prepare(
    principal: TransferPrincipal,
    workspaceId: string,
    input: { gateId: string; targetWorkspaceId: string },
  ) {
    return this.deps.operators.owned(() => {
      const gates = this.deps.gates;
      if (!gates) return Promise.reject(unavailable());
      return this.owners.active(principal, workspaceId, async (owner) => {
        await owner.recheck();
        const actor: TransferActor = {
          workspaceId,
          membershipId: owner.membershipId,
          userId: principal.userId,
        };
        return gates.prepare(actor, input);
      });
    });
  }

  export(
    principal: TransferPrincipal,
    workspaceId: string,
    input: { gateId: string },
    idempotencyKey: string,
  ) {
    return this.deps.operators.owned(() => {
      if (!this.deps.gates) return Promise.reject(unavailable());
      return this.owners.active(principal, workspaceId, async (owner) => {
        await owner.recheck();
        const actor: PortabilityActor = {
          workspaceId,
          membershipId: owner.membershipId,
          userId: principal.userId,
        };
        return this.deps.service.requestTransferExport(
          actor,
          input,
          idempotencyKey,
        );
      });
    });
  }

  cancel(principal: TransferPrincipal, workspaceId: string, gateId: string) {
    return this.deps.operators.owned(() => {
      const gates = this.deps.gates;
      if (!gates) return Promise.reject(unavailable());
      return new ProjectTransferCancellation(
        this.deps.tenants,
        this.deps.jobs,
        this.deps.auth,
        gates,
      ).cancel(principal, { workspaceId, gateId });
    });
  }

  issue(principal: TransferPrincipal, scope: TransferArtifactScope) {
    return this.deps.operators.owned(async () => {
      const read = this.deps.read;
      if (!read) throw unavailable();
      const issued = await read.issue(principal, scope);
      return { credential: issued.credential, expiresAt: issued.expiresAt };
    });
  }

  revoke(principal: TransferPrincipal, workspaceId: string, gateId: string) {
    return this.deps.operators.owned(async () => {
      const read = this.deps.read;
      if (!read) throw unavailable();
      await read.revoke(principal, { workspaceId, gateId });
      return { state: "revoked" as const };
    });
  }

  finalize(
    principal: TransferPrincipal,
    scope: TransferArtifactScope & { replayedThrough: TransferReplay },
  ) {
    return this.deps.operators.owned(async () => {
      const read = this.deps.read;
      if (!read) throw unavailable();
      await read.attestTargetImported(principal, scope);
      return {
        state: "finalized" as const,
        verification: "owner_attested_remote" as const,
      };
    });
  }

  cleanup(principal: TransferPrincipal, workspaceId: string, gateId: string) {
    return this.deps.operators.owned(() =>
      new ProjectTransferCleanup(
        this.deps.tenants,
        this.deps.auth,
        this.deps.privacy,
      ).erase(principal, { workspaceId, gateId }),
    );
  }

  enroll(
    principal: TransferPrincipal,
    input: {
      workspaceId: string;
      sourceUrl: string;
      credential: string;
      enrollmentId?: string;
    },
  ) {
    return this.deps.operators.owned(async () => {
      const enrolled = await this.deps.enrollment.enroll(principal, input);
      return { id: enrolled.id };
    });
  }

  remove(
    principal: TransferPrincipal,
    workspaceId: string,
    enrollmentId: string,
  ) {
    return this.deps.operators.owned(async () => {
      await this.deps.enrollment.remove(principal, {
        workspaceId,
        enrollmentId,
      });
      return { removed: true as const };
    });
  }
}
