import { formatRemainingLeaseTtl } from "@onicode/client-runtime/secret-request";
import type { EnvironmentId, SecretBrokerGrantsListResult } from "@onicode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { KeyRoundIcon } from "~/icons";
import { AsyncResult, Atom } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { useEffect, useState } from "react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

const IDLE_GRANTS_ATOM = Atom.make<AsyncResult.AsyncResult<SecretBrokerGrantsListResult, unknown>>(
  AsyncResult.initial(),
);
const DENY_PERMISSION_ATOM = Atom.make(false);

/** Compact persistent grants strip above the composer when active zero-exposure leases exist. */
export function useActiveSecretGrantsBanner(input: {
  readonly environmentId: EnvironmentId | null;
  readonly secretBrokerEnabled: boolean;
}): ComposerBannerStackItem | null {
  const gt = useGT();
  const { environmentId, secretBrokerEnabled } = input;
  const canListGrants = useAtomValue(
    environmentId
      ? serverEnvironment.secretBrokerGrants.permissionAtom(environmentId)
      : DENY_PERMISSION_ATOM,
  );
  const grantsAtom: Atom.Atom<AsyncResult.AsyncResult<SecretBrokerGrantsListResult, unknown>> =
    environmentId && secretBrokerEnabled && canListGrants
      ? serverEnvironment.secretBrokerGrants({ environmentId, input: {} })
      : IDLE_GRANTS_ATOM;
  const grantsResult = useAtomValue(grantsAtom);
  const revokeGrant = useAtomCommand(serverEnvironment.secretBrokerRevokeGrant, {
    label: "composer revoke grant",
    reportFailure: false,
    reportDefect: false,
  });
  const hasGrants =
    Boolean(environmentId && secretBrokerEnabled) &&
    grantsResult._tag === "Success" &&
    grantsResult.value.grants.length > 0;
  const [nowMs, setNowMs] = useState(() => Date.now());
  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- ticks remaining lease TTL clock while active secret grants are shown
  useEffect(() => {
    if (!hasGrants) return;
    const immediate = window.setTimeout(() => setNowMs(Date.now()), 0);
    const interval = window.setInterval(() => setNowMs(Date.now()), 15_000);
    return () => {
      window.clearTimeout(immediate);
      window.clearInterval(interval);
    };
  }, [hasGrants]);

  if (!environmentId || !secretBrokerEnabled) return null;
  if (grantsResult._tag !== "Success") return null;
  const grants = grantsResult.value.grants;
  if (grants.length === 0) return null;
  const first = grants[0]!;
  const hostSummary = first.hosts.length > 0 ? first.hosts.join(", ") : gt`sealed`;
  const ttl = formatRemainingLeaseTtl(first.expiresAt, Math.max(nowMs, grantsResult.timestamp));

  return {
    id: `active-secret-grants:${environmentId}`,
    variant: "info",
    group: "attention",
    icon: <KeyRoundIcon className="size-3.5" aria-hidden />,
    title:
      grants.length === 1
        ? `${first.itemLabel} · ${hostSummary} · ${ttl}`
        : gt`${{ count: grants.length }} active secret grants · ${{ first: first.itemLabel }} (${{ ttl }})`,
    actions: (
      <Button
        size="xs"
        variant="ghost"
        onClick={async () => {
          await revokeGrant({
            environmentId,
            input: { grantId: first.grantId },
          });
        }}
      >
        <T>Revoke</T>
      </Button>
    ),
  };
}
