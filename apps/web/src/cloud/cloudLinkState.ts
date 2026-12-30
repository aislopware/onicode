import type { EnvironmentId } from "@onicode/contracts/baseSchemas";
import type { EnvironmentCloudLinkStateResult } from "@onicode/contracts/environmentHttp";

import { usePrimaryEnvironmentId } from "../state/environments";

/** Onicode ships without T3 Connect, so no environment has a cloud link. */
// oxlint-disable-next-line onicode/no-hookless-use-function -- keeps upstream's hook name so its callers stay unchanged
export function useCloudLinkState(environmentId: EnvironmentId | null): {
  readonly data: EnvironmentCloudLinkStateResult | null;
  readonly error: string | null;
  readonly isPending: boolean;
  readonly refresh: () => void;
  readonly target: { readonly environmentId: EnvironmentId } | null;
} {
  return {
    data: null,
    error: null,
    isPending: false,
    refresh: () => {},
    target: environmentId === null ? null : { environmentId },
  };
}

export function usePrimaryCloudLinkState() {
  return useCloudLinkState(usePrimaryEnvironmentId());
}
