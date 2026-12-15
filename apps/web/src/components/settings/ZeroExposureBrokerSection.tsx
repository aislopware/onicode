import { formatRemainingLeaseTtl } from "@onicode/client-runtime/secret-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import type {
  DeferredSecretRequestSummary,
  EnvironmentId,
  SecretBrokerGrantSummary,
  SecretBrokerStatusResult,
} from "@onicode/contracts";
import { KeyRoundIcon, LockIcon, RefreshCwIcon, ShieldCheckIcon } from "~/icons";
import { useEffect, useState } from "react";
import { T, useGT, Var } from "gt-react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

export function ZeroExposureBrokerSection({
  environmentId,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const [status, setStatus] = useState<SecretBrokerStatusResult | null>(null);
  const [grants, setGrants] = useState<ReadonlyArray<SecretBrokerGrantSummary>>([]);
  const [deferred, setDeferred] = useState<ReadonlyArray<DeferredSecretRequestSummary>>([]);
  const [activePassId, setActivePassId] = useState<string | null>(null);
  const [loadedAtMs, setLoadedAtMs] = useState<number>(0);
  const [loading, setLoading] = useState(false);

  const loadStatus = useAtomCommand(serverEnvironment.secretBrokerStatus, {
    label: "secret broker status",
    reportFailure: false,
    reportDefect: false,
  });
  const loadGrants = useAtomCommand(serverEnvironment.secretBrokerListGrants, {
    label: "secret broker list grants",
    reportFailure: false,
    reportDefect: false,
  });
  const loadDeferred = useAtomCommand(serverEnvironment.secretBrokerListDeferred, {
    label: "secret broker list deferred",
    reportFailure: false,
    reportDefect: false,
  });
  const revokeGrant = useAtomCommand(serverEnvironment.secretBrokerRevokeGrant, {
    label: "revoke secret grant",
  });
  const revokeAll = useAtomCommand(serverEnvironment.secretBrokerRevokeAll, {
    label: "revoke all secret grants",
  });
  const createOvernightPass = useAtomCommand(serverEnvironment.secretBrokerCreateOvernightPass, {
    label: "create overnight pass",
  });
  const shredOvernightPass = useAtomCommand(serverEnvironment.secretBrokerShredOvernightPass, {
    label: "shred overnight pass",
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

  const handleRefresh = () => {
    setLoading(true);
    void fetchSnapshot(environmentId).finally(() => setLoading(false));
  };

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- loads live separate-UID broker daemon status and active grants when environment changes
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

  const handleRevokeGrant = async (grantId: string) => {
    const res = await revokeGrant({ environmentId, input: { grantId } });
    if (res._tag === "Success") {
      toastManager.add({ type: "success", title: gt`Grant revoked` });
      await fetchSnapshot(environmentId);
    } else if (!isAtomCommandInterrupted(res)) {
      toastManager.add({
        type: "error",
        title: gt`Could not revoke grant`,
        description: String(squashAtomCommandFailure(res)),
      });
    }
  };

  const handleRevokeAll = async () => {
    const res = await revokeAll({ environmentId, input: {} });
    if (res._tag === "Success") {
      setActivePassId(null);
      toastManager.add({
        type: "success",
        title: gt`Revoked ${{ count: res.value.revoked }} active grants`,
      });
      await fetchSnapshot(environmentId);
    } else if (!isAtomCommandInterrupted(res)) {
      toastManager.add({
        type: "error",
        title: gt`Could not revoke grants`,
        description: String(squashAtomCommandFailure(res)),
      });
    }
  };

  const handleCreateOvernightPass = async () => {
    const res = await createOvernightPass({ environmentId, input: { maxSecs: 8 * 3600 } });
    if (res._tag === "Success") {
      setActivePassId(res.value.passId);
      toastManager.add({
        type: "success",
        title: gt`8h Overnight Pass created`,
      });
      await fetchSnapshot(environmentId);
    }
  };

  const handleShredOvernightPass = async () => {
    const targetPassId = activePassId ?? status?.overnightPassIds?.[0] ?? "*";
    const res = await shredOvernightPass({ environmentId, input: { passId: targetPassId } });
    if (res._tag === "Success") {
      setActivePassId(null);
      toastManager.add({
        type: "success",
        title: gt`Overnight Pass crypto-shredded`,
      });
      await fetchSnapshot(environmentId);
    }
  };

  return (
    <SettingsSection
      id="zero-exposure-broker"
      title={gt`Bitwarden Zero-Exposure Broker`}
      description={gt`Separate-UID broker holding hardware-approved Bitwarden leases in RAM. Secret values never enter agent or model context.`}
      headerAction={
        <div className="flex items-center gap-2">
          <Button size="xs" variant="outline" disabled={loading} onClick={handleRefresh}>
            {loading ? (
              <Spinner className="size-3" />
            ) : (
              <RefreshCwIcon className="size-3" aria-hidden />
            )}
            <T>Refresh</T>
          </Button>
          {!readOnly && status?.available ? (
            <Button size="xs" variant="destructive-outline" onClick={() => void handleRevokeAll()}>
              <T>Revoke all</T>
            </Button>
          ) : null}
        </div>
      }
    >
      <SettingsRow
        title={
          <span className="flex items-center gap-2">
            <ShieldCheckIcon className="size-4 text-icon-muted" aria-hidden />
            <T>Broker daemon</T>
            <Badge variant={status?.available ? "success" : "warning"}>
              {status?.available
                ? status.devMode
                  ? gt`Running (dev)`
                  : gt`Running (isolated UID)`
                : gt`Offline`}
            </Badge>
          </span>
        }
        description={
          status?.available ? (
            <T>
              Paired approvers: <Var>{status.approverCount}</Var> · Active grants:{" "}
              <Var>{status.activeLeaseCount}</Var> · Audit entries: <Var>{status.auditCount}</Var>
            </T>
          ) : (
            (status?.detail ??
            gt`Install with \`sudo onicode-broker install\` or start dev mode with \`onicode-broker serve --dev\`.`)
          )
        }
        control={
          !readOnly && status?.available ? (
            activePassId !== null || status.overnightPassCount > 0 ? (
              <Button size="xs" variant="outline" onClick={() => void handleShredOvernightPass()}>
                <T>Shred Overnight Pass</T>
              </Button>
            ) : (
              <Button size="xs" variant="outline" onClick={() => void handleCreateOvernightPass()}>
                <T>Create 8h Overnight Pass</T>
              </Button>
            )
          ) : undefined
        }
      />

      {grants.map((grant) => (
        <SettingsRow
          key={grant.grantId}
          title={
            <span className="flex items-center gap-2">
              <KeyRoundIcon className="size-3.5 text-icon-muted" aria-hidden />
              <span>{grant.itemLabel}</span>
              <Badge variant="outline">
                {formatRemainingLeaseTtl(grant.expiresAt, loadedAtMs)}
              </Badge>
              {grant.unattended ? <Badge variant="warning">{gt`Unattended`}</Badge> : null}
            </span>
          }
          description={
            <span className="font-mono text-xs">
              {grant.hosts.length > 0 ? grant.hosts.join(", ") : gt`No external hosts`} ·{" "}
              {gt`${{ used: grant.requestsUsed }}/${{ max: grant.maxRequests }} reqs`} ·{" "}
              {grant.fieldNames.join(", ")}
            </span>
          }
          control={
            !readOnly ? (
              <Button
                size="xs"
                variant="ghost"
                onClick={() => void handleRevokeGrant(grant.grantId)}
              >
                <T>Revoke</T>
              </Button>
            ) : undefined
          }
        />
      ))}

      {deferred.length > 0 ? (
        <SettingsRow
          title={
            <span className="flex items-center gap-2">
              <LockIcon className="size-3.5 text-icon-muted" aria-hidden />
              <T>Morning Digest</T>
              <Badge variant="warning">{deferred.length}</Badge>
            </span>
          }
          description={
            <div className="flex flex-col gap-1 pt-1">
              {deferred.map((item) => (
                <div key={item.requestId} className="text-xs text-muted-foreground">
                  <span className="font-medium text-foreground">{item.label}</span>{" "}
                  {item.tier === "tier_a"
                    ? gt`(Tier A · individual biometric required)`
                    : gt`(Tier B)`}{" "}
                  · {item.targetHosts.join(", ") || gt`No hosts`}
                </div>
              ))}
            </div>
          }
        />
      ) : null}
    </SettingsSection>
  );
}
