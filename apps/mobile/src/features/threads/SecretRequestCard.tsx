import {
  secretRequestAnswerInput,
  secretRequestDestination,
  secretRequestDisplay,
  secretRequestFailureMessage,
  secretRequestInputs,
  secretRequestLink,
  secretRequestPrivacyLabel,
  secretRequestPrivacyNote,
  secretRequestReference,
  secretRequestSources,
  secretRequestValue,
  type SecretRequestItem,
  type SecretRequestReply,
  type SecretRequestSource,
} from "@onicode/client-runtime/secret-request";
import { scopeProjectRef, scopeThreadRef } from "@onicode/client-runtime/environment";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  resolveEnvironmentMachineKind,
  type EnvironmentId,
  type OrchestrationV2ProjectedTurnItem,
  type SecretProviderId,
} from "@onicode/contracts";
import { useAtomValue } from "@effect/atom-react";
import { T, useGT, useMessages, Var } from "gt-react-native";
import { useEffect, useRef, useState } from "react";
import { Pressable, View, type ColorValue } from "react-native";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { SymbolView, type AppSymbolName } from "../../components/ui/AppSymbol";
import { AppText as Text, AppTextInput as TextInput } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { SecretTextInput } from "../../components/ui/SecretTextInput";
import type { SecretTextInputHandle } from "../../components/ui/SecretTextInput.types";
import { useProject, useQuietThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { Button } from "../../components/ui/Button";
import { Chip } from "../../components/ui/Chip";
import {
  approveSecretDescriptor,
  listVaultScopeItems,
  parseVaultNativeError,
  previewSecretDescriptor,
  probeBiometricVault,
  type BiometryProbeResult,
  type CatalogItemSummary,
  type DescriptorPreviewResult,
} from "../../../modules/oni-biometric-vault/src/index";

const LOCK_SYMBOL: AppSymbolName = { ios: "lock", android: "lock" };
const PRIVATE_SYMBOL: AppSymbolName = { ios: "checkmark.shield", android: "lock" };
const NO_SOURCES: ReadonlyArray<SecretRequestSource> = [];

export function SecretRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly projectedItem: OrchestrationV2ProjectedTurnItem;
  readonly iconColor: ColorValue;
}) {
  const m = useMessages();
  const { item, visibility } = props.projectedItem;
  if (item.type !== "secret_request") return null;
  const display = secretRequestDisplay(item, visibility, m);
  if (display.kind === "pending") {
    if (item.delivery === "lease") {
      return (
        <ZeroExposureMobileLeaseCard
          environmentId={props.environmentId}
          item={item}
          iconColor={props.iconColor}
        />
      );
    }
    return (
      <PendingSecretRequestForm
        environmentId={props.environmentId}
        item={item}
        iconColor={props.iconColor}
      />
    );
  }
  const icon: AppSymbolName =
    display.kind === "pending-elsewhere"
      ? LOCK_SYMBOL
      : display.outcome === "saved"
        ? "checkmark"
        : "minus";
  return (
    <View className="mb-3 min-h-9 flex-row items-center gap-2 px-1">
      <SymbolView name={icon} size={13} tintColor={props.iconColor} type="monochrome" />
      <Text className="flex-1 font-sans text-sm text-foreground-muted" numberOfLines={2}>
        {item.label} · {display.label}
      </Text>
    </View>
  );
}

function ZeroExposureMobileLeaseCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
  readonly iconColor: ColorValue;
}) {
  const gt = useGT();
  const m = useMessages();
  const { item } = props;
  const answer = useAtomCommand(serverEnvironment.answerSecretRequest, {
    label: "answer mobile zero-exposure secret lease",
    reportFailure: false,
    reportDefect: false,
  });
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const thread = useQuietThreadShell(scopeThreadRef(props.environmentId, item.threadId));
  const project = useProject(
    thread === null ? null : scopeProjectRef(props.environmentId, thread.projectId),
  );
  const destination = secretRequestDestination({
    environmentLabel: config?.environment.label,
    project,
  });
  const [biometry, setBiometry] = useState<BiometryProbeResult>({
    available: false,
    biometryType: "unavailable",
    secureEnclave: false,
    vaultCoreLinked: false,
  });
  const [previewState, setPreviewState] = useState<{
    readonly key: string;
    readonly preview: DescriptorPreviewResult | null;
    readonly error: string | null;
  } | null>(null);
  const [scopeItems, setScopeItems] = useState<ReadonlyArray<CatalogItemSummary>>([]);
  const [selectedCipherId, setSelectedCipherId] = useState<string | null>(null);
  const [acknowledgedKey, setAcknowledgedKey] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);

  const descriptorKey = `${item.signedDescriptorB64 ?? ""}:${selectedCipherId ?? ""}`;
  const acknowledgeChanged = acknowledgedKey === descriptorKey;

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- probes native Face ID / BiometricPrompt capability and local Bitwarden scope on mount without firing auth
  useEffect(() => {
    let active = true;
    void probeBiometricVault().then((res) => {
      if (active) setBiometry(res);
    });
    void listVaultScopeItems()
      .then((items) => {
        if (active) setScopeItems(items);
      })
      .catch(() => {
        if (active) setScopeItems([]);
      });
    return () => {
      active = false;
    };
  }, []);

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- cryptographically verifies broker Ed25519 signature and re-summarizes whenever descriptor or selected item changes
  useEffect(() => {
    if (!item.signedDescriptorB64) return;
    let active = true;
    const key = `${item.signedDescriptorB64}:${selectedCipherId ?? ""}`;
    void previewSecretDescriptor({
      signedDescriptorB64: item.signedDescriptorB64,
      ...(selectedCipherId ? { selectedCipherId } : {}),
    })
      .then((preview) => {
        if (!active) return;
        setPreviewState({ key, preview, error: null });
      })
      .catch((err: unknown) => {
        if (!active) return;
        const parsed = parseVaultNativeError(err);
        setPreviewState({
          key,
          preview: null,
          error: parsed.message || gt`Unable to verify broker signature on this device.`,
        });
      });
    return () => {
      active = false;
    };
  }, [gt, item.signedDescriptorB64, selectedCipherId]);

  const previewLoading = Boolean(item.signedDescriptorB64) && previewState?.key !== descriptorKey;
  const verifiedPreview =
    item.signedDescriptorB64 && previewState?.key === descriptorKey ? previewState.preview : null;
  const previewError = !item.signedDescriptorB64
    ? gt`Missing broker-signed descriptor. Ask the agent to retry.`
    : previewState?.key === descriptorKey
      ? previewState.error
      : null;

  const needsItemPicker = verifiedPreview !== null && !verifiedPreview.hasBoundItems;
  const selectedScopeItem =
    selectedCipherId === null
      ? null
      : (scopeItems.find((candidate) => candidate.itemId === selectedCipherId) ?? null);
  const requiresChangedAck =
    verifiedPreview !== null &&
    (verifiedPreview.anyBoundItemChanged || selectedScopeItem?.changedSincePin === true);
  const canApprove =
    !submitting &&
    biometry.available &&
    verifiedPreview !== null &&
    (!needsItemPicker || selectedCipherId !== null) &&
    (!requiresChangedAck || acknowledgeChanged);

  const hostsLine =
    verifiedPreview === null
      ? null
      : verifiedPreview.verified.verifiedHosts.length > 0
        ? verifiedPreview.verified.verifiedHosts.join(", ")
        : gt`No network hosts`;
  const verifiedItemsLine =
    verifiedPreview !== null && verifiedPreview.verified.verifiedItems.length > 0
      ? verifiedPreview.verified.verifiedItems.join(", ")
      : null;
  const unverifiedAgentNote = verifiedPreview?.verified.unverifiedAgentNote ?? null;

  const approveLabel =
    biometry.biometryType === "face_id"
      ? gt`Approve with Face ID`
      : biometry.biometryType === "touch_id"
        ? gt`Approve with Touch ID`
        : gt`Approve with Biometrics`;

  const handleApprove = () => {
    if (inFlight.current || !canApprove || verifiedPreview === null) return;
    if (!item.brokerRequestId || !item.signedDescriptorB64) {
      setError(gt`Missing broker-signed descriptor. Ask the agent to retry.`);
      return;
    }
    const brokerRequestId = item.brokerRequestId;
    const signedDescriptorB64 = item.signedDescriptorB64;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    void approveSecretDescriptor({
      brokerIdHex: verifiedPreview.broker.brokerIdHex,
      signedDescriptorB64,
      verdict: 1,
      ...(needsItemPicker && selectedCipherId ? { selectedCipherId } : {}),
      ...(requiresChangedAck ? { acknowledgeChanged } : {}),
    })
      .then(async (signed) => {
        const input = secretRequestAnswerInput(item, {
          type: "sealed_lease",
          brokerRequestId,
          signedDecisionB64: signed.signedDecisionB64,
          itemLabel: signed.resolvedItemName || item.label,
        });
        if (input === null) return;
        const result = await answer({ environmentId: props.environmentId, input });
        if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
          setError(secretRequestFailureMessage(squashAtomCommandFailure(result), m));
        }
      })
      .catch((err: unknown) => {
        const parsed = parseVaultNativeError(err);
        setError(parsed.message || gt`Biometric approval cancelled.`);
      })
      .finally(() => {
        inFlight.current = false;
        setSubmitting(false);
      });
  };

  const handleDecline = async () => {
    if (inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const finish = () => {
      inFlight.current = false;
      setSubmitting(false);
    };
    let usedSignedDecline = false;
    let reply: SecretRequestReply = { type: "decline" };
    if (
      verifiedPreview !== null &&
      biometry.available &&
      item.brokerRequestId &&
      item.signedDescriptorB64
    ) {
      const signedDecline = await approveSecretDescriptor({
        brokerIdHex: verifiedPreview.broker.brokerIdHex,
        signedDescriptorB64: item.signedDescriptorB64,
        verdict: 0,
        ...(selectedCipherId ? { selectedCipherId } : {}),
      }).catch(() => null);
      if (signedDecline !== null) {
        usedSignedDecline = true;
        reply = {
          type: "sealed_lease",
          brokerRequestId: item.brokerRequestId,
          signedDecisionB64: signedDecline.signedDecisionB64,
          itemLabel: item.label,
        };
      }
    }
    const input = secretRequestAnswerInput(item, reply);
    if (input === null) {
      finish();
      return;
    }
    let result = await answer({ environmentId: props.environmentId, input });
    // If the broker is offline or rejected the signed decline, fall back to a plain decline
    // so the user is never stuck with an undismissable pending lease card.
    if (usedSignedDecline && result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      const plainInput = secretRequestAnswerInput(item, { type: "decline" });
      if (plainInput !== null) {
        result = await answer({ environmentId: props.environmentId, input: plainInput });
      }
    }
    finish();
    if (result._tag !== "Success" && !isAtomCommandInterrupted(result)) {
      setError(secretRequestFailureMessage(squashAtomCommandFailure(result), m));
    }
  };

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="gap-1">
        <Text className="font-oni-bold text-base text-foreground">{item.label}</Text>
        <Text className="font-oni-medium text-xs text-foreground-muted">
          {item.deferredUntil !== undefined
            ? gt`Zero-Exposure Lease · Queued in Morning Digest`
            : gt`Zero-Exposure Lease`}
        </Text>
      </View>

      {verifiedPreview !== null ? (
        <View className="gap-1.5 rounded-xl border border-border bg-card p-3">
          <View className="flex-row items-center justify-between gap-2">
            <Text className="font-oni-medium text-xs text-foreground">
              {verifiedPreview.verified.exposureLabel}
            </Text>
            <Text className="font-mono text-[11px] text-foreground-muted">
              {verifiedPreview.verified.brokerMode}
            </Text>
          </View>
          {verifiedItemsLine !== null ? (
            <Text className="font-oni-medium text-xs text-foreground">
              {gt`Item: ${{ item: verifiedItemsLine }}`}
            </Text>
          ) : null}
          <Text className="font-mono text-xs text-foreground-muted">
            {gt`Hosts: ${{ hosts: hostsLine ?? "" }}`}
          </Text>
          <Text className="font-sans text-xs text-foreground-muted">
            {verifiedPreview.verified.lifetimeLabel}
          </Text>
        </View>
      ) : previewLoading ? (
        <View className="gap-1 rounded-xl border border-border bg-card p-3">
          <Text className="font-sans text-xs text-foreground-muted">
            {gt`Verifying broker signature…`}
          </Text>
        </View>
      ) : (
        <View className="gap-1 rounded-xl border border-danger-border bg-danger/10 p-3">
          <Text className="font-oni-medium text-xs text-danger-foreground">
            {gt`Broker descriptor not verified`}
          </Text>
          <Text className="font-sans text-xs text-danger-foreground">
            {previewError ??
              gt`Pair this device with your broker in Settings → Agents → Secret providers before approving leases.`}
          </Text>
        </View>
      )}

      {needsItemPicker ? (
        <View className="gap-2 rounded-xl border border-border bg-card p-3">
          <Text className="font-oni-medium text-xs text-foreground">
            {gt`Select Bitwarden item`}
          </Text>
          {scopeItems.length > 0 ? (
            <View className="flex-row flex-wrap gap-2">
              {scopeItems.map((candidate) => {
                const hasDuplicateName =
                  scopeItems.filter((other) => other.name === candidate.name).length > 1;
                const disambiguator = hasDuplicateName
                  ? candidate.folderName ||
                    candidate.orgName ||
                    candidate.hosts[0] ||
                    candidate.itemId.slice(0, 8)
                  : null;
                const baseLabel = disambiguator
                  ? `${candidate.name} · ${disambiguator}`
                  : candidate.name;
                return (
                  <Chip
                    key={candidate.itemId}
                    label={candidate.changedSincePin ? `${baseLabel} (${gt`changed`})` : baseLabel}
                    size="small"
                    selected={candidate.itemId === selectedCipherId}
                    disabled={submitting}
                    onPress={() => {
                      setSelectedCipherId(candidate.itemId);
                      setError(null);
                    }}
                  />
                );
              })}
            </View>
          ) : (
            <Text className="font-sans text-xs text-foreground-muted">
              {gt`No synced Bitwarden scope items on this device. Sync your vault in Settings → Agents → Secret providers first.`}
            </Text>
          )}
        </View>
      ) : null}

      {requiresChangedAck ? (
        <View className="gap-2 rounded-xl border border-warning-border bg-warning p-3">
          <Text className="font-oni-medium text-xs text-warning-foreground">
            {gt`Secret item changed since pinning`}
          </Text>
          <Text className="font-sans text-xs text-warning-foreground">
            {gt`Confirm that you expect this rotated Bitwarden value before granting access.`}
          </Text>
          <Pressable
            accessibilityRole="checkbox"
            accessibilityState={{ checked: acknowledgeChanged, disabled: submitting }}
            disabled={submitting}
            className="flex-row items-center gap-2 py-1"
            onPress={() =>
              setAcknowledgedKey((prev) => (prev === descriptorKey ? null : descriptorKey))
            }
          >
            <View
              className={`h-4 w-4 items-center justify-center rounded border ${
                acknowledgeChanged
                  ? "border-foreground bg-foreground"
                  : "border-warning-foreground bg-transparent"
              }`}
            >
              {acknowledgeChanged ? (
                <Text className="font-oni-bold text-[10px] text-background">✓</Text>
              ) : null}
            </View>
            <Text className="flex-1 font-oni-medium text-xs text-warning-foreground">
              {gt`I verified this changed Bitwarden item`}
            </Text>
          </Pressable>
        </View>
      ) : null}

      {unverifiedAgentNote ? (
        <View className="gap-0.5">
          <Text className="font-oni-medium text-xs text-foreground-muted">
            {gt`Agent note (unverified)`}
          </Text>
          <Text className="font-sans text-sm leading-5 text-foreground-muted" selectable>
            {unverifiedAgentNote}
          </Text>
        </View>
      ) : null}

      {error !== null ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="font-sans text-sm text-danger-foreground"
        >
          {error}
        </Text>
      ) : null}

      <Button
        label={approveLabel}
        tone="primary"
        fullWidth
        disabled={!canApprove}
        loading={submitting}
        onPress={handleApprove}
      />

      {!biometry.available ? (
        <Text className="font-sans text-xs text-foreground-muted">
          {gt`Biometric authentication is not available on this device.`}
        </Text>
      ) : null}

      {destination !== null ? (
        <View className="flex-row gap-1.5">
          <View
            className="h-4 justify-center"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
          >
            <EnvironmentMachineSymbol
              kind={resolveEnvironmentMachineKind(config)}
              size={13}
              tintColorClassName="accent-icon-subtle"
            />
          </View>
          <Text className="flex-1 font-sans text-xs text-foreground-muted">
            {destination.project !== null && destination.environment !== null
              ? `${destination.project} · ${destination.environment}`
              : (destination.project ?? destination.environment ?? "")}
          </Text>
        </View>
      ) : null}

      <View className="flex-row items-end justify-between gap-3">
        <View className="flex-1 flex-row gap-1.5">
          <View className="h-4 justify-center">
            <SymbolView
              name={PRIVATE_SYMBOL}
              size={13}
              tintColor={props.iconColor}
              type="monochrome"
            />
          </View>
          <Text className="flex-1 font-sans text-xs text-foreground-muted">
            {secretRequestPrivacyNote(item, m)}
          </Text>
        </View>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: submitting }}
          disabled={submitting}
          hitSlop={8}
          className="px-1 py-1 active:opacity-60 disabled:opacity-50"
          onPress={() => void handleDecline()}
        >
          <Text className="font-sans text-xs text-foreground-muted">
            {gt({ context: "verb, refuses the secret request" })`Decline`}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}

function PendingSecretRequestForm(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
  readonly iconColor: ColorValue;
}) {
  const gt = useGT();
  const m = useMessages();
  const { item } = props;
  const answer = useAtomCommand(serverEnvironment.answerSecretRequest, {
    label: "answer secret request",
    // The failure cause holds the request; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const inputs = secretRequestInputs(item, m);
  const multiple = item.fields !== undefined;
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  // The server accepts a reference answer only with this scope; without it the card is typed.
  const canUseReferences = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  // A reference answers one value, so a card with fields is always typed.
  const sources =
    multiple || !canUseReferences
      ? NO_SOURCES
      : secretRequestSources(config, config?.settings.secretProviders ?? {}, m);
  const thread = useQuietThreadShell(scopeThreadRef(props.environmentId, item.threadId));
  const project = useProject(
    thread === null ? null : scopeProjectRef(props.environmentId, thread.projectId),
  );
  const destination = secretRequestDestination({
    environmentLabel: config?.environment.label,
    project,
  });
  const [sourceId, setSourceId] = useState<SecretProviderId | null>(null);
  const source = sources.find((candidate) => candidate.id === sourceId) ?? null;
  const [values, setValues] = useState<Readonly<Record<string, string>>>({});
  const [reference, setReference] = useState("");
  const [sending, setSending] = useState<SecretRequestReply["type"] | null>(null);
  const submitting = sending !== null;
  const [error, setError] = useState<string | null>(null);
  // Submit then a tap can both run before a re-render; this guard is synchronous.
  const inFlight = useRef(false);
  const inputRefs = useRef<Array<SecretTextInputHandle | null>>([]);

  const send = async (reply: SecretRequestReply) => {
    const input = secretRequestAnswerInput(item, reply);
    if (input === null || inFlight.current) return;
    inFlight.current = true;
    setSending(reply.type);
    setError(null);
    // iOS reads a password field as it leaves the screen and can pass the value on to be saved.
    // The answer removes this card, so the fields are emptied before the answer is sent.
    const typed = reply.type === "save" ? reply.values : values;
    setValues({});
    const result = await answer({ environmentId: props.environmentId, input }).finally(() => {
      inFlight.current = false;
      setSending(null);
    });
    if (result._tag === "Success") {
      setReference("");
      return;
    }
    setValues(typed);
    if (!isAtomCommandInterrupted(result)) {
      setError(secretRequestFailureMessage(squashAtomCommandFailure(result), m));
    }
  };
  const save = (typed: Readonly<Record<string, string>>) => {
    if (source === null) {
      void send({ type: "save", values: typed });
    } else if (secretRequestReference(source, reference) === undefined) {
      setError(source.invalidReferenceMessage);
    } else {
      void send({ type: "reference", source, reference });
    }
  };
  const canSave =
    source === null
      ? secretRequestAnswerInput(item, { type: "save", values }) !== null
      : reference.trim().length > 0;
  const link = secretRequestLink(item);

  return (
    <View className="mb-3 gap-3 rounded-[20px] border border-border bg-card-alt p-4">
      <View className="gap-1">
        <Text className="font-oni-bold text-base text-foreground" numberOfLines={1}>
          {item.label}
        </Text>
        {item.reason.trim() ? (
          <Text className="font-sans text-sm leading-5 text-foreground-muted" selectable>
            {item.reason}
          </Text>
        ) : null}
      </View>
      {link !== null ? (
        <View className="gap-1.5">
          <Button
            label={gt`Open ${{ host: link.host }}`}
            tone="secondary"
            fullWidth
            onPress={() => void tryOpenExternalUrl(link.href, "secret-request")}
          />
          {/* A link found in the reason is already shown there. */}
          {item.url !== undefined ? (
            <Text selectable className="font-mono text-xs text-foreground-muted">
              {item.url}
            </Text>
          ) : null}
        </View>
      ) : null}
      {sources.length > 0 ? (
        <View className="flex-row flex-wrap gap-2">
          <Chip
            label={gt({ context: "noun, enter the secret value directly" })`Value`}
            size="small"
            selected={source === null}
            disabled={submitting}
            onPress={() => {
              setSourceId(null);
              setError(null);
            }}
          />
          {sources.map((candidate) => (
            <Chip
              key={candidate.id}
              label={candidate.label}
              size="small"
              selected={candidate.id === source?.id}
              disabled={submitting}
              onPress={() => {
                setSourceId(candidate.id);
                setError(null);
              }}
            />
          ))}
        </View>
      ) : null}
      {source === null ? (
        inputs.map((input, index) => {
          const last = index === inputs.length - 1;
          const field = (
            <SecretTextInput
              key={input.key}
              // A single input is labelled by the card title.
              accessibilityLabel={multiple ? input.label : item.label}
              secret={input.secret}
              onMount={(handle) => {
                inputRefs.current[index] = handle;
              }}
              placeholder={sending === "save" ? gt`Saving…` : input.placeholder}
              value={secretRequestValue(values, input.key)}
              onChangeText={(value) => setValues((current) => ({ ...current, [input.key]: value }))}
              editable={!submitting}
              returnKeyType={last ? "done" : "next"}
              onSubmitEditing={(value) =>
                last
                  ? save({ ...values, [input.key]: value })
                  : inputRefs.current[index + 1]?.focus()
              }
            />
          );
          return multiple ? (
            <View key={input.key} className="gap-1.5">
              <Text
                accessibilityElementsHidden
                importantForAccessibility="no-hide-descendants"
                className="font-oni-medium text-sm text-foreground-muted"
              >
                {input.label}
              </Text>
              {field}
            </View>
          ) : (
            field
          );
        })
      ) : (
        <TextInput
          key={source.id}
          accessibilityLabel={gt`${{ label: item.label }} reference in ${{ source: source.label }}`}
          placeholder={source.referencePlaceholder}
          value={reference}
          onChangeText={(next) => {
            setReference(next);
            setError(null);
          }}
          editable={!submitting}
          autoCorrect={false}
          autoCapitalize="none"
          autoComplete="off"
          textContentType="none"
          importantForAutofill="no"
          spellCheck={false}
          returnKeyType="done"
          onSubmitEditing={() => save(values)}
        />
      )}
      {error !== null ? (
        <Text
          accessibilityRole="alert"
          accessibilityLiveRegion="polite"
          className="font-sans text-sm text-danger-foreground"
        >
          {error}
        </Text>
      ) : null}
      <Button
        label={gt`Save securely`}
        tone="primary"
        fullWidth
        disabled={submitting || !canSave}
        loading={sending === "save" || sending === "reference"}
        onPress={() => save(values)}
      />
      {destination !== null ? (
        <View className="flex-row gap-1.5">
          <View
            className="h-4 justify-center"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
          >
            <EnvironmentMachineSymbol
              kind={resolveEnvironmentMachineKind(config)}
              size={13}
              tintColorClassName="accent-icon-subtle"
            />
          </View>
          <Text className="flex-1 font-sans text-xs text-foreground-muted">
            {destination.project !== null && destination.environment !== null ? (
              <T>
                Goes to{" "}
                <Var>
                  <Text className="font-oni-medium text-xs text-foreground">
                    {destination.project}
                  </Text>
                </Var>{" "}
                on{" "}
                <Var>
                  <Text className="font-oni-medium text-xs text-foreground">
                    {destination.environment}
                  </Text>
                </Var>
              </T>
            ) : (
              <T>
                Goes to{" "}
                <Var>
                  <Text className="font-oni-medium text-xs text-foreground">
                    {destination.project ?? destination.environment ?? ""}
                  </Text>
                </Var>
              </T>
            )}
          </Text>
        </View>
      ) : null}
      <View className="flex-row items-center justify-between gap-2">
        <Pressable
          accessibilityRole="button"
          className="min-h-11 flex-1 flex-row items-center gap-1.5"
          onPress={() => Dialog.alert(item.label, secretRequestPrivacyNote(item, m))}
        >
          <SymbolView
            name={PRIVATE_SYMBOL}
            size={13}
            tintColor={props.iconColor}
            type="monochrome"
          />
          <Text className="flex-1 font-sans text-xs text-foreground-muted" numberOfLines={1}>
            {secretRequestPrivacyLabel(item, m)}
          </Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          accessibilityState={{ disabled: submitting }}
          disabled={submitting}
          hitSlop={8}
          className="px-1 py-1 active:opacity-60 disabled:opacity-50"
          onPress={() => void send({ type: "decline" })}
        >
          <Text className="font-sans text-xs text-foreground-muted">
            {gt({ context: "verb, refuses the secret request" })`Decline`}
          </Text>
        </Pressable>
      </View>
    </View>
  );
}
