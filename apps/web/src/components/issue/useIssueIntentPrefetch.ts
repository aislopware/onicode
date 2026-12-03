import { issueLinkWorkspace } from "@onicode/client-runtime/issue-links";
import type { IssueRef } from "@onicode/contracts";

import { useIntentTarget } from "~/hooks/useIntentTarget";
import { issueEnvironment } from "~/state/issues";
import { useEnvironmentQuery } from "~/state/query";

import type { IssueRowTarget } from "./IssueRow";

export function issuePanelReference(
  target: Omit<IssueRef, "host"> & {
    readonly host?: string | undefined;
    readonly url?: string | undefined;
  },
): IssueRef {
  const workspace = target.workspace ?? (target.url ? issueLinkWorkspace(target.url) : undefined);
  return {
    projectId: target.projectId,
    tracker: target.tracker,
    ...(target.host ? { host: target.host.toLowerCase() } : {}),
    scope: target.scope,
    key: target.key,
    ...(workspace === undefined ? {} : { workspace }),
  };
}

export function useIssueIntentPrefetch(isListed: (target: IssueRowTarget) => boolean) {
  const [target, setIntent] = useIntentTarget(isListed);
  useEnvironmentQuery(
    target === null
      ? null
      : issueEnvironment.detail({
          environmentId: target.environmentId,
          input: issuePanelReference(target),
        }),
  );
  return setIntent;
}
