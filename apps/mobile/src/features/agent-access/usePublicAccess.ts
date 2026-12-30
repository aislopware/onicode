import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@onicode/contracts/baseSchemas";

import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";

/** An environment's two public-access settings and Funnel's status. */
export function usePublicAccess(environmentId: EnvironmentId) {
  const settingsAtom = serverEnvironment.settingsValueAtom(environmentId);
  const webhooks = useAtomValue(
    settingsAtom,
    (settings) => settings?.publicWebhooksEnabled === true,
  );
  const agents = useAtomValue(settingsAtom, (settings) => settings?.publicAgentsEnabled === true);
  const status =
    useEnvironmentQuery(serverEnvironment.publicAccessStatus({ environmentId, input: {} })).data ??
    null;
  return { webhooks, agents, status };
}
