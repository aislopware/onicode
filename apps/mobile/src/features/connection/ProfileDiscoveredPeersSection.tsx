import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@onicode/client-runtime/errors";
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
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { connectProfileVoucher } from "../../connection/onboarding";
import { useEnvironments } from "../../state/environments";
import { profileSyncEnvironment, profileSyncMembersListAtom } from "../../state/profileSync";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import type { TailnetPairingPrefill } from "./TailnetDevicesSection";

/**
 * Surfaces active Profile Sync roster peers not yet saved in this mobile app so the user can
 * connect in one tap via a short-lived signed session voucher.
 */
export function ProfileDiscoveredPeersSection(props: {
  readonly busy: boolean;
  readonly onSigningIn: (signingIn: boolean) => void;
  readonly onSignedIn: () => void;
  readonly onError: (message: string) => void;
  readonly onNeedsPairing: (prefill: TailnetPairingPrefill) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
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
  const connectVoucher = useAtomCommand(connectProfileVoucher, { reportFailure: false });
  const [connectingMemberId, setConnectingMemberId] = useState<string | null>(null);

  const savedEnvironmentIds = new Set<EnvironmentId>(environments.map((env) => env.environmentId));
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

  const handleConnect = async (peer: DiscoveredProfilePeer) => {
    const gatewayEnvId = gatewayByMemberId.get(peer.memberId);
    if (!gatewayEnvId || props.busy || connectingMemberId !== null) return;
    setConnectingMemberId(peer.memberId);
    props.onSigningIn(true);
    const vouch = await vouchClientSession({
      environmentId: gatewayEnvId,
      input: { targetMemberId: peer.memberId },
    });
    if (vouch._tag !== "Success") {
      setConnectingMemberId(null);
      props.onSigningIn(false);
      if (!isAtomCommandInterrupted(vouch)) {
        props.onNeedsPairing({
          host: peer.preferredOrigin,
          notice: gt`Enter a pairing code from ${{ machine: peer.label }} to finish connecting.`,
        });
      }
      return;
    }

    const origins = vouch.value.targetOrigins.length > 0 ? vouch.value.targetOrigins : peer.origins;
    const connected = await connectVoucher({
      origins,
      voucher: vouch.value.voucher,
      signatureB64: vouch.value.signatureB64,
      expectedEnvironmentId: peer.environmentId,
    });
    setConnectingMemberId(null);
    props.onSigningIn(false);
    if (connected._tag === "Success") {
      props.onSignedIn();
      return;
    }
    if (!isAtomCommandInterrupted(connected)) {
      const cause = squashAtomCommandFailure(connected);
      const detail =
        cause instanceof Error
          ? (errorDisplayMessage(cause, messages) ?? cause.message)
          : gt`Could not connect automatically. Enter a pairing code for ${{ machine: peer.label }}.`;
      props.onError(detail);
      props.onNeedsPairing({
        host: peer.preferredOrigin,
        notice: detail,
      });
    }
  };

  return (
    <View collapsable={false} className="gap-2">
      <Text className="px-4 text-sm font-oni-medium text-foreground-muted">
        <T>Machines in your Sync Profile</T>
      </Text>
      <View
        collapsable={false}
        className="overflow-hidden rounded-[26px] border-continuous bg-grouped-card"
      >
        {discovered.map((peer, index) => (
          <View
            key={peer.environmentId}
            className={
              index > 0
                ? "flex-row items-center gap-3 border-t border-border-subtle px-4 py-3"
                : "flex-row items-center gap-3 px-4 py-3"
            }
          >
            <View className="min-w-0 flex-1 gap-0.5">
              <Text className="font-oni-medium text-base text-foreground" numberOfLines={1}>
                {peer.label}
              </Text>
              <Text className="text-xs text-foreground-muted" numberOfLines={1}>
                {peer.preferredOrigin}
              </Text>
            </View>
            <Button
              label={gt`Connect`}
              tone="primary"
              size="compact"
              disabled={props.busy || connectingMemberId !== null}
              loading={connectingMemberId === peer.memberId}
              onPress={() => void handleConnect(peer)}
            />
          </View>
        ))}
      </View>
    </View>
  );
}
