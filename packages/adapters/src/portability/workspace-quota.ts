import { SelfhostProtocolQuota } from "./selfhost-protocol-quota.js";
import type { PortabilityQuotaPort } from "../../../domain/src/ports/portability-quota.js";
/** Stored workspace mode and tenant scope are validated by transactional SQL. */
export function createPortabilityQuota(): PortabilityQuotaPort {
  return new SelfhostProtocolQuota();
}
