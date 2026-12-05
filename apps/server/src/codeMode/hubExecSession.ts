import { ProviderSessionId } from "@onicode/contracts";

const HUB_EXEC_SESSION_PREFIX = "hub-exec:";

/**
 * The provider session id an input-request card of a background script answers through. No provider
 * session has it: the Orchestrator and `RuntimeRequestService` route it to `HubApprovalRegistry`.
 */
export const hubExecSessionId = (execId: string): ProviderSessionId =>
  ProviderSessionId.make(`${HUB_EXEC_SESSION_PREFIX}${execId}`);

/** The exec a `hub-exec:` session id names; undefined for any other session id. */
export const hubExecIdOf = (providerSessionId: string): string | undefined =>
  providerSessionId.startsWith(HUB_EXEC_SESSION_PREFIX) &&
  providerSessionId.length > HUB_EXEC_SESSION_PREFIX.length
    ? providerSessionId.slice(HUB_EXEC_SESSION_PREFIX.length)
    : undefined;
