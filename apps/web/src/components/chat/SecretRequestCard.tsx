import { pipe } from "effect/Function";
import {
  formatWysiwysGrantView,
  secretRequestAnswerInput,
  secretRequestDestination,
  secretRequestDisplay,
  secretRequestFailureMessage,
  secretRequestInputs,
  secretRequestPrivacyLabel,
  secretRequestPrivacyNote,
  SECRET_REQUEST_PHONE_NOTE,
  secretRequestReasonParts,
  secretRequestReference,
  secretRequestSources,
  secretRequestValue,
  type SecretRequestInput,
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
  type SecretBrokerApproverPreviewResult,
  type SecretBrokerCatalogItem,
  type SecretProviderId,
} from "@onicode/contracts";
import { useAtomValue } from "@effect/atom-react";
import {
  ArrowUpRightIcon,
  CheckIcon,
  EyeIcon,
  EyeOffIcon,
  KeyRoundIcon,
  LockIcon,
  MinusIcon,
  ShieldCheckIcon,
  SmartphoneIcon,
} from "~/icons";
import { useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { T, useGT, useMessages, Var } from "gt-react";

import { useProject, useQuietThreadShell } from "../../state/entities";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { isLocalEnvironment } from "../settings/providerSignInRouting";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { InputGroup, InputGroupAddon, InputGroupInput } from "../ui/input-group";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { SecretSourceSelect } from "../settings/SecretSourceInput";
import { WorkLogRow } from "./WorkLog";

export function SecretRequestCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
  readonly visibility: OrchestrationV2ProjectedTurnItem["visibility"];
}) {
  const { item } = props;
  const messages = useMessages();
  const display = secretRequestDisplay(item, props.visibility, messages);
  if (display.kind === "answered" || display.kind === "pending-elsewhere") {
    const Icon =
      display.kind === "pending-elsewhere"
        ? LockIcon
        : display.outcome === "saved"
          ? CheckIcon
          : MinusIcon;
    return (
      <WorkLogRow
        data-v2-item-type={item.type}
        icon={<Icon className="size-3.5 text-icon-muted" aria-hidden />}
        wrapLabel
        label={
          <>
            {item.label} · {display.label}
          </>
        }
      />
    );
  }
  if (item.delivery === "lease") {
    return <ZeroExposureLeaseCard environmentId={props.environmentId} item={item} />;
  }
  return <PendingSecretRequestForm environmentId={props.environmentId} item={item} />;
}

function ZeroExposureLeaseCard(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
}) {
  const { item } = props;
  const gt = useGT();
  const messages = useMessages();
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const thread = useQuietThreadShell(scopeThreadRef(props.environmentId, item.threadId));
  const project = useProject(
    thread === null ? null : scopeProjectRef(props.environmentId, thread.projectId),
  );
  const destination = secretRequestDestination({
    environmentLabel: config?.environment.label,
    project,
  });
  const answer = useAtomCommand(serverEnvironment.answerSecretRequest, {
    label: "answer zero-exposure secret lease",
    reportFailure: false,
    reportDefect: false,
  });
  const loadBrokerStatus = useAtomCommand(serverEnvironment.secretBrokerStatus, {
    label: "check secret broker status",
    reportFailure: false,
    reportDefect: false,
  });
  const loadBrokerApprovers = useAtomCommand(serverEnvironment.secretBrokerListApprovers, {
    label: "list secret broker approvers",
    reportFailure: false,
    reportDefect: false,
  });
  const listCatalog = useAtomCommand(serverEnvironment.secretBrokerListCatalog, {
    label: "list secret broker catalog",
    reportFailure: false,
    reportDefect: false,
  });
  const loadApproverProbe = useAtomCommand(serverEnvironment.secretBrokerApproverProbe, {
    label: "probe local secret approver",
    reportFailure: false,
    reportDefect: false,
  });
  const loadApproverPreview = useAtomCommand(serverEnvironment.secretBrokerApproverPreview, {
    label: "verify secret descriptor preview",
    reportFailure: false,
    reportDefect: false,
  });
  const loadApproverScope = useAtomCommand(serverEnvironment.secretBrokerApproverListScope, {
    label: "list local approver scope",
    reportFailure: false,
    reportDefect: false,
  });
  const approveLocal = useAtomCommand(serverEnvironment.secretBrokerApproverApprove, {
    label: "approve zero-exposure lease with touch id",
    reportFailure: false,
    reportDefect: false,
  });

  const isLocalHost = isLocalEnvironment(props.environmentId);
  const [catalog, setCatalog] = useState<ReadonlyArray<SecretBrokerCatalogItem>>([]);
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [verifiedPreview, setVerifiedPreview] = useState<SecretBrokerApproverPreviewResult | null>(
    null,
  );
  const [localApproverReady, setLocalApproverReady] = useState(false);
  const [acknowledgeChanged, setAcknowledgeChanged] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const inFlight = useRef(false);

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- fetches verified descriptor preview, broker enrollment state, and Bitwarden catalog candidates when card mounts
  useEffect(() => {
    let active = true;
    const local = isLocalEnvironment(props.environmentId);
    void Promise.all([
      listCatalog({ environmentId: props.environmentId, input: { query: item.label } }),
      local
        ? loadBrokerStatus({ environmentId: props.environmentId, input: {} })
        : Promise.resolve(null),
      local
        ? loadBrokerApprovers({ environmentId: props.environmentId, input: {} })
        : Promise.resolve(null),
      local
        ? loadApproverProbe({ environmentId: props.environmentId, input: {} })
        : Promise.resolve(null),
    ]).then(async ([catalogRes, statusRes, approversRes, probeRes]) => {
      if (!active) return;
      const activeBrokerId =
        statusRes !== null && statusRes._tag === "Success" && statusRes.value.available
          ? statusRes.value.brokerId
          : undefined;
      const approvers =
        approversRes !== null && approversRes._tag === "Success"
          ? approversRes.value.approvers
          : [];
      const probeReady =
        local &&
        probeRes !== null &&
        probeRes._tag === "Success" &&
        probeRes.value.available &&
        probeRes.value.hasSyncedScope &&
        activeBrokerId !== undefined &&
        probeRes.value.pinnedBrokerIds.some(
          (id) => id.toLowerCase() === activeBrokerId.toLowerCase(),
        ) &&
        probeRes.value.approverKeyIdB64 !== undefined &&
        approvers.some((a) => !a.revoked && a.apprKeyIdB64 === probeRes.value.approverKeyIdB64);

      let preview: SecretBrokerApproverPreviewResult | null = null;
      if (probeReady && item.signedDescriptorB64) {
        const previewRes = await loadApproverPreview({
          environmentId: props.environmentId,
          input: { signedDescriptorB64: item.signedDescriptorB64 },
        });
        if (!active) return;
        if (previewRes._tag === "Success") {
          preview = previewRes.value;
        }
      }
      setVerifiedPreview(preview);
      setLocalApproverReady(probeReady && preview !== null);

      let items: ReadonlyArray<SecretBrokerCatalogItem> =
        catalogRes._tag === "Success" ? catalogRes.value.items : [];
      if (items.length === 0 && probeReady) {
        const scopeRes = await loadApproverScope({ environmentId: props.environmentId, input: {} });
        if (active && scopeRes._tag === "Success") {
          items = scopeRes.value.items;
        }
      }
      if (!active) return;
      setCatalog(items);
      if (preview?.hasBoundItems) {
        setSelectedItemId(preview.boundCipherIds[0] ?? null);
      } else if (items.length > 0) {
        setSelectedItemId(items[0]!.itemId);
      } else {
        setSelectedItemId(null);
      }
    });
    return () => {
      active = false;
    };
  }, [
    item.label,
    item.signedDescriptorB64,
    listCatalog,
    loadApproverPreview,
    loadApproverProbe,
    loadApproverScope,
    loadBrokerApprovers,
    loadBrokerStatus,
    props.environmentId,
  ]);

  const hasBoundItems = verifiedPreview?.hasBoundItems === true;
  const boundCatalogItem = hasBoundItems
    ? (catalog.find((c) =>
        verifiedPreview.boundCipherIds.some((id) => id.toLowerCase() === c.itemId.toLowerCase()),
      ) ?? null)
    : null;
  const selectedCatalogItem = hasBoundItems
    ? boundCatalogItem
    : (catalog.find((c) => c.itemId === selectedItemId) ?? null);
  const requiresChangedAck = selectedCatalogItem?.changedSincePin === true;
  const canTouchIdApprove =
    isLocalHost &&
    localApproverReady &&
    item.brokerRequestId !== undefined &&
    item.signedDescriptorB64 !== undefined &&
    (hasBoundItems || selectedItemId !== null) &&
    (!requiresChangedAck || acknowledgeChanged);
  const fallbackWysiwys = formatWysiwysGrantView({
    exposure: "sealed",
    lifetime: "thread",
    targetHosts: item.targetHosts ?? selectedCatalogItem?.hosts ?? [],
    agentReason: item.reason,
  });
  const wysiwys =
    verifiedPreview !== null
      ? {
          exposureLabel: verifiedPreview.exposureLabel,
          lifetimeLabel: verifiedPreview.lifetimeLabel,
          hostsLine:
            verifiedPreview.verifiedHosts.length > 0
              ? verifiedPreview.verifiedHosts.join(", ")
              : fallbackWysiwys.hostsLine,
          unverifiedAgentNote: verifiedPreview.unverifiedAgentNote ?? item.reason,
        }
      : fallbackWysiwys;

  const handleTouchIdApprove = async () => {
    if (inFlight.current || !item.brokerRequestId || !item.signedDescriptorB64) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const res = await approveLocal({
      environmentId: props.environmentId,
      input: {
        threadId: item.threadId,
        turnItemId: item.id,
        brokerRequestId: item.brokerRequestId,
        signedDescriptorB64: item.signedDescriptorB64,
        verdict: 1,
        // Never send selectedCipherId when the descriptor already binds a Bitwarden cipher_id;
        // Onicode Approver resolves the bound cipher directly and refuses mismatched overrides.
        ...(!hasBoundItems && selectedItemId ? { selectedCipherId: selectedItemId } : {}),
        ...(requiresChangedAck ? { acknowledgeChanged } : {}),
      },
    }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (res._tag !== "Success" && !isAtomCommandInterrupted(res)) {
      setError(String(squashAtomCommandFailure(res)));
    }
  };

  const handleDecline = async () => {
    if (inFlight.current) return;
    const input = secretRequestAnswerInput(item, { type: "decline" });
    if (input === null) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    const res = await answer({ environmentId: props.environmentId, input }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (res._tag !== "Success" && !isAtomCommandInterrupted(res)) {
      setError(secretRequestFailureMessage(squashAtomCommandFailure(res), messages));
    }
  };

  return (
    <div
      data-v2-item-type={item.type}
      className="flex min-w-0 flex-col gap-3 rounded-xl border border-border bg-card p-4"
    >
      <div className="flex min-w-0 items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-1">
          <div className="flex flex-wrap items-center gap-2">
            <p className="text-sm font-medium text-foreground">{item.label}</p>
            <Badge variant="success">{gt`Zero-Exposure`}</Badge>
            {item.deferredUntil !== undefined ? (
              <Badge variant="warning">{gt`Queued for Morning Digest`}</Badge>
            ) : null}
          </div>
          {wysiwys.unverifiedAgentNote ? (
            <p className="text-xs wrap-anywhere text-muted-foreground">
              <span className="font-medium text-foreground/80">{gt`Agent note (unverified):`}</span>{" "}
              {wysiwys.unverifiedAgentNote}
            </p>
          ) : null}
        </div>
      </div>

      <div className="flex flex-col gap-1.5 rounded-lg border border-border/70 bg-muted/30 p-3 text-xs">
        {verifiedPreview && verifiedPreview.verifiedItems.length > 0 ? (
          <div className="flex items-center justify-between gap-2">
            <span className="text-muted-foreground">{gt`Secret item`}</span>
            <span className="font-medium text-foreground">
              {verifiedPreview.verifiedItems.join(", ")}
            </span>
          </div>
        ) : null}
        <div className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">{gt`Exposure`}</span>
          <span className="font-medium text-foreground">{wysiwys.exposureLabel}</span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">{gt`Pinned hosts`}</span>
          <span className="font-mono text-foreground">{wysiwys.hostsLine}</span>
        </div>
        <div className="flex items-center justify-between gap-2">
          <span className="text-muted-foreground">{gt`Lifetime`}</span>
          <span className="text-foreground">{wysiwys.lifetimeLabel}</span>
        </div>
        {!hasBoundItems && catalog.length > 0 ? (
          <div className="mt-1 flex flex-wrap gap-1.5 border-t border-border/60 pt-2">
            {catalog.map((candidate) => (
              <Button
                key={candidate.itemId}
                type="button"
                size="xs"
                variant={candidate.itemId === selectedItemId ? "secondary" : "outline"}
                onClick={() => {
                  setSelectedItemId(candidate.itemId);
                  setAcknowledgeChanged(false);
                }}
              >
                {candidate.changedSincePin ? `${candidate.name} (${gt`changed`})` : candidate.name}
              </Button>
            ))}
          </div>
        ) : null}
      </div>

      {requiresChangedAck ? (
        <label className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning/10 p-2.5 text-xs text-foreground">
          <input
            type="checkbox"
            className="mt-0.5"
            checked={acknowledgeChanged}
            disabled={submitting}
            onChange={(event) => setAcknowledgeChanged(event.currentTarget.checked)}
          />
          <span>
            <T>
              This Bitwarden item changed since pinning. Confirm you expect the rotated secret
              before approving.
            </T>
          </span>
        </label>
      ) : null}

      {error !== null ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}

      <div className="flex min-w-0 flex-wrap items-end justify-between gap-2">
        <div className="flex min-w-0 grow basis-52 flex-col gap-1.5">
          {destination !== null ? (
            <CardNote
              icon={
                <EnvironmentMachineIcon
                  kind={resolveEnvironmentMachineKind(config)}
                  className={NOTE_ICON_CLASS}
                  aria-hidden
                />
              }
            >
              {destination.project !== null && destination.environment !== null ? (
                <T>
                  Goes to{" "}
                  <Var>
                    <DestinationName name={destination.project} />
                  </Var>{" "}
                  on{" "}
                  <Var>
                    <DestinationName name={destination.environment} />
                  </Var>
                </T>
              ) : (
                <T>
                  Goes to{" "}
                  <Var>
                    <DestinationName name={destination.project ?? destination.environment ?? ""} />
                  </Var>
                </T>
              )}
            </CardNote>
          ) : null}
          <CardNote icon={<ShieldCheckIcon className={NOTE_ICON_CLASS} aria-hidden />}>
            {secretRequestPrivacyNote(item, messages)}
          </CardNote>
          <CardNote icon={<SmartphoneIcon className={NOTE_ICON_CLASS} aria-hidden />}>
            {localApproverReady
              ? gt`Approve with Touch ID on this Mac or Face ID on your paired phone.`
              : gt`Approve with Face ID on your paired phone, or sync Bitwarden in Settings → Secrets to enable Mac Touch ID.`}
          </CardNote>
        </div>
        <div className="ms-auto flex shrink-0 items-center gap-2">
          {localApproverReady ? (
            <Button
              type="button"
              size="xs"
              disabled={submitting || !canTouchIdApprove}
              onClick={() => void handleTouchIdApprove()}
            >
              <T>Approve with Touch ID</T>
            </Button>
          ) : null}
          <Button
            type="button"
            size="xs"
            variant="ghost-muted"
            disabled={submitting}
            onClick={() => void handleDecline()}
          >
            <T>Decline</T>
          </Button>
        </div>
      </div>
    </div>
  );
}

const NO_SOURCES: ReadonlyArray<SecretRequestSource> = [];
// Nudged down to sit on the first line of a note that wraps.
const NOTE_ICON_CLASS = "mt-px size-3.5 shrink-0";

function CardNote(props: { readonly icon: ReactNode; readonly children: ReactNode }) {
  return (
    <p className="flex min-w-0 items-start gap-1.5 text-xs text-muted-foreground">
      {props.icon}
      <span className="min-w-0 wrap-anywhere">{props.children}</span>
    </p>
  );
}

function DestinationName(props: { readonly name: string }) {
  return <span className="font-medium text-foreground">{props.name}</span>;
}

/** A label written as an environment variable name, the only kind worth repeating as a prefix. */
const VARIABLE_NAME = /^[A-Z_][A-Z0-9_]{0,47}$/;

/** The host as a text link inside the reason; the full address shows on hover and focus. */
function HostLink(props: { readonly href: string; readonly host: string }) {
  return (
    <Tooltip>
      <TooltipTrigger
        render={
          <a
            href={props.href}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-0.5 font-medium text-foreground underline underline-offset-4"
          />
        }
      >
        {props.host}
        <ArrowUpRightIcon aria-hidden className="size-3.5 shrink-0" />
      </TooltipTrigger>
      <TooltipPopup variant="code" side="bottom">
        {props.href}
      </TooltipPopup>
    </Tooltip>
  );
}

function PendingSecretRequestForm(props: {
  readonly environmentId: EnvironmentId;
  readonly item: SecretRequestItem;
}) {
  const { item } = props;
  const messages = useMessages();
  const formId = useId();
  const errorId = useId();
  const privacyId = useId();
  const answer = useAtomCommand(serverEnvironment.answerSecretRequest, {
    label: "answer secret request",
    // The failure cause holds the request; keep it out of the console.
    reportFailure: false,
    reportDefect: false,
  });
  const config = useAtomValue(serverEnvironment.configValueAtom(props.environmentId));
  const multiple = item.fields !== undefined;
  // The server accepts a reference answer only with this scope; without it the card is typed.
  const canUseReferences = useEnvironmentScope(props.environmentId, AuthProvidersManageScope);
  // A reference answers one value, so a card with fields is always typed.
  const sources =
    multiple || !canUseReferences
      ? NO_SOURCES
      : secretRequestSources(config, config?.settings.secretProviders ?? {}, messages);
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
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Enter and click can both submit before a render.
  const inFlight = useRef(false);
  const inputs = secretRequestInputs(item, messages);
  const inputId = (index: number) => `${formId}-${index}`;
  const describedBy = error !== null ? `${privacyId} ${errorId}` : privacyId;
  const canSave =
    source === null
      ? secretRequestAnswerInput(item, { type: "save", values }) !== null
      : reference.trim().length > 0;

  const send = async (reply: SecretRequestReply) => {
    const input = secretRequestAnswerInput(item, reply);
    if (input === null || inFlight.current) return;
    inFlight.current = true;
    setSubmitting(true);
    setError(null);
    // A password field that leaves the page with text in it can prompt to save a login,
    // so the card is emptied before it closes; a failed answer puts the values back.
    const typed = values;
    setValues({});
    const result = await answer({ environmentId: props.environmentId, input }).finally(() => {
      inFlight.current = false;
      setSubmitting(false);
    });
    if (result._tag === "Success") {
      setReference("");
      return;
    }
    setValues(typed);
    if (!isAtomCommandInterrupted(result)) {
      pipe(
        squashAtomCommandFailure(result),
        (failure) => secretRequestFailureMessage(failure, messages),
        setError,
      );
    }
  };

  const onSubmit = (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (source === null) {
      void send({ type: "save", values });
    } else if (secretRequestReference(source, reference) === undefined) {
      setError(source.invalidReferenceMessage);
    } else {
      void send({ type: "reference", source, reference });
    }
  };

  const reason = secretRequestReasonParts(item);
  const privacyNote = secretRequestPrivacyNote(item, messages);
  const prefix = !multiple && VARIABLE_NAME.test(item.label) ? item.label : null;
  const field = (input: SecretRequestInput, index: number) => (
    <SecretRequestField
      key={input.key}
      id={inputId(index)}
      input={input}
      // A single input is labelled by the card title.
      label={multiple ? input.label : undefined}
      prefix={prefix}
      value={secretRequestValue(values, input.key)}
      disabled={submitting}
      invalid={error !== null}
      describedBy={describedBy}
      onChange={(value) => setValues((current) => ({ ...current, [input.key]: value }))}
    />
  );

  return (
    <form
      data-v2-item-type={item.type}
      className="flex min-w-0 flex-col rounded-xl border border-border bg-card p-1"
      onSubmit={onSubmit}
      autoComplete="off"
      // On click, not pointerdown: the mousedown that follows a pointerdown
      // moves focus back off the input. A click that ends a text selection
      // leaves it alone so the reason can still be copied.
      onClick={(event) => {
        if (!(event.target instanceof Element) || !event.currentTarget.contains(event.target))
          return;
        if (event.target.closest("input, button, a")) return;
        if (window.getSelection()?.isCollapsed === false) return;
        const empty = inputs.findIndex((input) => !secretRequestValue(values, input.key).trim());
        document.getElementById(inputId(Math.max(empty, 0)))?.focus();
      }}
    >
      <div className="flex min-h-9 min-w-0 items-center gap-2 px-2.5 py-1.5">
        <KeyRoundIcon aria-hidden className="size-4 shrink-0 text-warning" />
        {multiple ? (
          <p className="flex-1 truncate text-sm font-medium text-foreground">{item.label}</p>
        ) : (
          <label
            htmlFor={inputId(0)}
            className="flex-1 truncate text-sm font-medium text-foreground"
          >
            {item.label}
          </label>
        )}
        <span id={privacyId} className="sr-only">
          {privacyNote}
        </span>
        <Popover>
          <PopoverTrigger
            type="button"
            openOnHover
            aria-describedby={privacyId}
            className="-mx-1 max-w-3/5"
          >
            <span className="flex min-h-6 cursor-pointer items-center gap-1.5 px-1 text-xs text-muted-foreground hover:text-foreground">
              <ShieldCheckIcon className="size-3.5 shrink-0" aria-hidden />
              <span className="truncate">{secretRequestPrivacyLabel(item, messages)}</span>
            </span>
          </PopoverTrigger>
          <PopoverPopup
            aria-label={item.label}
            side="top"
            align="end"
            width="sm"
            padding="compact"
            touchBackdrop
          >
            <p className="text-sm font-medium wrap-anywhere">{item.label}</p>
            <p className="text-xs text-muted-foreground">{privacyNote}</p>
          </PopoverPopup>
        </Popover>
      </div>
      <div className="flex min-w-0 flex-col gap-2.5 rounded-lg border border-border bg-background px-2.5 pt-2 pb-2.5">
        {reason.before !== "" || reason.link !== null ? (
          <p className="min-w-0 px-1 text-sm wrap-anywhere whitespace-pre-line text-muted-foreground">
            {reason.before}
            {reason.link !== null ? (
              <HostLink href={reason.link.href} host={reason.link.host} />
            ) : null}
            {reason.after}
          </p>
        ) : null}
        {multiple ? <div className="flex min-w-0 flex-col gap-2">{inputs.map(field)}</div> : null}
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {sources.length > 0 ? (
            <SecretSourceSelect
              value={source?.id ?? null}
              sources={sources}
              label={item.label}
              disabled={submitting}
              onValueChange={(next) => {
                setSourceId(next);
                setError(null);
              }}
            />
          ) : null}
          {multiple ? null : (
            <div className={prefix ? "min-w-0 grow basis-72" : "min-w-40 flex-1"}>
              {source === null ? (
                inputs.map(field)
              ) : (
                <InputGroup>
                  {prefix !== null ? <SecretVariablePrefix prefix={prefix} /> : null}
                  <InputGroupInput
                    id={inputId(0)}
                    font="mono"
                    autoComplete="off"
                    autoCorrect="off"
                    autoCapitalize="off"
                    spellCheck={false}
                    placeholder={source.referencePlaceholder}
                    value={reference}
                    disabled={submitting}
                    aria-invalid={error !== null || undefined}
                    aria-describedby={describedBy}
                    onChange={(event) => {
                      setReference(event.currentTarget.value);
                      setError(null);
                    }}
                  />
                </InputGroup>
              )}
            </div>
          )}
          {/* One group, so a narrow pane wraps both buttons together. */}
          <div className="ms-auto flex max-w-full flex-wrap items-center justify-end gap-1">
            <Button type="submit" disabled={submitting || !canSave}>
              <T>Save securely</T>
            </Button>
            <Button
              type="button"
              variant="ghost-muted"
              disabled={submitting}
              onClick={() => void send({ type: "decline" })}
            >
              <T>Decline</T>
            </Button>
          </div>
        </div>
        {error !== null ? (
          <p id={errorId} role="alert" className="px-1 text-xs text-destructive">
            {error}
          </p>
        ) : null}
      </div>
      {destination !== null || config?.phoneAlertedOnInput === true ? (
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-2.5 pt-1.5 pb-1">
          {destination !== null ? (
            <CardNote
              icon={
                <EnvironmentMachineIcon
                  kind={resolveEnvironmentMachineKind(config)}
                  className={NOTE_ICON_CLASS}
                  aria-hidden
                />
              }
            >
              {destination.project !== null && destination.environment !== null ? (
                <T>
                  Goes to{" "}
                  <Var>
                    <DestinationName name={destination.project} />
                  </Var>{" "}
                  on{" "}
                  <Var>
                    <DestinationName name={destination.environment} />
                  </Var>
                </T>
              ) : (
                <T>
                  Goes to{" "}
                  <Var>
                    <DestinationName name={destination.project ?? destination.environment ?? ""} />
                  </Var>
                </T>
              )}
            </CardNote>
          ) : null}
          {config?.phoneAlertedOnInput === true ? (
            <CardNote icon={<SmartphoneIcon className={NOTE_ICON_CLASS} aria-hidden />}>
              {messages(SECRET_REQUEST_PHONE_NOTE)}
            </CardNote>
          ) : null}
        </div>
      ) : null}
    </form>
  );
}

/** The variable's name before the value; the title above shows it whole when this is cut. */
function SecretVariablePrefix(props: { readonly prefix: string }) {
  return (
    <InputGroupAddon className="max-w-1/2 min-w-0 shrink-0">
      <p className="min-w-0 truncate border-e border-border pe-3 font-mono text-sm text-muted-foreground">
        {props.prefix}
      </p>
    </InputGroupAddon>
  );
}

function SecretRequestField(props: {
  readonly id: string;
  readonly input: SecretRequestInput;
  readonly label: string | undefined;
  readonly prefix: string | null;
  readonly value: string;
  readonly disabled: boolean;
  readonly invalid: boolean;
  readonly describedBy: string;
  readonly onChange: (value: string) => void;
}) {
  const { input } = props;
  const gt = useGT();
  const [revealed, setRevealed] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const masked = input.secret && !revealed;
  const toggleRevealed = () => {
    const field = inputRef.current;
    const start = field?.selectionStart ?? null;
    const end = field?.selectionEnd ?? null;
    flushSync(() => setRevealed((current) => !current));
    // After a click changes a focused input's type, Chromium moves the caret to the
    // start unless the new type is laid out before the selection is restored.
    field?.getBoundingClientRect();
    field?.setSelectionRange(start, end);
  };
  const control = (
    <InputGroup>
      {props.prefix !== null ? <SecretVariablePrefix prefix={props.prefix} /> : null}
      <InputGroupInput
        ref={inputRef}
        id={props.id}
        // A CSS-masked text field still exposes its value to screen readers.
        type={masked ? "password" : "text"}
        autoComplete="off"
        autoCorrect="off"
        autoCapitalize="off"
        spellCheck={false}
        data-1p-ignore
        data-lpignore="true"
        data-bwignore
        // Edge adds its own reveal button to password inputs; this field has its own toggle.
        className="[&_input::-ms-reveal]:hidden"
        placeholder={input.placeholder}
        value={props.value}
        disabled={props.disabled}
        aria-invalid={props.invalid || undefined}
        aria-describedby={props.describedBy}
        onChange={(event) => props.onChange(event.currentTarget.value)}
      />
      {input.secret ? (
        <InputGroupAddon align="inline-end">
          <Button
            type="button"
            size="icon-xs"
            variant="ghost"
            aria-label={gt`Show ${{ label: input.label }}`}
            aria-pressed={revealed}
            disabled={props.disabled}
            // Keep focus, and the caret, in the input.
            onMouseDown={(event) => event.preventDefault()}
            onClick={toggleRevealed}
          >
            {revealed ? <EyeOffIcon aria-hidden /> : <EyeIcon aria-hidden />}
          </Button>
        </InputGroupAddon>
      ) : null}
    </InputGroup>
  );
  if (props.label === undefined) return control;
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <label
        htmlFor={props.id}
        className="px-1 text-xs font-medium wrap-anywhere text-muted-foreground"
      >
        {props.label}
      </label>
      {control}
    </div>
  );
}
