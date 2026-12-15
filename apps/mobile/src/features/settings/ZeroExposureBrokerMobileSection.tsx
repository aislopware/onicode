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
import { useGT } from "gt-react-native";
import { useEffect, useState } from "react";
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
    default:
      return `#${provider}`;
  }
}

export function ZeroExposureBrokerMobileSection({
  environmentId,
}: {
  readonly environmentId: EnvironmentId;
}) {
  const gt = useGT();
  const [status, setStatus] = useState<SecretBrokerStatusResult | null>(null);
  const [deviceProbe, setDeviceProbe] = useState<VaultProbeState | null>(null);
  const [grants, setGrants] = useState<ReadonlyArray<SecretBrokerGrantSummary>>([]);
  const [deferred, setDeferred] = useState<ReadonlyArray<DeferredSecretRequestSummary>>([]);
  const [activePassId, setActivePassId] = useState<string | null>(null);
  const [loadedAtMs, setLoadedAtMs] = useState<number>(0);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Pairing flow state
  const [pendingPair, setPendingPair] = useState<{
    readonly pairingId: string;
    readonly sas: string;
  } | null>(null);

  // Bitwarden sync form state
  const [syncExpanded, setSyncExpanded] = useState(false);
  const [serverUrl, setServerUrl] = useState("https://vault.bitwarden.com");
  const [email, setEmail] = useState("");
  const [masterPassword, setMasterPassword] = useState("");
  const [twoFactorProviders, setTwoFactorProviders] = useState<ReadonlyArray<number>>([]);
  const [twoFactorProvider, setTwoFactorProvider] = useState(0);
  const [twoFactorToken, setTwoFactorToken] = useState("");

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
  const pairStart = useAtomCommand(serverEnvironment.secretBrokerPairStart, {
    label: "mobile pair start",
    reportFailure: false,
    reportDefect: false,
  });
  const pairSubmit = useAtomCommand(serverEnvironment.secretBrokerPairSubmit, {
    label: "mobile pair submit",
    reportFailure: false,
    reportDefect: false,
  });
  const pairConfirm = useAtomCommand(serverEnvironment.secretBrokerPairConfirm, {
    label: "mobile pair confirm",
    reportFailure: false,
    reportDefect: false,
  });
  const publishCatalog = useAtomCommand(serverEnvironment.secretBrokerPublishCatalog, {
    label: "mobile publish catalog",
    reportFailure: false,
    reportDefect: false,
  });
  const revokeGrant = useAtomCommand(serverEnvironment.secretBrokerRevokeGrant, {
    label: "mobile revoke grant",
  });
  const revokeAll = useAtomCommand(serverEnvironment.secretBrokerRevokeAll, {
    label: "mobile revoke all grants",
  });
  const createOvernightPassSigned = useAtomCommand(
    serverEnvironment.secretBrokerCreateOvernightPassSigned,
    { label: "mobile create signed overnight pass", reportFailure: false, reportDefect: false },
  );
  const adminActionSigned = useAtomCommand(serverEnvironment.secretBrokerAdminActionSigned, {
    label: "mobile signed admin action",
    reportFailure: false,
    reportDefect: false,
  });
  const shredOvernightPass = useAtomCommand(serverEnvironment.secretBrokerShredOvernightPass, {
    label: "mobile shred overnight pass",
  });

  const fetchSnapshot = (targetEnvId: EnvironmentId) =>
    Promise.all([
      loadStatus({ environmentId: targetEnvId, input: {} }),
      loadDeferred({ environmentId: targetEnvId, input: {} }),
      probeVaultState().catch(() => null),
    ]).then(async ([statusRes, deferredRes, probe]) => {
      if (probe !== null) {
        setDeviceProbe(probe);
        if (probe.serverUrl) {
          setServerUrl(probe.serverUrl);
        }
      }
      if (statusRes._tag === "Success") {
        setStatus(statusRes.value);
        if (statusRes.value.available) {
          const grantsRes = await loadGrants({ environmentId: targetEnvId, input: {} });
          if (grantsRes._tag === "Success") setGrants(grantsRes.value.grants);
        } else {
          setGrants([]);
        }
      }
      if (deferredRes._tag === "Success") {
        setDeferred(deferredRes.value.items);
      }
      setLoadedAtMs(Date.now());
    });

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- loads live zero-exposure broker status, native biometric vault state, and active grants for mobile settings
  useEffect(() => {
    let active = true;
    void Promise.all([
      loadStatus({ environmentId, input: {} }),
      loadDeferred({ environmentId, input: {} }),
      probeVaultState().catch(() => null),
    ]).then(async ([statusRes, deferredRes, probe]) => {
      if (!active) return;
      if (probe !== null) {
        setDeviceProbe(probe);
        if (probe.serverUrl) {
          setServerUrl(probe.serverUrl);
        }
      }
      if (statusRes._tag === "Success") {
        setStatus(statusRes.value);
        if (statusRes.value.available) {
          const grantsRes = await loadGrants({ environmentId, input: {} });
          if (active && grantsRes._tag === "Success") setGrants(grantsRes.value.grants);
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

  const isBrokerPairedLocally =
    status?.brokerId !== undefined &&
    deviceProbe !== null &&
    deviceProbe.pinnedBrokers.some(
      (b) => b.brokerIdHex.toLowerCase() === status.brokerId?.toLowerCase(),
    );

  const handlePairThisPhone = async () => {
    setBusy(true);
    setErrorMessage(null);
    setFeedback(null);
    const startRes = await pairStart({ environmentId, input: {} });
    if (startRes._tag !== "Success") {
      if (!isAtomCommandInterrupted(startRes)) {
        setErrorMessage(String(squashAtomCommandFailure(startRes)));
      }
      setBusy(false);
      return;
    }
    const nativePair = await pairBroker({
      uri: startRes.value.uri,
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
        pairingId: startRes.value.pairingId,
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
    setPendingPair({ pairingId: startRes.value.pairingId, sas: nativePair.pairingSas });
    setFeedback(
      gt`Registration signed. Confirm 6-digit code ${{ sas: nativePair.pairingSas }} below or on Desktop.`,
    );
    setBusy(false);
  };

  const handleConfirmPendingPair = async () => {
    if (!pendingPair) return;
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
      ...(isBrokerPairedLocally && status?.brokerId
        ? { publishToBrokerIdHex: status.brokerId }
        : {}),
    }).catch((err: unknown) => {
      const parsed = parseVaultNativeError(err);
      if (parsed.twoFactorProviders && parsed.twoFactorProviders.length > 0) {
        setTwoFactorProviders(parsed.twoFactorProviders);
        setTwoFactorProvider(parsed.twoFactorProviders[0] ?? 0);
        setErrorMessage(gt`Two-factor verification required. Enter your 2FA code below.`);
      } else {
        setErrorMessage(parsed.message);
      }
      return null;
    });

    if (syncRes !== null) {
      setMasterPassword("");
      setTwoFactorToken("");
      setTwoFactorProviders([]);
      setSyncExpanded(false);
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
      await fetchSnapshot(environmentId);
    }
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
    if (signed !== null) {
      const res = await createOvernightPassSigned({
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
    }
    setBusy(false);
  };

  const handleEmergencyRevokeAll = async () => {
    setBusy(true);
    setErrorMessage(null);
    setFeedback(null);
    if (isBrokerPairedLocally && status?.brokerId) {
      const signed = await signBrokerAdminAction({
        brokerIdHex: status.brokerId,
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
    await revokeAll({ environmentId, input: {} });
    setActivePassId(null);
    await fetchSnapshot(environmentId);
    setBusy(false);
  };

  const handleResetIdentity = async () => {
    setBusy(true);
    setErrorMessage(null);
    setFeedback(null);
    const res = await resetApproverIdentity().catch((err: unknown) => {
      setErrorMessage(parseVaultNativeError(err).message);
      return null;
    });
    if (res !== null) {
      setDeviceProbe(res);
      setPendingPair(null);
      setFeedback(gt`Approver identity reset. Pair this device again to resume approvals.`);
    }
    setBusy(false);
  };

  return (
    <SettingsSection title={gt`Zero-Exposure Bitwarden Broker`}>
      <View className="gap-3 p-4">
        <View className="flex-row items-center justify-between gap-2">
          <Text className="font-oni-medium text-sm text-foreground">{gt`Broker daemon`}</Text>
          <StatusPill
            label={
              status?.available
                ? status.mode === "isolated"
                  ? gt`Isolated UID`
                  : status.mode === "managed"
                    ? gt`Managed`
                    : gt`Running`
                : gt`Offline`
            }
            pillClassName={status?.available ? "bg-status-success-bg" : "bg-status-warning-bg"}
            textClassName={status?.available ? "text-status-success" : "text-status-warning"}
            size="compact"
          />
        </View>
        <Text className="font-sans text-xs text-foreground-muted">
          {status?.available
            ? gt`Active grants: ${{ grants: status.activeLeaseCount }} · Approvers: ${{ approvers: status.approverCount }} · Audit log: ${{ audit: status.auditCount }}`
            : (status?.detail ??
              gt`Start Onicode on your machine to enable hardware-approved zero-exposure leases.`)}
        </Text>

        {deviceProbe !== null ? (
          <View className="gap-1.5 rounded-xl border border-border bg-card p-3">
            <View className="flex-row items-center justify-between gap-2">
              <Text className="font-oni-medium text-xs text-foreground">
                {gt`This device approver`}
              </Text>
              <StatusPill
                label={isBrokerPairedLocally ? gt`Paired` : gt`Not paired`}
                pillClassName={
                  isBrokerPairedLocally ? "bg-status-success-bg" : "bg-status-warning-bg"
                }
                textClassName={
                  isBrokerPairedLocally ? "text-status-success" : "text-status-warning"
                }
                size="compact"
              />
            </View>
            <Text className="font-sans text-xs text-foreground-muted">
              {deviceProbe.hasSyncedScope
                ? gt`Scoped Bitwarden items: ${{ count: deviceProbe.scopeItemCount }}`
                : gt`Bitwarden vault not synced to this device yet.`}
            </Text>
          </View>
        ) : null}

        {feedback ? (
          <Text className="font-sans text-xs text-status-success">{feedback}</Text>
        ) : null}
        {errorMessage ? (
          <Text className="font-sans text-xs text-danger-foreground">{errorMessage}</Text>
        ) : null}

        {pendingPair !== null ? (
          <View className="gap-2 rounded-xl border border-border bg-card p-3">
            <Text className="font-oni-medium text-xs text-foreground">
              {gt`Verification code (SAS): ${{ sas: pendingPair.sas }}`}
            </Text>
            <Button
              label={gt`Confirm pairing`}
              tone="primary"
              disabled={busy}
              onPress={() => void handleConfirmPendingPair()}
            />
          </View>
        ) : null}

        <View className="flex-row flex-wrap gap-2">
          {status?.available && !isBrokerPairedLocally ? (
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
            onPress={() => setSyncExpanded((prev) => !prev)}
          />
          {status?.available ? (
            activePassId !== null || status.overnightPassCount > 0 ? (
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
            ) : isBrokerPairedLocally ? (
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
              onChangeText={setServerUrl}
              onSubmitEditing={setServerUrl}
              editable={!busy}
              secret={false}
              returnKeyType="next"
            />
            <SecretTextInput
              accessibilityLabel={gt`Bitwarden email`}
              placeholder="you@example.com"
              value={email}
              onChangeText={setEmail}
              onSubmitEditing={setEmail}
              editable={!busy}
              secret={false}
              returnKeyType="next"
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
