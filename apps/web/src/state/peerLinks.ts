import { RegistryContext, useAtomValue } from "@effect/atom-react";
import {
  linkableMachines,
  linkedEnvironmentNames,
  linkNamesQuery,
  offersLinkedEnvironments,
} from "@onicode/client-runtime/link-request";
import { linkBackOffer, type LinkBackOffer } from "@onicode/client-runtime/link-batch";
import {
  createPeerLinkEnvironmentAtoms,
  linkThroughRoutes,
  offersLinkThrough,
} from "@onicode/client-runtime/state/peerLinks";
import {
  AuthAccessReadScope,
  AuthAccessWriteScope,
  type AuthMcpClientAccess,
  type EnvironmentId,
  mcpClientScopes,
} from "@onicode/contracts";
import * as DateTime from "effect/DateTime";
import { Atom } from "effect/reactivity";
import { useContext, useEffect } from "react";

import { useNowMinute } from "../hooks/useNowMinute";
import { connectionAtomRuntime } from "../connection/runtime";
import {
  environmentAtomList,
  environmentIdsKey,
} from "@onicode/client-runtime/state/environment-atom-list";
import { useEnvironmentIdentities, useEnvironments } from "./environments";
import { environmentPresentations } from "./presentation";
import { useEnvironmentQuery } from "./query";
import { useEnvironmentsWithScope } from "./session";

export const peerLinkEnvironment = createPeerLinkEnvironmentAtoms(connectionAtomRuntime);

/** Each environment's link list as the settings list loads it, in the order of the ids. */
export const peerLinkListsAtom = environmentAtomList("peer-links:lists", (environmentId) =>
  peerLinkEnvironment.list({ environmentId, input: {} }),
);

/** Whether `environmentId` offers links, so its threads may name another machine. */
export const offersLinkedEnvironmentsAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    offersLinkedEnvironments(get(environmentPresentations.serverConfigsAtom).get(environmentId)),
  ).pipe(Atom.withLabel(`peer-links:offered:${environmentId}`)),
);

const linkNamesQueryAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) =>
    linkNamesQuery(get(environmentPresentations.serverConfigsAtom).get(environmentId)),
  ).pipe(Atom.withLabel(`peer-links:names-query:${environmentId}`)),
);

const noLinkNamesQueryAtom = Atom.make(null).pipe(Atom.withLabel("peer-links:names-query:none"));

/**
 * The machines `environmentId` links to, by name, while it offers links, and none otherwise.
 * Its agents can read threads there, and so can a client allowed to read threads on it.
 * A `wanted` machine the names lack makes them reread.
 */
export function useLinkedEnvironments(
  environmentId: EnvironmentId | null,
  wanted?: EnvironmentId,
): ReadonlyMap<EnvironmentId, string> {
  const query = useAtomValue(
    environmentId === null ? noLinkNamesQueryAtom : linkNamesQueryAtom(environmentId),
  );
  const identities = useEnvironmentIdentities();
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
  const registry = useContext(RegistryContext);
  // Older servers answer only the full list, which asks every linked machine, so only names reread.
  const queried = query === "names" ? environmentId : null;
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- links made outside this client are not pushed, so meeting an unknown machine asks the server again
  useEffect(() => {
    if (queried === null || wanted === undefined) return;
    peerLinkEnvironment.refreshNamesLacking(registry, queried, [wanted]);
  }, [registry, queried, wanted]);
  return linkedEnvironmentNames({
    links:
      query === "names"
        ? (names.data?.links ?? [])
        : query === "list"
          ? (list.data?.links ?? [])
          : [],
    environments: identities,
  });
}

export function usePeerLinkHosts() {
  const { environments } = useEnvironments();
  const supported = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      offersLinkedEnvironments(environment.serverConfig),
  );
  const readable = useEnvironmentsWithScope(supported, AuthAccessReadScope);
  return supported.filter((environment) => readable.has(environment.environmentId));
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
  const writable = useEnvironmentsWithScope(environments, AuthAccessWriteScope);
  const pairs = useEnvironmentsWithScope(environments, [
    AuthAccessWriteScope,
    ...mcpClientScopes(access),
  ]);
  const nowMinute = useNowMinute(enabled);
  const hosts = environments.filter(
    (environment) =>
      enabled &&
      environment.environmentId !== sourceId &&
      environment.connection.phase === "connected" &&
      offersLinkThrough(environment.serverConfig) &&
      writable.has(environment.environmentId),
  );
  const lists = useAtomValue(
    peerLinkListsAtom(environmentIdsKey(hosts.map((host) => host.environmentId))),
  );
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
    now: DateTime.makeUnsafe(nowMinute),
  });
}

const NOT_OFFERED: LinkBackOffer = { kind: "hidden" };

/**
 * Whether linking `sourceId` to each of `targetIds` can also link that machine back, and the
 * source as the reverse link names it. Only machines that could link back are asked for their
 * links, and only while `enabled`: listing asks every machine they link to whether it answers.
 */
export function useLinkBackOffers(
  sourceId: EnvironmentId,
  targetIds: ReadonlyArray<EnvironmentId>,
  enabled: boolean,
) {
  const { environments } = useEnvironments();
  const writable = useEnvironmentsWithScope(environments, AuthAccessWriteScope);
  const source = linkableMachines({
    environments,
    threadEnvironmentId: null,
    links: [],
  }).find((machine) => machine.environmentId === sourceId);
  const wanted = new Set(targetIds);
  const targets = environments.filter((environment) => wanted.has(environment.environmentId));
  const listed = targets
    .filter(
      (target) =>
        enabled &&
        target.connection.phase === "connected" &&
        offersLinkedEnvironments(target.serverConfig) &&
        writable.has(target.environmentId),
    )
    .map((target) => target.environmentId);
  const lists = useAtomValue(peerLinkListsAtom(environmentIdsKey(listed)));
  const offers = new Map<EnvironmentId, LinkBackOffer>();
  for (const target of targets) {
    if (source === undefined) break;
    const list = lists[listed.indexOf(target.environmentId)];
    offers.set(
      target.environmentId,
      linkBackOffer({
        source: {
          environmentId: sourceId,
          connected: source.connected,
          writable: writable.has(sourceId),
          urls: source.urls,
        },
        target: {
          connected: target.connection.phase === "connected",
          offersLinks: offersLinkedEnvironments(target.serverConfig),
          writable: writable.has(target.environmentId),
          links: list?._tag === "Success" ? list.value.links : null,
        },
      }),
    );
  }
  return {
    source: source ?? null,
    offerFor: (targetId: EnvironmentId | null): LinkBackOffer =>
      (targetId === null ? undefined : offers.get(targetId)) ?? NOT_OFFERED,
  };
}
