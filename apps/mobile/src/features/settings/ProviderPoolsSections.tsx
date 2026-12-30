import { errorDisplayMessage } from "@onicode/client-runtime/errors";
import type { ProvidersEnvironment } from "@onicode/client-runtime/providers-matrix";
import { resolveMemberHealthStatus } from "@onicode/client-runtime/state/provider-pool-ui";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import type { EnvironmentId } from "@onicode/contracts/baseSchemas";
import type { ProviderPoolMemberTier } from "@onicode/contracts/providerPool";
import { resolveEffectiveProviderPools } from "@onicode/shared/providerPools";
import { useNavigation } from "@react-navigation/native";
import { part, plural, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { ProviderIcon } from "../../components/ProviderIcon";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { RowPressable } from "../../components/ui/RowPressable";
import { useNowMinuteMs } from "../../lib/clock";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

type EnvironmentServerConfig = NonNullable<ProvidersEnvironment["config"]>;

/** The account pools of each environment this device may manage. */
export function ProviderPoolsSections({
  environments,
}: {
  readonly environments: ReadonlyArray<ProvidersEnvironment>;
}) {
  const gt = useGT();
  return environments.map((environment) =>
    environment.config === null || !environment.canManage ? null : (
      <EnvironmentPoolsSection
        key={environment.environmentId}
        environment={environment}
        config={environment.config}
        title={
          environments.length === 1
            ? gt`Account pools`
            : gt`Account pools on ${{ environment: environment.label }}`
        }
      />
    ),
  );
}

function EnvironmentPoolsSection({
  environment,
  config,
  title,
}: {
  readonly environment: ProvidersEnvironment;
  readonly config: EnvironmentServerConfig;
  readonly title: string;
}) {
  const { providers } = environment;
  const gt = useGT();
  const navigation = useNavigation();
  const nowMs = useNowMinuteMs();
  const pools = resolveEffectiveProviderPools({
    settings: config.settings,
    providers,
  }).filter((pool) => pool.members.length >= 2 || !pool.isImplicit);
  const hasManagedClaude = providers.some(
    (provider) => provider.driver === "claudeAgent" && provider.managedPool !== undefined,
  );
  if (pools.length === 0 && !hasManagedClaude) return null;

  return (
    <SettingsSection title={title}>
      {pools.map((pool, index) => {
        // A paused account serves no thread, so its sign-in can wait.
        const hasAuthBroken = pool.members.some(
          (member) =>
            member.tier !== "paused" &&
            resolveMemberHealthStatus(member, nowMs).kind === "auth_broken",
        );
        const countText = gt`${plural(
          { count: pool.members.length },
          {
            one: part`${{ count: pool.members.length }} account`,
            other: part`${{ count: pool.members.length }} accounts`,
          },
        )}`;
        const inTier = (tier: ProviderPoolMemberTier) =>
          pool.members.filter((member) => member.tier === tier).length;
        const tiers = [
          inTier("burn_first") > 0 ? gt`${{ count: inTier("burn_first") }} Burn First` : null,
          inTier("balanced") > 0 ? gt`${{ count: inTier("balanced") }} Balanced` : null,
          inTier("reserve") > 0 ? gt`${{ count: inTier("reserve") }} Reserve` : null,
          inTier("paused") > 0 ? gt`${{ count: inTier("paused") }} Paused` : null,
        ].filter((tier) => tier !== null);
        const detail = hasAuthBroken
          ? gt`${{ count: countText }} · Sign-in expired`
          : tiers.join(" · ");
        return (
          <RowPressable
            key={pool.poolId}
            accessibilityRole="button"
            accessibilityLabel={gt`${{ pool: pool.label }}, ${{ detail }}`}
            onPress={() =>
              navigation.navigate("SettingsProviderPool", {
                environmentId: environment.environmentId,
                poolId: pool.poolId,
              })
            }
            className={
              index > 0 ? "border-t border-border-subtle bg-grouped-card" : "bg-grouped-card"
            }
          >
            <View className="min-h-[56px] flex-row items-center gap-3 px-4 py-3">
              <ProviderIcon provider={pool.driver} size={20} />
              <View className="min-w-0 flex-1 gap-0.5">
                <Text className="text-base font-oni-medium text-foreground" numberOfLines={1}>
                  {pool.label}
                </Text>
                <Text
                  className={
                    hasAuthBroken
                      ? "text-xs text-danger-foreground"
                      : "text-xs text-foreground-muted"
                  }
                  numberOfLines={1}
                >
                  {detail}
                </Text>
              </View>
              <SymbolView
                name="chevron.right"
                size={13}
                tintColorClassName="accent-foreground-tertiary"
              />
            </View>
          </RowPressable>
        );
      })}
      {hasManagedClaude ? (
        <SyncManagedClaudePoolsRow environmentId={environment.environmentId} />
      ) : null}
    </SettingsSection>
  );
}

function SyncManagedClaudePoolsRow({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const m = useMessages();
  const syncCommand = useAtomCommand(serverEnvironment.syncManagedClaudePools, {
    reportFailure: false,
    reportDefect: false,
  });
  const [syncing, setSyncing] = useState(false);
  const [note, setNote] = useState<string | null>(null);
  const sync = async () => {
    if (syncing) return;
    setSyncing(true);
    setNote(null);
    const result = await syncCommand({ environmentId, input: {} });
    setSyncing(false);
    if (result._tag === "Success") {
      const syncedPools = result.value.pools;
      const createdCount = syncedPools.filter((pool) => pool.created).length;
      const updatedCount = syncedPools.filter((pool) => pool.updated).length;
      setNote(
        createdCount > 0 || updatedCount > 0
          ? gt`${plural(
              { count: syncedPools.length },
              {
                one: part`Synced ${{ count: syncedPools.length }} pool (${{ created: createdCount }} added, ${{ updated: updatedCount }} updated).`,
                other: part`Synced ${{ count: syncedPools.length }} pools (${{ created: createdCount }} added, ${{ updated: updatedCount }} updated).`,
              },
            )}`
          : gt`${plural(
              { count: syncedPools.length },
              {
                one: part`${{ count: syncedPools.length }} pool is up to date.`,
                other: part`All ${{ count: syncedPools.length }} pools are up to date.`,
              },
            )}`,
      );
    } else if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setNote(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt`Could not sync Managed Claude pools.`,
      );
    }
  };
  return (
    <View className="border-t border-border-subtle">
      <ListActionRow
        label={syncing ? gt`Syncing Managed Claude pools…` : gt`Sync Managed Claude pools`}
        {...(note ? { description: note } : {})}
        loading={syncing}
        disabled={syncing}
        onPress={() => void sync()}
      />
    </View>
  );
}
