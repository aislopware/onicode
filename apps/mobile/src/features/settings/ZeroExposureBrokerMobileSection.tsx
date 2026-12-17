import { formatRemainingLeaseTtl } from "@onicode/client-runtime/secret-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import type {
  DeferredSecretRequestSummary,
  EnvironmentId,
  SecretBrokerApproverSummary,
  SecretBrokerGrantSummary,
  SecretBrokerStatusResult,
} from "@onicode/contracts";
import { useGT } from "gt-react-native";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import { View } from "react-native";

import {
  createBrokerOvernightPass,
  pairBroker,
  parseVaultNativeError,
  probeVaultState,
  resetApproverIdentity,
  signBrokerAdminAction,
  syncBitwardenVault,
  type VaultProbeState,
} from "../../../modules/oni-biometric-vault/src/index";
import { StatusPill } from "../../components/StatusPill";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";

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

function twoFactorLabel(provider: number, gt: ReturnType<typeof useGT>): string {
  switch (provider) {
    case 0:
      return "TOTP";
    case 1:
      return gt`Email`;
    case 2:
      return gt`Duo`;
    case 3:
      return "YubiKey";
    case 7:
      return "WebAuthn";
    default:
      return `#${provider}`;
  }
}

function extractPairingIdFromUri(rawUri: string): string | null {
  try {
    const parsed = new URL(rawUri.trim());
    const pid = parsed.searchParams.get("pid")?.trim();
    return pid && pid.length > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function ZeroExposureBrokerMobileSection(props: { readonly environmentId: EnvironmentId }) {
  return <ZeroExposureBrokerMobileSectionInner key={props.environmentId} {...props} />;
}

function ZeroExposureBrokerMobileSectionInner({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const [status, setStatus] = useState<SecretBrokerStatusResult | null>(null);
  const [approvers, setApprovers] = useState<ReadonlyArray<SecretBrokerApproverSummary>>([]);
  const [deviceProbe, setDeviceProbe] = useState<VaultProbeState | null>(null);
  const [grants, setGrants] = useState<ReadonlyArray<SecretBrokerGrantSummary>>([]);
  const [deferred, setDeferred] = useState<ReadonlyArray<DeferredSecretRequestSummary>>([]);
  const [activePassId, setActivePassId] = useState<string | null>(null);
  const [loadedAtMs, setLoadedAtMs] = useState(0);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Pairing state (supports pasting Desktop's pairing URI or starting a new session)
  const [pairUriInput, setPairUriInput] = useState("");
  const [pendingPair, setPendingPair] = useState<{
    readonly pairingId: string;
    readonly sas: string;
    readonly canConfirmInPhone: boolean;
  } | null>(null);

  // Bitwarden read-only sync state
  const [syncExpanded, setSyncExpanded] = useState(false);
  const [serverUrl, setServerUrl] = useState("https://vault.bitwarden.com");
  const [email, setEmail] = useState("");
  const [masterPassword, setMasterPassword] = useState("");
  const [twoFactorProviders, setTwoFactorProviders] = useState<ReadonlyArray<number>>([]);
  const [twoFactorProvider, setTwoFactorProvider] = useState(0);
  const [twoFactorToken, setTwoFactorToken] = useState("");

  const snapshotSeqRef = useRef(0);
  const activeEnvRef = useRef<EnvironmentId>(environmentId);
  const serverUrlTouchedRef = useRef(false);

  const loadStatus = useAtomCommand(serverEnvironment.secretBrokerStatus, {
    label: "mobile secret broker status",
    reportFailure: false,
    reportDefect: false,
  });
  const loadApprovers = useAtomCommand(serverEnvironment.secretBrokerListApprovers, {
    label: "mobile secret broker list approvers",
    reportFailure: false,
    reportDefect: false,
  });
  const loadGrants = useAtomCommand(serverEnvironment.secretBrokerListGrants, {
    label: "mobile secret broker list grants",
    reportFailure: false,
    reportDefect: false,
  });
  const loadDeferred = useAtomCommand(serverEnvironment.secretBrokerListDeferred, {
    label: "mobile secret broker list deferred",
    reportFailure: false,
    reportDefect: false,
  });
  const pairStart = useAtomCommand(serverEnvironment.secretBrokerPairStart, {
    label: "mobile secret broker pair start",
    reportFailure: false,
    reportDefect: false,
  });
  const pairSubmit = useAtomCommand(serverEnvironment.secretBrokerPairSubmit, {
    label: "mobile secret broker pair submit",
    reportFailure: false,
    reportDefect: false,
  });
  const pairConfirm = useAtomCommand(serverEnvironment.secretBrokerPairConfirm, {
    label: "mobile secret broker pair confirm",
    reportFailure: false,
    reportDefect: false,
  });
  const publishCatalog = useAtomCommand(serverEnvironment.secretBrokerPublishCatalog, {
    label: "mobile secret broker publish catalog",
    reportFailure: false,
    reportDefect: false,
  });
  const createSignedPass = useAtomCommand(serverEnvironment.secretBrokerCreateOvernightPassSigned, {
    label: "mobile secret broker signed overnight pass",
    reportFailure: false,
    reportDefect: false,
  });
  const adminActionSigned = useAtomCommand(serverEnvironment.secretBrokerAdminActionSigned, {
    label: "mobile secret broker signed admin action",
    reportFailure: false,
    reportDefect: false,
  });
  const revokeGrant = useAtomCommand(serverEnvironment.secretBrokerRevokeGrant, {
    label: "mobile secret broker revoke grant",
    reportFailure: false,
    reportDefect: false,
  });
  const revokeAll = useAtomCommand(serverEnvironment.secretBrokerRevokeAll, {
    label: "mobile secret broker revoke all",
    reportFailure: false,
    reportDefect: false,
  });
  const shredOvernightPass = useAtomCommand(serverEnvironment.secretBrokerShredOvernightPass, {
    label: "mobile secret broker shred overnight pass",
    reportFailure: false,
    reportDefect: false,
  });

  const fetchSnapshot = (targetEnvId: EnvironmentId) => {
    const seq = ++snapshotSeqRef.current;
    return Promise.all([
      loadStatus({ environmentId: targetEnvId, input: {} }),
      loadDeferred({ environmentId: targetEnvId, input: {} }),
      probeVaultState().catch(() => null),
    ]).then(async ([statusRes, deferredRes, probe]) => {
      if (snapshotSeqRef.current !== seq || activeEnvRef.current !== targetEnvId) return;
      setDeviceProbe(probe);
      if (probe?.serverUrl && !serverUrlTouchedRef.current) {
        setServerUrl(probe.serverUrl);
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

  const loadInitialSnapshot = useEffectEvent((targetEnvId: EnvironmentId) => {
    void fetchSnapshot(targetEnvId);
  });

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- loads live broker status, native biometric vault state, approvers, and grants on mount (keyed by environmentId)
  useEffect(() => {
    activeEnvRef.current = environmentId;
    loadInitialSnapshot(environmentId);
  }, [environmentId]);

  const isBrokerPinnedLocally =
    status?.brokerId !== undefined &&
    deviceProbe !== null &&
    deviceProbe.pinnedBrokers.some(
      (b) => b.brokerIdHex.toLowerCase() === status.brokerId?.toLowerCase(),
    );
  const isBrokerPairedAndEnrolled =
    isBrokerPinnedLocally &&
    deviceProbe?.approverKeyIdB64 !== null &&
    deviceProbe?.approverKeyIdB64 !== undefined &&
    approvers.some((a) => !a.revoked && a.apprKeyIdB64 === deviceProbe.approverKeyIdB64);

  const handlePairThisPhone = async () => {
    setBusy(true);
    setErrorMessage(null);
    setFeedback(null);

    const pastedUri = pairUriInput.trim();
    let pairingUri: string;
    let pairingId: string;
    let startedFromDesktop = false;

    if (pastedUri.length > 0) {
      const parsedPid = extractPairingIdFromUri(pastedUri);
      if (!parsedPid) {
        setErrorMessage(gt`Pairing URI is missing a session id. Copy the full URI from Desktop.`);
        setBusy(false);
        return;
      }
      pairingUri = pastedUri;
      pairingId = parsedPid;
      startedFromDesktop = true;
    } else {
      const startRes = await pairStart({ environmentId, input: {} });
      if (startRes._tag !== "Success") {
        if (!isAtomCommandInterrupted(startRes)) {
          setErrorMessage(String(squashAtomCommandFailure(startRes)));
        }
        setBusy(false);
        return;
      }
      pairingUri = startRes.value.uri;
      pairingId = startRes.value.pairingId;
    }

    const nativePair = await pairBroker({
      uri: pairingUri,
      deviceLabel: "Onicode Mobile",
    }).catch((err: unknown) => {
      setErrorMessage(parseVaultNativeError(err).message);
      return null;
    });
    if (nativePair === null) {
      setBusy(false);
      return;
    }
    const submitRes = await pairSubmit({
      environmentId,
      input: {
        pairingId,
        signedRegistrationB64: nativePair.signedRegistrationB64,
      },
    });
    if (submitRes._tag !== "Success") {
      if (!isAtomCommandInterrupted(submitRes)) {
        setErrorMessage(String(squashAtomCommandFailure(submitRes)));
      }
      setBusy(false);
      return;
    }
    setPairUriInput("");
    // SECURITY INVARIANT: In Isolated mode, when started from Desktop, or when another approver
    // is already enrolled, the user MUST read the 6-digit SAS off this phone and enter it on
    // Desktop or `sudo onicode-broker pair` so a human compares both endpoints out-of-band.
    const canConfirmInPhone =
      !startedFromDesktop && status?.mode === "managed" && (status.approverCount ?? 0) === 0;
    setPendingPair({ pairingId, sas: nativePair.pairingSas, canConfirmInPhone });
    setFeedback(
      canConfirmInPhone
        ? gt`Registration signed. Confirm 6-digit code ${{ sas: nativePair.pairingSas }} below.`
        : gt`Registration signed. Enter 6-digit code ${{ sas: nativePair.pairingSas }} on Desktop or in Terminal to finish pairing.`,
    );
    setBusy(false);
  };

  const handleConfirmPendingPair = async () => {
    if (!pendingPair || !pendingPair.canConfirmInPhone) return;
    setBusy(true);
    setErrorMessage(null);
    const res = await pairConfirm({
      environmentId,
      input: { pairingId: pendingPair.pairingId, sas: pendingPair.sas },
    });
    if (res._tag === "Success") {
      setPendingPair(null);
      setFeedback(gt`This phone is now paired with the broker.`);
      await fetchSnapshot(environmentId);
    } else if (!isAtomCommandInterrupted(res)) {
      setErrorMessage(String(squashAtomCommandFailure(res)));
    }
    setBusy(false);
  };

  const handleSyncBitwarden = async () => {
    if (!serverUrl.trim() || !email.trim() || !masterPassword) return;
    setBusy(true);
    setErrorMessage(null);
    setFeedback(null);
    const syncRes = await syncBitwardenVault({
      serverUrl: serverUrl.trim(),
      auth: {
        kind: "password",
        email: email.trim(),
        masterPassword,
        ...(twoFactorToken.trim().length > 0
          ? { twoFactor: { provider: twoFactorProvider, token: twoFactorToken.trim() } }
          : {}),
      },
      ...(isBrokerPairedAndEnrolled && status?.brokerId
        ? { publishToBrokerIdHex: status.brokerId }
        : {}),
    }).catch((err: unknown) => {
      const parsed = parseVaultNativeError(err);
      if (parsed.twoFactorProviders && parsed.twoFactorProviders.length > 0) {
        const codeProviders = filterCodeEntryTwoFactorProviders(parsed.twoFactorProviders);
        if (codeProviders.length > 0) {
          setTwoFactorProviders(codeProviders);
          setTwoFactorProvider(pickDefaultTwoFactorProvider(codeProviders));
          setErrorMessage(gt`Two-factor verification required. Enter your 2FA code below.`);
        } else {
          const methods = parsed.twoFactorProviders.map((p) => twoFactorLabel(p, gt)).join(", ");
          setTwoFactorProviders([]);
          setTwoFactorToken("");
          setErrorMessage(
            gt`This account only advertises interactive 2FA (${{ methods }}), which cannot be entered as a verification code. Enable an Authenticator App, Email, or YubiKey OTP method in Bitwarden.`,
          );
        }
      } else {
        setErrorMessage(parsed.message);
      }
      return null;
    });
    if (syncRes === null) {
      setBusy(false);
      return;
    }
    setMasterPassword("");
    setTwoFactorToken("");
    setTwoFactorProviders([]);
    if (syncRes.signedCatalogPublishB64) {
      const pubRes = await publishCatalog({
        environmentId,
        input: { signedCatalogB64: syncRes.signedCatalogPublishB64 },
      });
      if (pubRes._tag === "Success") {
        setFeedback(
          gt`Synced ${{ count: syncRes.catalogItems.length }} items and published catalog to broker.`,
        );
      } else {
        setFeedback(
          gt`Synced ${{ count: syncRes.catalogItems.length }} items locally (catalog publish skipped).`,
        );
      }
    } else {
      setFeedback(gt`Synced ${{ count: syncRes.catalogItems.length }} Bitwarden items locally.`);
    }
    setSyncExpanded(false);
    await fetchSnapshot(environmentId);
    setBusy(false);
  };

  const handleSignedOvernightPass = async () => {
    setBusy(true);
    setErrorMessage(null);
    setFeedback(null);
    const signed = await createBrokerOvernightPass({
      maxSecs: 8 * 3600,
      ...(status?.brokerId ? { brokerIdHex: status.brokerId } : {}),
    }).catch((err: unknown) => {
      setErrorMessage(parseVaultNativeError(err).message);
      return null;
    });
    if (signed === null) {
      setBusy(false);
      return;
    }
    const res = await createSignedPass({
      environmentId,
      input: { signedRequestB64: signed.signedCborB64 },
    });
    if (res._tag === "Success") {
      setActivePassId(res.value.passId);
      setFeedback(gt`Signed 8h Overnight Pass activated.`);
      await fetchSnapshot(environmentId);
    } else if (!isAtomCommandInterrupted(res)) {
      setErrorMessage(String(squashAtomCommandFailure(res)));
    }
    setBusy(false);
  };

  const handleShredOvernightPass = async () => {
    if (!status?.available) return;
    setBusy(true);
    setErrorMessage(null);
    const targetPassId = activePassId ?? status.overnightPassIds?.[0] ?? "*";
    const res = await shredOvernightPass({ environmentId, input: { passId: targetPassId } });
    if (res._tag === "Success") {
      setActivePassId(null);
      await fetchSnapshot(environmentId);
    } else if (!isAtomCommandInterrupted(res)) {
      setErrorMessage(String(squashAtomCommandFailure(res)));
    }
    setBusy(false);
  };

  const handleEmergencyRevokeAll = async () => {
    setBusy(true);
    setErrorMessage(null);
    setFeedback(null);
    if (isBrokerPairedAndEnrolled) {
      // Presence-free K_revoke emergency kill switch (works instantaneously in pockets/panic)
      const signed = await signBrokerAdminAction({
        ...(status?.brokerId ? { brokerIdHex: status.brokerId } : {}),
        action: "revoke_all",
        useRevokeKey: true,
      }).catch(() => null);
      if (signed !== null) {
        const res = await adminActionSigned({
          environmentId,
          input: { signedActionB64: signed.signedCborB64 },
        });
        if (res._tag === "Success") {
          setActivePassId(null);
          setFeedback(gt`Signed emergency kill switch revoked all active grants.`);
          await fetchSnapshot(environmentId);
          setBusy(false);
          return;
        }
      }
    }
    const res = await revokeAll({ environmentId, input: {} });
    if (res._tag === "Success") {
      setActivePassId(null);
      await fetchSnapshot(environmentId);
    } else if (!isAtomCommandInterrupted(res)) {
      setErrorMessage(String(squashAtomCommandFailure(res)));
    }
    setBusy(false);
  };

  const handleRevokeGrant = async (grantId: string) => {
    setBusy(true);
    setErrorMessage(null);
    const res = await revokeGrant({ environmentId, input: { grantId } });
    if (res._tag === "Success") {
      await fetchSnapshot(environmentId);
    } else if (!isAtomCommandInterrupted(res)) {
      setErrorMessage(String(squashAtomCommandFailure(res)));
    }
    setBusy(false);
  };

  const handleResetIdentity = async () => {
    setBusy(true);
    setErrorMessage(null);
    setFeedback(null);
    const nextProbe = await resetApproverIdentity().catch((err: unknown) => {
      setErrorMessage(parseVaultNativeError(err).message);
      return null;
    });
    if (nextProbe !== null) {
      setDeviceProbe(nextProbe);
      setPendingPair(null);
      setFeedback(gt`Approver identity reset. Pair this device again to resume approvals.`);
    }
    setBusy(false);
  };

  const modeBadgeText = !status?.available
    ? gt`Offline`
    : status.mode === "isolated"
      ? gt`Isolated UID`
      : status.mode === "managed"
        ? gt`Managed`
        : gt`Running`;

  return (
    <SettingsSection title={gt`Zero-Exposure Bitwarden Broker`}>
      <View className="gap-3">
        <View className="gap-2 rounded-xl border border-border bg-card p-3">
          <View className="flex-row items-center justify-between gap-2">
            <Text className="font-oni-medium text-sm text-foreground">{gt`Broker daemon`}</Text>
            <StatusPill
              label={modeBadgeText}
              pillClassName={status?.available ? "bg-adaptive-emerald-500-a12-a16" : "bg-warning"}
              textClassName={
                status?.available ? "text-adaptive-emerald-700-300" : "text-warning-foreground"
              }
              size="compact"
            />
          </View>
          {status?.available ? (
            <Text className="font-sans text-xs text-foreground-muted">
              {gt`Active grants: ${{ grants: status.activeLeaseCount }} · Approvers: ${{ approvers: status.approverCount }} · Audit: ${{ audit: status.auditCount }}`}
            </Text>
          ) : (
            <Text className="font-sans text-xs text-foreground-muted">
              {status?.detail ??
                gt`Start Onicode on your machine to enable hardware-approved zero-exposure leases.`}
            </Text>
          )}
        </View>

        <View className="gap-2 rounded-xl border border-border bg-card p-3">
          <View className="flex-row items-center justify-between gap-2">
            <Text className="font-oni-medium text-sm text-foreground">
              {gt`This device approver`}
            </Text>
            <StatusPill
              label={isBrokerPairedAndEnrolled ? gt`Paired` : gt`Not paired`}
              pillClassName={
                isBrokerPairedAndEnrolled ? "bg-adaptive-emerald-500-a12-a16" : "bg-warning"
              }
              textClassName={
                isBrokerPairedAndEnrolled
                  ? "text-adaptive-emerald-700-300"
                  : "text-warning-foreground"
              }
              size="compact"
            />
          </View>
          <Text className="font-sans text-xs text-foreground-muted">
            {deviceProbe?.hasSyncedScope
              ? gt`Scoped Bitwarden items: ${{ count: deviceProbe.scopeItemCount }}`
              : gt`Bitwarden vault not synced to this device yet.`}
          </Text>
          {status?.available && !isBrokerPairedAndEnrolled ? (
            <SecretTextInput
              accessibilityLabel={gt`Pairing URI from Desktop (optional)`}
              placeholder="onicode://broker-pair?..."
              value={pairUriInput}
              onChangeText={setPairUriInput}
              onSubmitEditing={() => void handlePairThisPhone()}
              editable={!busy}
              secret={false}
              returnKeyType="done"
            />
          ) : null}
        </View>

        {feedback ? (
          <Text className="font-sans text-xs text-success-foreground">{feedback}</Text>
        ) : null}
        {errorMessage ? (
          <Text className="font-sans text-xs text-danger-foreground">{errorMessage}</Text>
        ) : null}

        {pendingPair !== null ? (
          <View className="gap-2 rounded-xl border border-border bg-card p-3">
            <Text className="font-oni-medium text-xs text-foreground">
              {gt`Verification code (SAS): ${{ sas: pendingPair.sas }}`}
            </Text>
            {pendingPair.canConfirmInPhone ? (
              <Button
                label={gt`Confirm pairing`}
                tone="primary"
                disabled={busy}
                onPress={() => void handleConfirmPendingPair()}
              />
            ) : null}
          </View>
        ) : null}

        <View className="flex-row flex-wrap gap-2">
          {status?.available && !isBrokerPairedAndEnrolled ? (
            <Button
              label={gt`Pair this phone`}
              tone="primary"
              disabled={busy}
              onPress={() => void handlePairThisPhone()}
            />
          ) : null}
          <Button
            label={syncExpanded ? gt`Hide Bitwarden sync` : gt`Sync Bitwarden`}
            tone="secondary"
            disabled={busy}
            onPress={() => {
              if (syncExpanded) {
                setMasterPassword("");
                setTwoFactorToken("");
                setTwoFactorProviders([]);
              }
              setSyncExpanded((prev) => !prev);
            }}
          />
          {status?.available ? (
            activePassId !== null || status.overnightPassCount > 0 ? (
              <Button
                label={gt`Shred Overnight Pass`}
                tone="secondary"
                disabled={busy}
                onPress={() => void handleShredOvernightPass()}
              />
            ) : isBrokerPairedAndEnrolled ? (
              <Button
                label={gt`8h Overnight Pass`}
                tone="secondary"
                disabled={busy}
                onPress={() => void handleSignedOvernightPass()}
              />
            ) : null
          ) : null}
          {status?.available ? (
            <Button
              label={gt`Revoke All`}
              tone="danger"
              disabled={busy}
              onPress={() => void handleEmergencyRevokeAll()}
            />
          ) : null}
          <Button
            label={gt`Reset Identity`}
            tone="secondary"
            disabled={busy}
            onPress={() => void handleResetIdentity()}
          />
        </View>

        {syncExpanded ? (
          <View className="gap-2.5 rounded-xl border border-border bg-card p-3">
            <Text className="font-oni-medium text-xs text-foreground">
              {gt`Connect Bitwarden (Read-Only Native Sync)`}
            </Text>
            <SecretTextInput
              accessibilityLabel={gt`Bitwarden server URL`}
              placeholder="https://vault.bitwarden.com"
              value={serverUrl}
              onChangeText={(next) => {
                serverUrlTouchedRef.current = true;
                setServerUrl(next);
              }}
              onSubmitEditing={() => {}}
              editable={!busy}
              secret={false}
              returnKeyType="done"
            />
            <SecretTextInput
              accessibilityLabel={gt`Bitwarden email`}
              placeholder="you@example.com"
              value={email}
              onChangeText={setEmail}
              onSubmitEditing={() => {}}
              editable={!busy}
              secret={false}
              returnKeyType="done"
            />
            <SecretTextInput
              accessibilityLabel={gt`Bitwarden master password`}
              placeholder={gt`Master password`}
              value={masterPassword}
              onChangeText={setMasterPassword}
              onSubmitEditing={() => void handleSyncBitwarden()}
              editable={!busy}
              secret
              returnKeyType="done"
            />
            {twoFactorProviders.length > 0 ? (
              <View className="gap-2">
                <View className="flex-row flex-wrap gap-1.5">
                  {twoFactorProviders.map((provider) => (
                    <Chip
                      key={provider}
                      label={twoFactorLabel(provider, gt)}
                      size="small"
                      selected={twoFactorProvider === provider}
                      onPress={() => setTwoFactorProvider(provider)}
                    />
                  ))}
                </View>
                <SecretTextInput
                  accessibilityLabel={gt`Two-factor code`}
                  placeholder="123456"
                  value={twoFactorToken}
                  onChangeText={setTwoFactorToken}
                  onSubmitEditing={() => void handleSyncBitwarden()}
                  editable={!busy}
                  secret={false}
                  returnKeyType="done"
                />
              </View>
            ) : null}
            <Button
              label={gt`Sync vault`}
              tone="primary"
              disabled={busy || !serverUrl.trim() || !email.trim() || !masterPassword}
              onPress={() => void handleSyncBitwarden()}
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
              disabled={busy}
              onPress={() => void handleRevokeGrant(grant.grantId)}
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
