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
import * as Option from "effect/Option";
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
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { T, useGT, Var } from "gt-react";

import { serverEnvironment } from "../../state/server";
import { usePreparedConnection } from "../../state/session";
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
import { isLocalEnvironment } from "./providerSignInRouting";
import { isInsecureBitwardenTransportUrl } from "./brokerTransport";
import { SettingsRow, SettingsSection } from "./settingsLayout";

function extractTwoFactorProviders(failure: unknown, detail: string): ReadonlyArray<number> {
  if (
    typeof failure === "object" &&
    failure !== null &&
    "twoFactorProviders" in failure &&
    Array.isArray((failure as { readonly twoFactorProviders?: unknown }).twoFactorProviders)
  ) {
    const nums = (
      failure as { readonly twoFactorProviders: ReadonlyArray<unknown> }
    ).twoFactorProviders.filter((n): n is number => typeof n === "number" && Number.isFinite(n));
    if (nums.length > 0) return nums;
  }
  const match = /\[two_factor_providers=\[([0-9,\s]+)\]\]/.exec(detail);
  if (!match?.[1]) return [];
  return match[1]
    .split(",")
    .map((s) => Number.parseInt(s.trim(), 10))
    .filter((n) => Number.isFinite(n));
}

const CODE_ENTRY_TWO_FACTOR_PRIORITY = [0, 1, 3] as const;

function filterCodeEntryTwoFactorProviders(
  providers: ReadonlyArray<number>,
): ReadonlyArray<number> {
  return providers.filter((provider) =>
    (CODE_ENTRY_TWO_FACTOR_PRIORITY as ReadonlyArray<number>).includes(provider),
  );
}

function pickDefaultTwoFactorProvider(providers: ReadonlyArray<number>): number {
  for (const preferred of CODE_ENTRY_TWO_FACTOR_PRIORITY) {
    if (providers.includes(preferred)) return preferred;
  }
  return providers[0] ?? 0;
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
    case 7:
      return "WebAuthn";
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

export function ZeroExposureBrokerSection(props: {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
}) {
  return <ZeroExposureBrokerSectionInner key={props.environmentId} {...props} />;
}

function ZeroExposureBrokerSectionInner({
  environmentId,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const isLocalHost = isLocalEnvironment(environmentId);
  const prepared = usePreparedConnection(environmentId);
  const insecureTransport = Option.isSome(prepared)
    ? isInsecureBitwardenTransportUrl(prepared.value.httpBaseUrl, {
        isSshTunnel: prepared.value.target._tag === "SshConnectionTarget",
      })
    : !isLocalHost;
  const [status, setStatus] = useState<SecretBrokerStatusResult | null>(null);
  const [approverProbe, setApproverProbe] = useState<SecretBrokerApproverProbeResult | null>(null);
  const [approvers, setApprovers] = useState<ReadonlyArray<SecretBrokerApproverSummary>>([]);
  const [grants, setGrants] = useState<ReadonlyArray<SecretBrokerGrantSummary>>([]);
  const [deferred, setDeferred] = useState<ReadonlyArray<DeferredSecretRequestSummary>>([]);
  const [activePassId, setActivePassId] = useState<string | null>(null);
  const [loadedAtMs, setLoadedAtMs] = useState<number>(0);
  const [loading, setLoading] = useState(false);

  const snapshotSeqRef = useRef(0);
  const activeEnvRef = useRef<EnvironmentId>(environmentId);
  const syncServerUrlTouchedRef = useRef(false);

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

  const fetchSnapshot = (targetEnvId: EnvironmentId) => {
    const seq = ++snapshotSeqRef.current;
    const targetIsLocal = isLocalEnvironment(targetEnvId);
    return Promise.all([
      loadStatus({ environmentId: targetEnvId, input: {} }),
      loadDeferred({ environmentId: targetEnvId, input: {} }),
      targetIsLocal
        ? loadApproverProbe({ environmentId: targetEnvId, input: {} })
        : Promise.resolve(null),
    ]).then(async ([statusRes, deferredRes, probeRes]) => {
      if (snapshotSeqRef.current !== seq || activeEnvRef.current !== targetEnvId) return;
      if (probeRes !== null && probeRes._tag === "Success") {
        setApproverProbe(probeRes.value);
        if (probeRes.value.serverUrl && !syncServerUrlTouchedRef.current) {
          setSyncServerUrl(probeRes.value.serverUrl);
        }
      } else if (!targetIsLocal) {
        setApproverProbe(null);
      }
      if (statusRes._tag === "Success") {
        setStatus(statusRes.value);
        if (statusRes.value.available) {
          const [grantsRes, approversRes] = await Promise.all([
            loadGrants({ environmentId: targetEnvId, input: {} }),
            loadApprovers({ environmentId: targetEnvId, input: {} }),
          ]);
          if (snapshotSeqRef.current !== seq || activeEnvRef.current !== targetEnvId) return;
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
  };

  const handleRefresh = () => {
    setLoading(true);
    void fetchSnapshot(environmentId).finally(() => setLoading(false));
  };

  const loadInitialSnapshot = useEffectEvent((targetEnvId: EnvironmentId) => {
    void fetchSnapshot(targetEnvId);
  });

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- loads live zero-exposure broker status, approvers, and grants on mount (keyed by environmentId)
  useEffect(() => {
    activeEnvRef.current = environmentId;
    loadInitialSnapshot(environmentId);
  }, [environmentId]);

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

  // Require BOTH local pin AND active non-revoked broker registration so unconfirmed or revoked
  // local pins are never treated as paired.
  const localMacPaired =
    isLocalHost &&
    approverProbe?.available === true &&
    approverProbe.approverKeyIdB64 !== undefined &&
    status?.brokerId !== undefined &&
    approverProbe.pinnedBrokerIds.some(
      (id) => id.toLowerCase() === status.brokerId?.toLowerCase(),
    ) &&
    approvers.some((a) => !a.revoked && a.apprKeyIdB64 === approverProbe.approverKeyIdB64);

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
          ...(res.value.pairingSas
            ? { description: gt`Verification code ${{ sas: res.value.pairingSas }}` }
            : {}),
        });
      } else if (res.value.requiresSudoConfirm) {
        setPendingSudoPair(res.value);
        toastManager.add({
          type: "info",
          title: gt`Confirm pairing in Terminal`,
          description: gt`Run the command below with the 6-digit SAS shown in the Touch ID prompt.`,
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
      input: {
        pairingId: pairSession.pairingId,
        sas: sasInput.trim(),
        ...(isLocalHost && localMacPaired ? { authorizeLocal: true } : {}),
      },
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
    if (insecureTransport) {
      setSyncError(
        gt`Bitwarden vault sync requires localhost, HTTPS, Tailscale, or an SSH tunnel.`,
      );
      return;
    }
    if (!syncServerUrl.trim() || !syncMasterPassword) return;
    if (syncAuthKind === "password" && !syncEmail.trim()) return;
    if (syncAuthKind === "api_key" && (!syncClientId.trim() || !syncClientSecret.trim())) return;
    setSyncBusy(true);
    setSyncError(null);
    const auth =
      syncAuthKind === "api_key"
        ? {
            kind: "api_key" as const,
            clientId: syncClientId.trim(),
            clientSecret: syncClientSecret.trim(),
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
        publishToBroker: localMacPaired,
      },
    }).finally(() => setSyncBusy(false));

    if (res._tag === "Success") {
      syncServerUrlTouchedRef.current = false;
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
      const failure = squashAtomCommandFailure(res);
      const detail = String(failure);
      const providers = extractTwoFactorProviders(failure, detail);
      if (providers.length > 0) {
        const codeProviders = filterCodeEntryTwoFactorProviders(providers);
        if (codeProviders.length > 0) {
          setSyncTwoFactorProviders(codeProviders);
          setSyncTwoFactorProvider(pickDefaultTwoFactorProvider(codeProviders));
          setSyncError(gt`Two-factor verification required. Enter your 2FA code below.`);
        } else {
          const methods = providers.map((p) => twoFactorProviderLabel(p, gt)).join(", ");
          setSyncTwoFactorProviders([]);
          setSyncTwoFactorToken("");
          setSyncError(
            gt`This account only advertises interactive 2FA (${{ methods }}), which cannot be entered as a verification code. Use API Key sync or enable an Authenticator App, Email, or YubiKey OTP method.`,
          );
        }
      } else {
        setSyncError(detail);
      }
    }
  };

  const handleSyncAuthKindChange = (nextKind: "password" | "api_key") => {
    if (nextKind === syncAuthKind) return;
    setSyncAuthKind(nextKind);
    setSyncError(null);
    setSyncTwoFactorProviders([]);
    setSyncTwoFactorToken("");
    if (nextKind !== "api_key") {
      setSyncClientSecret("");
    }
  };

  const handleSyncDialogOpenChange = (open: boolean) => {
    setSyncDialogOpen(open);
    if (!open) {
      syncServerUrlTouchedRef.current = false;
      setSyncMasterPassword("");
      setSyncClientSecret("");
      setSyncTwoFactorToken("");
      setSyncTwoFactorProviders([]);
      setSyncError(null);
    }
  };

  const sudoConfirmCommand =
    pendingSudoPair === null
      ? ""
      : `sudo onicode-broker pair${
          pendingSudoPair.socketPath && status?.mode === "managed"
            ? ` --socket '${pendingSudoPair.socketPath.replaceAll("'", "'\\''")}'`
            : ""
        } --confirm-pairing-id ${pendingSudoPair.pairingId} --sas <SAS_FROM_TOUCH_ID>`;

  return (
    <SettingsSection
      id="zero-exposure-broker"
      title={gt`Zero-Exposure Bitwarden Broker`}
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
                      <code className="font-mono text-2xs">
                        sudo onicode-broker install --client-uid $(id -u)
                      </code>
                    </Var>
                    .
                  </T>
                </span>
              ) : null}
            </div>
          ) : status?.detail ? (
            status.detail
          ) : (
            <T>
              Broker daemon is offline. Check logs or install isolated mode with{" "}
              <Var>
                <code className="font-mono text-2xs">
                  sudo onicode-broker install --client-uid $(id -u)
                </code>
              </Var>
              .
            </T>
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
            isLocalHost && approverProbe?.available ? (
              <T>
                Local Touch ID approver ready
                <Var>{approverProbe.serverUrl ? ` · ${approverProbe.serverUrl}` : ""}</Var>. Pair
                this Mac or a phone to approve leases and sync Bitwarden with hardware biometrics.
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
              {isLocalHost && approverProbe?.available && !localMacPaired ? (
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
              {isLocalHost && approverProbe?.available ? (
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
              <T>Confirm Broker pairing in Terminal</T>
            </span>
          }
          description={
            <div className="flex flex-col gap-1">
              <span className="text-xs text-muted-foreground">
                <T>
                  Replace the placeholder with the 6-digit SAS code shown in your Touch ID prompt.
                </T>
              </span>
              <code className="font-mono text-xs">{sudoConfirmCommand}</code>
            </div>
          }
          control={
            <Button
              size="xs"
              variant="outline"
              onClick={() => {
                void navigator.clipboard.writeText(sudoConfirmCommand);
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
                      placeholder="123-456"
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

      <Dialog open={syncDialogOpen} onOpenChange={handleSyncDialogOpenChange}>
        <DialogPopup className="max-w-md">
          <DialogHeader>
            <DialogTitle>
              <T>Sync Bitwarden vault</T>
            </DialogTitle>
            <DialogDescription>
              <T>
                Credentials authenticate read-only through your local Onicode Approver and are
                sealed to your Mac Keychain. Vault keys and plaintext secrets are never stored by
                Onicode Server or exposed to agents.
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
                  onChange={(event) => {
                    syncServerUrlTouchedRef.current = true;
                    setSyncServerUrl(event.currentTarget.value);
                  }}
                  placeholder="https://vault.bitwarden.com"
                  disabled={syncBusy}
                />
              </div>
              <div className="flex items-center gap-2">
                <Button
                  type="button"
                  size="xs"
                  variant={syncAuthKind === "password" ? "secondary" : "outline"}
                  onClick={() => handleSyncAuthKindChange("password")}
                  disabled={syncBusy}
                >
                  <T>Master Password</T>
                </Button>
                <Button
                  type="button"
                  size="xs"
                  variant={syncAuthKind === "api_key" ? "secondary" : "outline"}
                  onClick={() => handleSyncAuthKindChange("api_key")}
                  disabled={syncBusy}
                >
                  <T>API Key</T>
                </Button>
              </div>
              {syncAuthKind === "password" ? (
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
              ) : null}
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
              {syncAuthKind === "password" && syncTwoFactorProviders.length > 0 ? (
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
              onClick={() => handleSyncDialogOpenChange(false)}
              disabled={syncBusy}
            >
              <T>Cancel</T>
            </Button>
            <Button
              type="button"
              disabled={
                insecureTransport ||
                syncBusy ||
                !syncServerUrl.trim() ||
                !syncMasterPassword ||
                (syncAuthKind === "password" && !syncEmail.trim()) ||
                (syncAuthKind === "api_key" && (!syncClientId.trim() || !syncClientSecret.trim()))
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
