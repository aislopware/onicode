import { useAtomValue } from "@effect/atom-react";
import { environmentIdsKey } from "@onicode/client-runtime/state/environment-atom-list";
import {
  discoverUnaddedProfilePeers,
  type DiscoveredProfilePeer,
} from "@onicode/client-runtime/state/profileSyncHealth";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import {
  AuthAccessWriteScope,
  type EnvironmentId,
  type ProfileSyncMemberSummary,
} from "@onicode/contracts";
import { AsyncResult } from "effect/reactivity";
import { T, useGT } from "gt-react";
import { Link2Icon, ServerIcon } from "~/icons";
import { useState } from "react";

import { connectProfileVoucher as connectProfileVoucherAtom } from "../../connection/onboarding";
import { useEnvironments } from "../../state/environments";
import { profileSyncEnvironment, profileSyncMembersListAtom } from "../../state/profileSync";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

/**
 * Surfaces active Profile Sync roster peers that are not yet saved in this client's connection
 * catalog, enabling 1-click vouched connection without typing URLs or pairing codes.
 */
export function RosterDiscoveredPeersSection({
  onFallbackPair,
}: {
  readonly onFallbackPair?: (peer: DiscoveredProfilePeer) => void;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const connectedEnvs = environments.filter(
    (env) => env.connection.phase === "connected" && env.serverConfig !== null,
  );
  const connectedIds = connectedEnvs.map((env) => env.environmentId);
  const vouchPermittedIds = useEnvironmentsWithScope(connectedEnvs, AuthAccessWriteScope);
  const membersResults = useAtomValue(profileSyncMembersListAtom(environmentIdsKey(connectedIds)));
  const vouchClientSession = useAtomCommand(profileSyncEnvironment.vouchClientSession, {
    reportFailure: false,
  });
  const connectProfileVoucher = useAtomCommand(connectProfileVoucherAtom, {
    reportFailure: false,
  });
  const [connectingMemberId, setConnectingMemberId] = useState<string | null>(null);

  const savedEnvironmentIds = new Set<EnvironmentId>(environments.map((env) => env.environmentId));

  // Pair each discovered peer with a connected gateway holding `access:write` (required for vouching).
  const allMembers: Array<ProfileSyncMemberSummary> = [];
  const gatewayByMemberId = new Map<string, EnvironmentId>();
  for (let index = 0; index < connectedIds.length; index += 1) {
    const gatewayId = connectedIds[index]!;
    const result = membersResults[index];
    const list = result ? AsyncResult.getOrElse(result, () => null)?.members : undefined;
    if (!list) continue;
    const canVouch = vouchPermittedIds.has(gatewayId);
    for (const member of list) {
      allMembers.push(member);
      const existing = gatewayByMemberId.get(member.memberId);
      if (canVouch && (existing === undefined || !vouchPermittedIds.has(existing))) {
        gatewayByMemberId.set(member.memberId, gatewayId);
      } else if (existing === undefined) {
        gatewayByMemberId.set(member.memberId, gatewayId);
      }
    }
  }

  const discovered = discoverUnaddedProfilePeers({
    members: allMembers,
    savedEnvironmentIds,
  });

  if (discovered.length === 0) return null;

  const handleVouchedConnect = async (peer: DiscoveredProfilePeer) => {
    const gatewayEnvId = gatewayByMemberId.get(peer.memberId);
    if (!gatewayEnvId) return;
    setConnectingMemberId(peer.memberId);
    const vouch = await vouchClientSession({
      environmentId: gatewayEnvId,
      input: { targetMemberId: peer.memberId },
    });
    if (vouch._tag !== "Success") {
      setConnectingMemberId(null);
      if (!isAtomCommandInterrupted(vouch)) {
        toastManager.add({
          type: "error",
          title: gt`Could not vouch session for ${{ machine: peer.label }}`,
          description: gt`You can still pair this machine manually with a pairing code.`,
        });
        onFallbackPair?.(peer);
      }
      return;
    }

    const origins = vouch.value.targetOrigins.length > 0 ? vouch.value.targetOrigins : peer.origins;
    const connected = await connectProfileVoucher({
      origins,
      voucher: vouch.value.voucher,
      signatureB64: vouch.value.signatureB64,
      expectedEnvironmentId: peer.environmentId,
    });
    setConnectingMemberId(null);
    if (connected._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Connected to ${{ machine: peer.label }}`,
      });
    } else if (!isAtomCommandInterrupted(connected)) {
      const cause = squashAtomCommandFailure(connected);
      toastManager.add({
        type: "warning",
        title: gt`Could not auto-connect to ${{ machine: peer.label }}`,
        description:
          cause instanceof Error
            ? cause.message
            : gt`Enable automatic trust on that machine or pair with a code.`,
      });
      onFallbackPair?.(peer);
    }
  };

  return (
    <SettingsSection
      id="profile-discovered-peers"
      title={gt`Machines in your Sync Profile`}
      description={gt`Other active machines in your Sync Profile can be added to this app in one click.`}
    >
      {discovered.map((peer) => {
        const busy = connectingMemberId === peer.memberId;
        return (
          <SettingsRow
            key={peer.environmentId}
            title={
              <span className="flex flex-wrap items-center gap-1.5">
                <ServerIcon aria-hidden className="size-3.5 text-muted-foreground" />
                <span>{peer.label}</span>
                {peer.connected ? (
                  <Badge size="sm" variant="success">
                    <T>Online</T>
                  </Badge>
                ) : null}
                {peer.alwaysOn ? (
                  <Badge size="sm" variant="info">
                    <T>Always-on</T>
                  </Badge>
                ) : null}
              </span>
            }
            description={peer.preferredOrigin}
            control={
              <Button
                size="xs"
                variant="outline"
                disabled={connectingMemberId !== null}
                onClick={() => void handleVouchedConnect(peer)}
              >
                {busy ? <Spinner size="sm" /> : <Link2Icon aria-hidden className="size-3.5" />}
                <T>Connect</T>
              </Button>
            }
          />
        );
      })}
    </SettingsSection>
  );
}
