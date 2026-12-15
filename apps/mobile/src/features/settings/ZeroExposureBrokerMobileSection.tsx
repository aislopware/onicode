import { formatRemainingLeaseTtl } from "@onicode/client-runtime/secret-request";
import type {
  DeferredSecretRequestSummary,
  EnvironmentId,
  SecretBrokerGrantSummary,
  SecretBrokerStatusResult,
} from "@onicode/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
import { View } from "react-native";

import { StatusPill } from "../../components/StatusPill";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

export function ZeroExposureBrokerMobileSection({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const [status, setStatus] = useState<SecretBrokerStatusResult | null>(null);
  const [grants, setGrants] = useState<ReadonlyArray<SecretBrokerGrantSummary>>([]);
  const [deferred, setDeferred] = useState<ReadonlyArray<DeferredSecretRequestSummary>>([]);
  const [activePassId, setActivePassId] = useState<string | null>(null);
  const [loadedAtMs, setLoadedAtMs] = useState<number>(0);
  const [busy, setBusy] = useState(false);

  const loadStatus = useAtomCommand(serverEnvironment.secretBrokerStatus, {
    label: "mobile secret broker status",
    reportFailure: false,
    reportDefect: false,
  });
  const loadGrants = useAtomCommand(serverEnvironment.secretBrokerListGrants, {
    label: "mobile secret broker grants",
    reportFailure: false,
    reportDefect: false,
  });
  const loadDeferred = useAtomCommand(serverEnvironment.secretBrokerListDeferred, {
    label: "mobile secret broker deferred",
    reportFailure: false,
    reportDefect: false,
  });
  const revokeGrant = useAtomCommand(serverEnvironment.secretBrokerRevokeGrant, {
    label: "mobile revoke grant",
  });
  const revokeAll = useAtomCommand(serverEnvironment.secretBrokerRevokeAll, {
    label: "mobile revoke all grants",
  });
  const createOvernightPass = useAtomCommand(serverEnvironment.secretBrokerCreateOvernightPass, {
    label: "mobile create overnight pass",
  });
  const shredOvernightPass = useAtomCommand(serverEnvironment.secretBrokerShredOvernightPass, {
    label: "mobile shred overnight pass",
  });

  const fetchSnapshot = (targetEnvId: EnvironmentId) =>
    Promise.all([
      loadStatus({ environmentId: targetEnvId, input: {} }),
      loadDeferred({ environmentId: targetEnvId, input: {} }),
    ]).then(async ([statusRes, deferredRes]) => {
      if (statusRes._tag === "Success") {
        setStatus(statusRes.value);
        if (statusRes.value.available) {
          const grantsRes = await loadGrants({ environmentId: targetEnvId, input: {} });
          if (grantsRes._tag === "Success" && grantsRes.value.available !== false) {
            setGrants(grantsRes.value.grants);
          }
        } else {
          setGrants([]);
        }
      }
      if (deferredRes._tag === "Success") {
        setDeferred(deferredRes.value.items);
      }
      setLoadedAtMs(Date.now());
    });

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- loads live separate-UID broker status and active grants for mobile settings
  useEffect(() => {
    let active = true;
    void Promise.all([
      loadStatus({ environmentId, input: {} }),
      loadDeferred({ environmentId, input: {} }),
    ]).then(async ([statusRes, deferredRes]) => {
      if (!active) return;
      if (statusRes._tag === "Success") {
        setStatus(statusRes.value);
        if (statusRes.value.available) {
          const grantsRes = await loadGrants({ environmentId, input: {} });
          if (active && grantsRes._tag === "Success" && grantsRes.value.available !== false) {
            setGrants(grantsRes.value.grants);
          }
        } else {
          setGrants([]);
        }
      }
      if (active && deferredRes._tag === "Success") {
        setDeferred(deferredRes.value.items);
      }
      if (active) setLoadedAtMs(Date.now());
    });
    return () => {
      active = false;
    };
  }, [environmentId, loadDeferred, loadGrants, loadStatus]);

  return (
    <SettingsSection title={gt`Zero-Exposure Bitwarden Broker`}>
      <View className="gap-3 p-4">
        <View className="flex-row items-center justify-between gap-2">
          <Text className="font-oni-medium text-sm text-foreground">{gt`Broker daemon`}</Text>
          <StatusPill
            label={status?.available ? gt`Running` : gt`Offline`}
            pillClassName={status?.available ? "bg-status-success-bg" : "bg-status-warning-bg"}
            textClassName={status?.available ? "text-status-success" : "text-status-warning"}
            size="compact"
          />
        </View>
        <Text className="font-sans text-xs text-foreground-muted">
          {status?.available
            ? gt`Active grants: ${{ grants: status.activeLeaseCount }} · Approvers: ${{ approvers: status.approverCount }} · Audit log: ${{ audit: status.auditCount }}`
            : (status?.detail ??
              gt`Start _onicode-broker on your machine to enable Face ID zero-exposure leases.`)}
        </Text>

        {status?.available ? (
          <View className="flex-row flex-wrap gap-2">
            {activePassId !== null || status.overnightPassCount > 0 ? (
              <Button
                label={gt`Shred Overnight Pass`}
                tone="secondary"
                disabled={busy}
                onPress={() => {
                  setBusy(true);
                  const targetPassId = activePassId ?? status.overnightPassIds?.[0] ?? "*";
                  void shredOvernightPass({ environmentId, input: { passId: targetPassId } })
                    .then(() => setActivePassId(null))
                    .then(() => fetchSnapshot(environmentId))
                    .finally(() => setBusy(false));
                }}
              />
            ) : (
              <Button
                label={gt`8h Overnight Pass`}
                tone="secondary"
                disabled={busy}
                onPress={() => {
                  setBusy(true);
                  void createOvernightPass({
                    environmentId,
                    input: { maxSecs: 8 * 3600 },
                  })
                    .then((res) => {
                      if (res._tag === "Success") setActivePassId(res.value.passId);
                    })
                    .then(() => fetchSnapshot(environmentId))
                    .finally(() => setBusy(false));
                }}
              />
            )}
            <Button
              label={gt`Revoke All`}
              tone="danger"
              disabled={busy}
              onPress={() => {
                setBusy(true);
                void revokeAll({ environmentId, input: {} })
                  .then(() => setActivePassId(null))
                  .then(() => fetchSnapshot(environmentId))
                  .finally(() => setBusy(false));
              }}
            />
          </View>
        ) : null}

        {grants.map((grant) => (
          <View
            key={grant.grantId}
            className="flex-row items-center justify-between gap-2 rounded-xl border border-border bg-card p-3"
          >
            <View className="flex-1 gap-0.5">
              <Text className="font-oni-medium text-sm text-foreground">
                {grant.itemLabel} · {formatRemainingLeaseTtl(grant.expiresAt, loadedAtMs)}
              </Text>
              <Text className="font-mono text-xs text-foreground-muted">
                {grant.hosts.join(", ") || gt`sealed`}
              </Text>
            </View>
            <Button
              label={gt`Revoke`}
              tone="secondary"
              onPress={() => {
                setBusy(true);
                void revokeGrant({ environmentId, input: { grantId: grant.grantId } })
                  .then(() => fetchSnapshot(environmentId))
                  .finally(() => setBusy(false));
              }}
            />
          </View>
        ))}

        {deferred.length > 0 ? (
          <View className="gap-1.5 rounded-xl border border-border bg-card p-3">
            <Text className="font-oni-medium text-sm text-foreground">
              {gt`Morning Digest (${{ count: deferred.length }})`}
            </Text>
            {deferred.map((req) => (
              <Text key={req.requestId} className="font-sans text-xs text-foreground-muted">
                {req.label} · {req.tier === "tier_a" ? gt`Tier A` : gt`Tier B`} ·{" "}
                {req.targetHosts.join(", ") || gt`No hosts`}
              </Text>
            ))}
          </View>
        ) : null}
      </View>
    </SettingsSection>
  );
}
