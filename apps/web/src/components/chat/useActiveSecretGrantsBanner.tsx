import { formatRemainingLeaseTtl } from "@onicode/client-runtime/secret-request";
import type { EnvironmentId, SecretBrokerGrantSummary } from "@onicode/contracts";
import { KeyRoundIcon } from "~/icons";
import { useEffect, useState } from "react";
import { T, useGT } from "gt-react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import type { ComposerBannerStackItem } from "./ComposerBannerStack";

/** Compact persistent grants strip above the composer when active zero-exposure leases exist. */
export function useActiveSecretGrantsBanner(input: {
  readonly environmentId: EnvironmentId | null;
  readonly secretBrokerEnabled: boolean;
}): ComposerBannerStackItem | null {
  const gt = useGT();
  const [grants, setGrants] = useState<ReadonlyArray<SecretBrokerGrantSummary>>([]);
  const [loadedAtMs, setLoadedAtMs] = useState<number>(0);
  const listGrants = useAtomCommand(serverEnvironment.secretBrokerListGrants, {
    label: "composer active grants",
    reportFailure: false,
    reportDefect: false,
  });
  const revokeGrant = useAtomCommand(serverEnvironment.secretBrokerRevokeGrant, {
    label: "composer revoke grant",
    reportFailure: false,
    reportDefect: false,
  });

  const { environmentId, secretBrokerEnabled } = input;

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- loads live active secret broker grants from separate-UID daemon for the composer strip
  useEffect(() => {
    if (!environmentId || !secretBrokerEnabled) return;
    let active = true;
    void listGrants({ environmentId, input: {} }).then((res) => {
      if (!active) return;
      if (res._tag === "Success") {
        setGrants(res.value.grants);
        setLoadedAtMs(Date.now());
      } else {
        setGrants([]);
      }
    });
    return () => {
      active = false;
    };
  }, [environmentId, listGrants, secretBrokerEnabled]);

  if (!environmentId || !secretBrokerEnabled || grants.length === 0) return null;
  const first = grants[0]!;
  const hostSummary = first.hosts.length > 0 ? first.hosts.join(", ") : gt`sealed`;
  const ttl = formatRemainingLeaseTtl(first.expiresAt, loadedAtMs);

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
          const res = await listGrants({ environmentId, input: {} });
          if (res._tag === "Success") {
            setGrants(res.value.grants);
            setLoadedAtMs(Date.now());
          }
        }}
      >
        <T>Revoke</T>
      </Button>
    ),
  };
}
