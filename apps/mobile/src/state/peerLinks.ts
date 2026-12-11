import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  linkableMachines,
  linkedEnvironmentNames,
  linkNamesQuery,
} from "@onicode/client-runtime/link-request";
import {
  createPeerLinkEnvironmentAtoms,
  linkThroughRoutes,
  offersLinkThrough,
} from "@onicode/client-runtime/state/peerLinks";
import {
  environmentAtomList,
  environmentIdsKey,
} from "@onicode/client-runtime/state/environment-atom-list";
import {
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
  type EnvironmentId,
  mcpClientScopes,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { useContext, useEffect, useEffectEvent, useMemo } from "react";

import { connectionAtomRuntime } from "../connection/runtime";
import { useNowMinuteMs } from "../lib/clock";
import { useEnvironments } from "./environments";
import {
  connectedEnvironmentIdsAtom,
  environmentIdentitiesAtom,
  environmentPresentations,
} from "./presentation";
import { useEnvironmentQuery } from "./query";
import { useEnvironmentsWithScope } from "./session";

export const peerLinkEnvironment = createPeerLinkEnvironmentAtoms(connectionAtomRuntime);

const idsOf = (key: string) => (key === "" ? [] : (key.split("\n") as EnvironmentId[]));

/** Each environment's link list, in the order of the keyed ids. */
const peerLinkListsAtom = environmentAtomList("peer-links:lists", (environmentId) =>
  peerLinkEnvironment.list({ environmentId, input: {} }),
);

const linkNamesQueryAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    linkNamesQuery(get(environmentPresentations.presentationAtom(environmentId))?.serverConfig),
  ).pipe(Atom.withLabel(`mobile-peer-links:query:${environmentId}`)),
);

const NO_LINK_NAMES_QUERY_ATOM = Atom.make<ReturnType<typeof linkNamesQuery>>("none").pipe(
  Atom.withLabel("mobile-peer-links:query:none"),
);
const EMPTY_IDENTITIES_ATOM = Atom.make<
  ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>
>([]).pipe(Atom.withLabel("mobile-peer-links:identities:empty"));
const EMPTY_CONNECTED_IDS_ATOM = Atom.make<ReadonlyArray<EnvironmentId>>([]).pipe(
  Atom.withLabel("mobile-peer-links:connected:empty"),
);
const EMPTY_LINKED_ENVIRONMENTS: ReadonlyMap<EnvironmentId, string> = new Map();

/**
 * The machines `environmentId` links to, by name, while it offers links, and none otherwise.
 * Its agents can read threads there, and so can a client allowed to read threads on it.
 * A `wanted` machine this app is not connected to and the names lack makes them reread.
 */
export function useLinkedEnvironments(
  environmentId: EnvironmentId | null,
  wanted: ReadonlyArray<EnvironmentId> = [],
): ReadonlyMap<EnvironmentId, string> {
  const query = useAtomValue(
    environmentId === null ? NO_LINK_NAMES_QUERY_ATOM : linkNamesQueryAtom(environmentId),
  );
  const offered = query !== "none";
  // Older servers answer only the full list, which asks every linked machine, so only names reread.
  const queried = query === "names" ? environmentId : null;
  const identities = useAtomValue(offered ? environmentIdentitiesAtom : EMPTY_IDENTITIES_ATOM);
  const names = useEnvironmentQuery(
    query === "names" && environmentId !== null
      ? peerLinkEnvironment.names({ environmentId, input: {} })
      : null,
  );
  const list = useEnvironmentQuery(
    query === "list" && environmentId !== null
      ? peerLinkEnvironment.list({ environmentId, input: {} })
      : null,
  );
  const wantedOthers =
    queried === null ? [] : [...new Set(wanted)].filter((id) => id !== queried).sort();
  // Select only the disconnected subset of `wanted` as a primitive so unrelated host churn does not re-render callers.
  const missingKey = useAtomValue(
    wantedOthers.length > 0 ? connectedEnvironmentIdsAtom : EMPTY_CONNECTED_IDS_ATOM,
    (connectedIds) =>
      wantedOthers.length === 0
        ? ""
        : wantedOthers.filter((id) => !connectedIds.includes(id)).join("\0"),
  );
  const refreshKey = queried === null || missingKey === "" ? "" : `${queried}\0${missingKey}`;
  const registry = useContext(RegistryContext);
  const refreshLacking = useEffectEvent(() => {
    if (queried === null || wantedOthers.length === 0) return;
    const connectedIds = registry.get(connectedEnvironmentIdsAtom);
    const missing = wantedOthers.filter((id) => !connectedIds.includes(id));
    if (missing.length > 0) peerLinkEnvironment.refreshNamesLacking(registry, queried, missing);
  });
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- links made outside this app are not pushed, so meeting an unknown machine asks the server again
  useEffect(() => {
    if (refreshKey !== "") refreshLacking();
  }, [refreshKey]);
  const linkRows =
    query === "names" ? names.data?.links : query === "list" ? list.data?.links : undefined;
  return useMemo(
    () =>
      offered && linkRows && linkRows.length > 0
        ? linkedEnvironmentNames({ links: linkRows, environments: identities })
        : EMPTY_LINKED_ENVIRONMENTS,
    [identities, linkRows, offered],
  );
}

/**
 * The user's other saved machines, then the unsaved ones in `through`, for picking one to link
 * `environmentId` to. Reads that environment's links only while `enabled`, since listing them
 * asks every linked machine whether it answers.
 */
export function useLinkableMachines(
  environmentId: EnvironmentId,
  enabled: boolean,
  through?: ReadonlyArray<{ readonly environmentId: EnvironmentId; readonly label: string }>,
) {
  const { environments } = useEnvironments();
  const links = useEnvironmentQuery(
    enabled ? peerLinkEnvironment.list({ environmentId, input: {} }) : null,
  );
  return linkableMachines({
    environments,
    threadEnvironmentId: environmentId,
    links: links.data?.links ?? [],
    ...(through === undefined ? {} : { through }),
  });
}

/**
 * The machines `sourceId` can link to through another environment's full-access link, by
 * environment id, preferring one whose session here may hand out `access`. Reads those environments' links only while `enabled`: listing them asks every
 * linked machine whether it answers.
 */
export function useLinkThroughRoutes(
  sourceId: EnvironmentId,
  enabled: boolean,
  access: AuthMcpClientAccess,
) {
  const { environments } = useEnvironments();
  const offering = environments.filter(
    (environment) =>
      enabled &&
      environment.environmentId !== sourceId &&
      environment.connection.phase === "connected" &&
      offersLinkThrough(environment.serverConfig),
  );
  const offeringKey = environmentIdsKey(offering.map((environment) => environment.environmentId));
  const scoped = idsOf(offeringKey).map((environmentId) => ({ environmentId }));
  const writable = useEnvironmentsWithScope(scoped, AuthAccessWriteScope);
  const pairScopes = useMemo(() => [AuthAccessWriteScope, ...mcpClientScopes(access)], [access]);
  const pairs = useEnvironmentsWithScope(scoped, pairScopes);
  const hosts = offering.filter((environment) => writable.has(environment.environmentId));
  const lists = useAtomValue(
    peerLinkListsAtom(environmentIdsKey(hosts.map((host) => host.environmentId))),
  );
  const nowMinuteMs = useNowMinuteMs();
  return linkThroughRoutes({
    sourceEnvironmentId: sourceId,
    hosts: hosts.map((host, index) => {
      const list = lists[index];
      return {
        environmentId: host.environmentId,
        config: host.serverConfig,
        links: list?._tag === "Success" ? list.value.links : [],
      };
    }),
    pairs,
    now: DateTime.makeUnsafe(nowMinuteMs),
  });
}
