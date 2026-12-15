import { formatRemainingLeaseTtl } from "@onicode/client-runtime/secret-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import type {
  DeferredSecretRequestSummary,
  EnvironmentId,
  SecretBrokerApproverPairResult,
  SecretBrokerApproverProbeResult,
  SecretBrokerApproverSummary,
  SecretBrokerGrantSummary,
  SecretBrokerPairStartResult,
  SecretBrokerStatusResult,
} from "@onicode/contracts";
import {
  CopyIcon,
  KeyRoundIcon,
  LaptopIcon,
  LockIcon,
  QrCodeIcon,
  RefreshCwIcon,
  ShieldCheckIcon,
  SmartphoneIcon,
} from "~/icons";
import { useEffect, useState } from "react";
import { T, useGT, Var } from "gt-react";

import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { QRCodeSvg } from "../ui/qr-code";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { SettingsRow, SettingsSection } from "./settingsLayout";

function parseTwoFactorProvidersFromDetail(detail: string): ReadonlyArray<number> {
  const match = /\[two_factor_providers=\[([0-9,\s]+)\]\]/.exec(detail);
  if (!match?.[1]) return [];
  return match[1]
    .split(",")
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n));
}

function twoFactorProviderLabel(provider: number, gt: ReturnType<typeof useGT>): string {
  switch (provider) {
    case 0:
      return gt`Authenticator App (TOTP)`;
    case 1:
      return gt`Email Code`;
    case 2:
      return gt`Duo`;
    case 3:
      return gt`YubiKey OTP`;
    default:
      return gt`Provider ${{ provider }}`;
  }
}

function brokerModeBadgeLabel(
  status: SecretBrokerStatusResult | null,
  gt: ReturnType<typeof useGT>,
): string {
  if (!status?.available) return gt`Offline`;
  if (status.mode === "isolated") return gt`Running · Isolated UID`;
  if (status.mode === "managed") return gt`Running · Managed`;
  if (status.mode === "dev" || status.devMode) return gt`Running · Dev`;
  return gt`Running`;
}

export function ZeroExposureBrokerSection({
  environmentId,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const [status, setStatus] = useState<SecretBrokerStatusResult | null>(null);
  const [approverProbe, setApproverProbe] = useState<SecretBrokerApproverProbeResult | null>(null);
  const [approvers, setApprovers] = useState<ReadonlyArray<SecretBrokerApproverSummary>>([]);
  const [grants, setGrants] = useState<ReadonlyArray<SecretBrokerGrantSummary>>([]);
  const [deferred, setDeferred] = useState<ReadonlyArray<DeferredSecretRequestSummary>>([]);
  const [activePassId, setActivePassId] = useState<string | null>(null);
  const [loadedAtMs, setLoadedAtMs] = useState<number>(0);
  const [loading, setLoading] = useState(false);

  // Mobile QR pairing dialog state
  const [pairDialogOpen, setPairDialogOpen] = useState(false);
  const [pairSession, setPairSession] = useState<SecretBrokerPairStartResult | null>(null);
  const [sasInput, setSasInput] = useState("");
  const [pairBusy, setPairBusy] = useState(false);
  const [pairError, setPairError] = useState<string | null>(null);

  // Local macOS Touch ID pairing pending sudo confirmation (Isolated mode)
  const [pendingSudoPair, setPendingSudoPair] = useState<SecretBrokerApproverPairResult | null>(
    null,
  );

  // Bitwarden vault sync dialog state
  const [syncDialogOpen, setSyncDialogOpen] = useState(false);
  const [syncServerUrl, setSyncServerUrl] = useState("https://vault.bitwarden.com");
  const [syncEmail, setSyncEmail] = useState("");
  const [syncAuthKind, setSyncAuthKind] = useState<"password" | "api_key">("password");
  const [syncMasterPassword, setSyncMasterPassword] = useState("");
  const [syncClientId, setSyncClientId] = useState("");
  const [syncClientSecret, setSyncClientSecret] = useState("");
  const [syncTwoFactorProviders, setSyncTwoFactorProviders] = useState<ReadonlyArray<number>>([]);
  const [syncTwoFactorProvider, setSyncTwoFactorProvider] = useState<number>(0);
  const [syncTwoFactorToken, setSyncTwoFactorToken] = useState("");
  const [syncBusy, setSyncBusy] = useState(false);
  const [syncError, setSyncError] = useState<string | null>(null);

  const loadStatus = useAtomCommand(serverEnvironment.secretBrokerStatus, {
    label: "secret broker status",
    reportFailure: false,
    reportDefect: false,
  });
  const loadApproverProbe = useAtomCommand(serverEnvironment.secretBrokerApproverProbe, {
    label: "secret broker approver probe",
    reportFailure: false,
    reportDefect: false,
  });
  const loadApprovers = useAtomCommand(serverEnvironment.secretBrokerListApprovers, {
    label: "secret broker list approvers",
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
  const createSignedOvernightPass = useAtomCommand(
    serverEnvironment.secretBrokerApproverOvernightPass,
    { label: "create signed overnight pass" },
  );
  const shredOvernightPass = useAtomCommand(serverEnvironment.secretBrokerShredOvernightPass, {
    label: "shred overnight pass",
  });
  const startPair = useAtomCommand(serverEnvironment.secretBrokerPairStart, {
    label: "start broker pairing",
    reportFailure: false,
    reportDefect: false,
  });
  const confirmPair = useAtomCommand(serverEnvironment.secretBrokerPairConfirm, {
    label: "confirm broker pairing",
    reportFailure: false,
    reportDefect: false,
  });
  const approverPair = useAtomCommand(serverEnvironment.secretBrokerApproverPair, {
    label: "pair local touch id approver",
    reportFailure: false,
    reportDefect: false,
  });
  const approverSync = useAtomCommand(serverEnvironment.secretBrokerApproverSync, {
    label: "sync bitwarden vault via approver",
    reportFailure: false,
    reportDefect: false,
  });

  const fetchSnapshot = (targetEnvId: EnvironmentId) =>
    Promise.all([
      loadStatus({ environmentId: targetEnvId, input: {} }),
      loadDeferred({ environmentId: targetEnvId, input: {} }),
      loadApproverProbe({ environmentId: targetEnvId, input: {} }),
    ]).then(async ([statusRes, deferredRes, probeRes]) => {
      if (probeRes._tag === "Success") {
        setApproverProbe(probeRes.value);
        if (probeRes.value.serverUrl) {
          setSyncServerUrl(probeRes.value.serverUrl);
        }
      }
      if (statusRes._tag === "Success") {
        setStatus(statusRes.value);
        if (statusRes.value.available) {
          const [grantsRes, approversRes] = await Promise.all([
            loadGrants({ environmentId: targetEnvId, input: {} }),
            loadApprovers({ environmentId: targetEnvId, input: {} }),
          ]);
          if (grantsRes._tag === "Success") {
            setGrants(grantsRes.value.grants);
          }
          if (approversRes._tag === "Success") {
            setApprovers(approversRes.value.approvers);
          }
        } else {
          setGrants([]);
          setApprovers([]);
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

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- loads live zero-exposure broker status, approvers, and grants when environment changes
  useEffect(() => {
    let active = true;
    void Promise.all([
      loadStatus({ environmentId, input: {} }),
      loadDeferred({ environmentId, input: {} }),
      loadApproverProbe({ environmentId, input: {} }),
    ]).then(async ([statusRes, deferredRes, probeRes]) => {
      if (!active) return;
      if (probeRes._tag === "Success") {
        setApproverProbe(probeRes.value);
        if (probeRes.value.serverUrl) {
          setSyncServerUrl(probeRes.value.serverUrl);
        }
      }
      if (statusRes._tag === "Success") {
        setStatus(statusRes.value);
        if (statusRes.value.available) {
          const [grantsRes, approversRes] = await Promise.all([
            loadGrants({ environmentId, input: {} }),
            loadApprovers({ environmentId, input: {} }),
          ]);
          if (active && grantsRes._tag === "Success") {
            setGrants(grantsRes.value.grants);
          }
          if (active && approversRes._tag === "Success") {
            setApprovers(approversRes.value.approvers);
          }
        } else {
          setGrants([]);
          setApprovers([]);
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
  }, [environmentId, loadApproverProbe, loadApprovers, loadDeferred, loadGrants, loadStatus]);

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

  const localMacPaired =
    approverProbe?.available === true &&
    status?.brokerId !== undefined &&
    approverProbe.pinnedBrokerIds.some((id) => id.toLowerCase() === status.brokerId?.toLowerCase());

  const handleCreateOvernightPass = async () => {
    const res = localMacPaired
      ? await createSignedOvernightPass({ environmentId, input: { maxSecs: 8 * 3600 } })
      : await createOvernightPass({ environmentId, input: { maxSecs: 8 * 3600 } });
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

  const handlePairLocalMac = async () => {
    setPairBusy(true);
    setPendingSudoPair(null);
    const res = await approverPair({ environmentId, input: {} }).finally(() => setPairBusy(false));
    if (res._tag === "Success") {
      if (res.value.paired) {
        toastManager.add({
          type: "success",
          title: gt`Mac Touch ID approver paired`,
          description: gt`Verification code ${{ sas: res.value.pairingSas }}`,
        });
      } else if (res.value.requiresSudoConfirm) {
        setPendingSudoPair(res.value);
        toastManager.add({
          type: "info",
          title: gt`Confirm pairing in Terminal`,
          description: gt`Isolated mode requires root confirmation with SAS ${{ sas: res.value.pairingSas }}.`,
        });
      }
      await fetchSnapshot(environmentId);
    } else if (!isAtomCommandInterrupted(res)) {
      toastManager.add({
        type: "error",
        title: gt`Could not pair Mac approver`,
        description: String(squashAtomCommandFailure(res)),
      });
    }
  };

  const handleOpenPhonePairDialog = async () => {
    setPairDialogOpen(true);
    setPairError(null);
    setSasInput("");
    setPairSession(null);
    setPairBusy(true);
    const res = await startPair({ environmentId, input: {} }).finally(() => setPairBusy(false));
    if (res._tag === "Success") {
      setPairSession(res.value);
    } else if (!isAtomCommandInterrupted(res)) {
      setPairError(String(squashAtomCommandFailure(res)));
    }
  };

  const handleConfirmPhonePair = async () => {
    if (!pairSession || sasInput.trim().length === 0) return;
    setPairBusy(true);
    setPairError(null);
    const res = await confirmPair({
      environmentId,
      input: { pairingId: pairSession.pairingId, sas: sasInput.trim() },
    }).finally(() => setPairBusy(false));
    if (res._tag === "Success") {
      toastManager.add({
        type: "success",
        title: gt`Paired ${{ device: res.value.deviceLabel }}`,
      });
      setPairDialogOpen(false);
      await fetchSnapshot(environmentId);
    } else if (!isAtomCommandInterrupted(res)) {
      setPairError(String(squashAtomCommandFailure(res)));
    }
  };

  const handleSyncBitwarden = async () => {
    if (!syncServerUrl.trim() || !syncEmail.trim() || !syncMasterPassword) return;
    setSyncBusy(true);
    setSyncError(null);
    const auth =
      syncAuthKind === "api_key"
        ? {
            kind: "api_key" as const,
            email: syncEmail.trim(),
            clientId: syncClientId.trim(),
            clientSecret: syncClientSecret,
            masterPassword: syncMasterPassword,
          }
        : {
            kind: "password" as const,
            email: syncEmail.trim(),
            masterPassword: syncMasterPassword,
            ...(syncTwoFactorToken.trim().length > 0
              ? {
                  twoFactor: {
                    provider: syncTwoFactorProvider,
                    token: syncTwoFactorToken.trim(),
                  },
                }
              : {}),
          };

    const res = await approverSync({
      environmentId,
      input: {
        serverUrl: syncServerUrl.trim(),
        auth,
        publishToBroker: true,
      },
    }).finally(() => setSyncBusy(false));

    if (res._tag === "Success") {
      setSyncMasterPassword("");
      setSyncClientSecret("");
      setSyncTwoFactorToken("");
      setSyncTwoFactorProviders([]);
      setSyncDialogOpen(false);
      toastManager.add({
        type: "success",
        title: gt`Synced ${{ count: res.value.catalogItemCount }} Bitwarden items`,
        description: res.value.published
          ? gt`Signed catalog published to broker.`
          : gt`Vault scope synced locally to Onicode Approver.`,
      });
      await fetchSnapshot(environmentId);
    } else if (!isAtomCommandInterrupted(res)) {
      const detail = String(squashAtomCommandFailure(res));
      const providers = parseTwoFactorProvidersFromDetail(detail);
      if (providers.length > 0) {
        setSyncTwoFactorProviders(providers);
        setSyncTwoFactorProvider(providers[0] ?? 0);
        setSyncError(gt`Two-factor verification required. Enter your 2FA code below.`);
      } else {
        setSyncError(detail);
      }
    }
  };

  return (
    <SettingsSection
      id="zero-exposure-broker"
      title={gt`Bitwarden Zero-Exposure Broker`}
      description={gt`Hardware-approved Bitwarden secret leases held strictly in broker RAM. Vault keys and plaintext secrets never enter agent or model context.`}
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
          <span className="flex flex-wrap items-center gap-2">
            <ShieldCheckIcon className="size-4 text-icon-muted" aria-hidden />
            <T>Broker daemon</T>
            <Badge variant={status?.available ? "success" : "warning"}>
              {brokerModeBadgeLabel(status, gt)}
            </Badge>
            {status?.upgradeRecommended ? (
              <Badge variant="warning">{gt`Upgrade available`}</Badge>
            ) : null}
          </span>
        }
        description={
          status?.available ? (
            <div className="flex flex-col gap-1">
              <span>
                <T>
                  Paired approvers: <Var>{status.approverCount}</Var> · Active grants:{" "}
                  <Var>{status.activeLeaseCount}</Var> · Audit entries:{" "}
                  <Var>{status.auditCount}</Var>
                </T>
              </span>
              {status.mode === "managed" ? (
                <span className="text-xs text-muted-foreground">
                  <T>
                    Running out-of-the-box in Managed mode. For separate-UID OS isolation, run{" "}
                    <Var>
                      <code className="font-mono text-2xs">sudo onicode-broker install</code>
                    </Var>
                    .
                  </T>
                </span>
              ) : null}
            </div>
          ) : (
            (status?.detail ??
            gt`Broker daemon is offline. Check logs or install isolated mode with \`sudo onicode-broker install\`.`)
          )
        }
        control={
          !readOnly && status?.available ? (
            activePassId !== null || status.overnightPassCount > 0 ? (
              <Button size="xs" variant="outline" onClick={() => void handleShredOvernightPass()}>
                <T>Shred Overnight Pass</T>
              </Button>
            ) : localMacPaired || status.mode === "dev" ? (
              <Button size="xs" variant="outline" onClick={() => void handleCreateOvernightPass()}>
                <T>Create 8h Overnight Pass</T>
              </Button>
            ) : undefined
          ) : undefined
        }
      />

      {!readOnly && status?.available ? (
        <SettingsRow
          title={
            <span className="flex items-center gap-2">
              <LaptopIcon className="size-4 text-icon-muted" aria-hidden />
              <T>Hardware approvers & Bitwarden vault</T>
              {approverProbe?.hasSyncedScope ? (
                <Badge variant="success">
                  {gt`${{ count: approverProbe.scopeItemCount }} scoped items`}
                </Badge>
              ) : null}
            </span>
          }
          description={
            approverProbe?.available ? (
              <T>
                Local Touch ID approver ready
                <Var>{approverProbe.serverUrl ? ` · ${approverProbe.serverUrl}` : ""}</Var>. Pair
                this Mac or a phone to approve leases and sync Bitwarden without exposing vault keys
                to Onicode Server.
              </T>
            ) : (
              <T>
                Pair your iOS or Android device to approve zero-exposure Bitwarden leases with Face
                ID or Biometrics.
              </T>
            )
          }
          control={
            <div className="flex flex-wrap items-center justify-end gap-2">
              {approverProbe?.available && !localMacPaired ? (
                <Button
                  size="xs"
                  variant="outline"
                  disabled={pairBusy}
                  onClick={() => void handlePairLocalMac()}
                >
                  <LaptopIcon className="size-3" aria-hidden />
                  <T>Pair this Mac</T>
                </Button>
              ) : null}
              {approverProbe?.available ? (
                <Button
                  size="xs"
                  variant="outline"
                  onClick={() => {
                    setSyncError(null);
                    setSyncTwoFactorProviders([]);
                    setSyncDialogOpen(true);
                  }}
                >
                  <KeyRoundIcon className="size-3" aria-hidden />
                  <T>Sync Bitwarden</T>
                </Button>
              ) : null}
              <Button size="xs" variant="outline" onClick={() => void handleOpenPhonePairDialog()}>
                <QrCodeIcon className="size-3" aria-hidden />
                <T>Pair phone</T>
              </Button>
            </div>
          }
        />
      ) : null}

      {pendingSudoPair !== null ? (
        <SettingsRow
          title={
            <span className="flex items-center gap-2">
              <LockIcon className="size-3.5 text-warning" aria-hidden />
              <T>Confirm Isolated Broker pairing</T>
              <Badge variant="warning">{pendingSudoPair.pairingSas}</Badge>
            </span>
          }
          description={
            <code className="font-mono text-xs">
              {`sudo onicode-broker pair --confirm-pairing-id ${pendingSudoPair.pairingId} --sas ${pendingSudoPair.pairingSas}`}
            </code>
          }
          control={
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                void navigator.clipboard.writeText(
                  `sudo onicode-broker pair --confirm-pairing-id ${pendingSudoPair.pairingId} --sas ${pendingSudoPair.pairingSas}`,
                );
                toastManager.add({ type: "success", title: gt`Command copied` });
              }}
            >
              <CopyIcon className="size-3" aria-hidden />
              <T>Copy</T>
            </Button>
          }
        />
      ) : null}

      {approvers.map((appr) => (
        <SettingsRow
          key={appr.apprKeyIdB64}
          title={
            <span className="flex items-center gap-2">
              <SmartphoneIcon className="size-3.5 text-icon-muted" aria-hidden />
              <span>{appr.deviceLabel}</span>
              <Badge variant={appr.revoked ? "warning" : "outline"}>
                {appr.revoked ? gt`Revoked` : gt`Paired`}
              </Badge>
            </span>
          }
          description={
            <span className="font-mono text-xs">
              {appr.apprKeyIdB64.slice(0, 12)} · {gt`Counter ${{ count: appr.lastCounter }}`}
            </span>
          }
        />
      ))}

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

      <Dialog open={pairDialogOpen} onOpenChange={setPairDialogOpen}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Pair hardware approver</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Scan this QR code or paste the pairing URI in Onicode Mobile, then enter the 6-digit
                verification code shown on your phone.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-4">
              {pairSession ? (
                <>
                  <div className="flex justify-center rounded-xl border border-border bg-white p-4">
                    <QRCodeSvg
                      value={pairSession.uri}
                      size={180}
                      marginSize={2}
                      title={gt`Broker pairing QR code`}
                    />
                  </div>
                  <div className="flex items-center gap-2">
                    <Input readOnly value={pairSession.uri} />
                    <Button
                      type="button"
                      size="xs"
                      variant="outline"
                      onClick={() => {
                        void navigator.clipboard.writeText(pairSession.uri);
                        toastManager.add({ type: "success", title: gt`Pairing URI copied` });
                      }}
                    >
                      <CopyIcon className="size-3" aria-hidden />
                      <T>Copy</T>
                    </Button>
                  </div>
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="broker-pair-sas">
                      <T>6-digit verification code (SAS)</T>
                    </Label>
                    <Input
                      id="broker-pair-sas"
                      placeholder="123456"
                      value={sasInput}
                      onChange={(event) => setSasInput(event.currentTarget.value)}
                      disabled={pairBusy}
                    />
                  </div>
                </>
              ) : pairBusy ? (
                <div className="flex items-center justify-center py-8">
                  <Spinner className="size-5" />
                </div>
              ) : null}
              {pairError ? (
                <p role="alert" className="text-xs text-destructive">
                  {pairError}
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setPairDialogOpen(false)}
              disabled={pairBusy}
            >
              <T>Close</T>
            </Button>
            <Button
              type="button"
              disabled={pairBusy || !pairSession || sasInput.trim().length < 6}
              onClick={() => void handleConfirmPhonePair()}
            >
              <T>Confirm pairing</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>

      <Dialog open={syncDialogOpen} onOpenChange={setSyncDialogOpen}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Sync Bitwarden vault</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Credentials authenticate read-only inside Onicode Approver and are sealed to your
                Mac Keychain. Master password and vault keys never touch Onicode Server or agents.
              </T>
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            <div className="flex flex-col gap-3">
              <div className="flex flex-col gap-1">
                <Label htmlFor="bw-sync-server">
                  <T>Bitwarden server URL</T>
                </Label>
                <Input
                  id="bw-sync-server"
                  value={syncServerUrl}
                  onChange={(event) => setSyncServerUrl(event.currentTarget.value)}
                  placeholder="https://vault.bitwarden.com"
                  disabled={syncBusy}
                />
              </div>
              <div className="flex flex-col gap-1">
                <Label htmlFor="bw-sync-email">
                  <T>Email</T>
                </Label>
                <Input
                  id="bw-sync-email"
                  type="email"
                  value={syncEmail}
                  onChange={(event) => setSyncEmail(event.currentTarget.value)}
                  placeholder="you@example.com"
                  disabled={syncBusy}
                />
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant={syncAuthKind === "password" ? "secondary" : "outline"}
                  onClick={() => setSyncAuthKind("password")}
                  disabled={syncBusy}
                >
                  <T>Master Password</T>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant={syncAuthKind === "api_key" ? "secondary" : "outline"}
                  onClick={() => setSyncAuthKind("api_key")}
                  disabled={syncBusy}
                >
                  <T>API Key</T>
                </Button>
              </div>
              {syncAuthKind === "api_key" ? (
                <>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="bw-sync-client-id">
                      <T>Client ID</T>
                    </Label>
                    <Input
                      id="bw-sync-client-id"
                      value={syncClientId}
                      onChange={(event) => setSyncClientId(event.currentTarget.value)}
                      placeholder="user.xxxxxxxx-xxxx-..."
                      disabled={syncBusy}
                    />
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="bw-sync-client-secret">
                      <T>Client Secret</T>
                    </Label>
                    <Input
                      id="bw-sync-client-secret"
                      type="password"
                      value={syncClientSecret}
                      onChange={(event) => setSyncClientSecret(event.currentTarget.value)}
                      disabled={syncBusy}
                    />
                  </div>
                </>
              ) : null}
              <div className="flex flex-col gap-1">
                <Label htmlFor="bw-sync-password">
                  <T>Master Password</T>
                </Label>
                <Input
                  id="bw-sync-password"
                  type="password"
                  value={syncMasterPassword}
                  onChange={(event) => setSyncMasterPassword(event.currentTarget.value)}
                  disabled={syncBusy}
                />
              </div>
              {syncTwoFactorProviders.length > 0 ? (
                <div className="flex flex-col gap-2 rounded-lg border border-border bg-muted/30 p-3">
                  <div className="flex flex-wrap gap-1.5">
                    {syncTwoFactorProviders.map((provider) => (
                      <Button
                        key={provider}
                        type="button"
                        size="xs"
                        variant={syncTwoFactorProvider === provider ? "secondary" : "outline"}
                        onClick={() => setSyncTwoFactorProvider(provider)}
                      >
                        {twoFactorProviderLabel(provider, gt)}
                      </Button>
                    ))}
                  </div>
                  <div className="flex flex-col gap-1">
                    <Label htmlFor="bw-sync-2fa">
                      <T>Verification code</T>
                    </Label>
                    <Input
                      id="bw-sync-2fa"
                      value={syncTwoFactorToken}
                      onChange={(event) => setSyncTwoFactorToken(event.currentTarget.value)}
                      placeholder="123456"
                      disabled={syncBusy}
                    />
                  </div>
                </div>
              ) : null}
              {syncError ? (
                <p role="alert" className="text-xs text-destructive">
                  {syncError}
                </p>
              ) : null}
            </div>
          </DialogPanel>
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => setSyncDialogOpen(false)}
              disabled={syncBusy}
            >
              <T>Cancel</T>
            </Button>
            <Button
              type="button"
              disabled={
                syncBusy ||
                !syncServerUrl.trim() ||
                !syncEmail.trim() ||
                !syncMasterPassword ||
                (syncAuthKind === "api_key" && (!syncClientId.trim() || !syncClientSecret))
              }
              onClick={() => void handleSyncBitwarden()}
            >
              {syncBusy ? <Spinner className="size-3" /> : null}
              <T>Sync & Publish Catalog</T>
            </Button>
          </DialogFooter>
        </DialogPopup>
      </Dialog>
    </SettingsSection>
  );
}
