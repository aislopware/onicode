import {
  SecretReference,
  type EnvironmentId,
  type SecretProviderConfig,
  type SecretProviderId,
  type SecretProviderItemSummaryResult,
  type SecretProviderKind,
} from "@onicode/contracts";
import { builtInSecretProviderDefinitions } from "@onicode/secret-provider-definitions/registry";
import { invalidSecretReferenceText } from "@onicode/client-runtime/secret-request";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import { hasFeatureFlag } from "@onicode/client-runtime/state/server";
import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { T, useGT, useMessages } from "gt-react";
import {
  TriangleAlertIcon as AlertTriangleIcon,
  CheckIcon,
  KeyRoundIcon,
  RefreshCwIcon,
  SearchIcon,
  TypeIcon,
} from "~/icons";
import { useId, useState, type ComponentProps, type ComponentType, type ReactNode } from "react";

import { useEnvironmentSettings } from "../../hooks/useSettings";
import { offersSecretProviderLifecycle, secretProvidersEnvironment } from "../../state/profileSync";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { BitwardenIcon, OnePasswordIcon } from "../Icons";
import { Button } from "../ui/button";
import { DraftInput } from "../ui/draft-input";
import { Input } from "../ui/input";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { SecretInput } from "./SecretInput";
import { buildVaultItemReference, classifySecretProvider } from "./SecretProviderDialog.logic";

export interface SecretSource {
  readonly id: SecretProviderId;
  readonly kind: SecretProviderKind;
  readonly label: string;
}

const NO_SECRET_SOURCES: ReadonlyArray<SecretSource> = [];
const STORED_VALUE = "__stored__";
const decodeSecretReference = Schema.decodeUnknownOption(SecretReference);

function sourceIconForKind(
  kind: SecretProviderKind | undefined,
): ComponentType<{ readonly className?: string }> {
  if (kind === "bitwarden") return BitwardenIcon;
  if (kind === "one_password") return OnePasswordIcon;
  return KeyRoundIcon;
}

/** Secret providers a setting can point at; empty when the environment cannot read references. */
export function useSecretSources(environmentId: EnvironmentId): ReadonlyArray<SecretSource> {
  const providers = useEnvironmentSettings(environmentId, (settings) => settings.secretProviders);
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => hasFeatureFlag(config, "secretProviders") && config?.secretReferences === true,
  );
  if (!supported) return NO_SECRET_SOURCES;
  return (Object.entries(providers) as Array<[SecretProviderId, SecretProviderConfig]>)
    .filter(([, config]) => classifySecretProvider(config).kind !== "unsupported")
    .map(([id, config]) => ({ id, kind: config.kind, label: config.label }));
}

function SourceIcon(props: { readonly icon: ComponentType<{ readonly className?: string }> }) {
  return <props.icon className="size-3.5 shrink-0" />;
}

function SourceLabel(props: {
  readonly icon: ComponentType<{ readonly className?: string }>;
  readonly label: string;
}) {
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <props.icon className="size-3.5 shrink-0" />
      <span className="truncate">{props.label}</span>
    </span>
  );
}

/** Picks Value (`null`) or one of `sources`; a `value` no longer among them stays listed. */
export function SecretSourceSelect(props: {
  readonly value: SecretProviderId | null;
  readonly sources: ReadonlyArray<
    Pick<SecretSource, "id" | "label"> & { readonly kind?: SecretProviderKind }
  >;
  readonly label: string;
  readonly disabled?: boolean;
  readonly onValueChange: (provider: SecretProviderId | null) => void;
}) {
  const gt = useGT();
  const { value, sources } = props;
  const selectedSource = value === null ? undefined : sources.find((source) => source.id === value);
  const known = value === null || selectedSource !== undefined;
  const title =
    value === null
      ? gt({ context: "secret source: a value typed in directly" })`Value`
      : (selectedSource?.label ?? value);
  return (
    <Select
      value={value ?? STORED_VALUE}
      onValueChange={(next) =>
        props.onValueChange(
          next === STORED_VALUE || next === null ? null : (next as SecretProviderId),
        )
      }
      {...(props.disabled === undefined ? {} : { disabled: props.disabled })}
    >
      <SelectTrigger
        size="sm"
        className="w-auto min-w-0 shrink-0"
        aria-label={gt`${{ label: props.label }} source`}
        title={title}
      >
        <SelectValue>
          <SourceIcon
            icon={
              value === null
                ? TypeIcon
                : known
                  ? sourceIconForKind(
                      selectedSource?.kind ?? ("one_password" as SecretProviderKind),
                    )
                  : KeyRoundIcon
            }
          />
        </SelectValue>
      </SelectTrigger>
      <SelectPopup align="start" alignItemWithTrigger={false}>
        <SelectItem value={STORED_VALUE}>
          <SourceLabel
            icon={TypeIcon}
            label={gt({ context: "secret source: a value typed in directly" })`Value`}
          />
        </SelectItem>
        {sources.map((source) => (
          <SelectItem key={source.id} value={source.id}>
            <SourceLabel
              icon={sourceIconForKind(source.kind ?? ("one_password" as SecretProviderKind))}
              label={source.label}
            />
          </SelectItem>
        ))}
        {known ? null : (
          <SelectItem value={value}>
            <SourceLabel icon={KeyRoundIcon} label={value} />
          </SelectItem>
        )}
      </SelectPopup>
    </Select>
  );
}

function SecretItemSearchButton(props: {
  readonly environmentId: EnvironmentId;
  readonly provider: SecretProviderId;
  readonly kind: SecretProviderKind;
  readonly label: string;
  readonly disabled?: boolean | undefined;
  readonly onPickReference: (reference: string) => void;
}) {
  const gt = useGT();
  const { environmentId, provider, kind } = props;
  const supported = useAtomValue(serverEnvironment.configValueAtom(environmentId), (config) =>
    offersSecretProviderLifecycle(config),
  );
  const canSearch = useAtomValue(
    secretProvidersEnvironment.searchItems.permissionAtom(environmentId),
  );
  const searchItems = useAtomCommand(secretProvidersEnvironment.searchItems, {
    reportFailure: false,
  });
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [searching, setSearching] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [items, setItems] = useState<ReadonlyArray<SecretProviderItemSummaryResult> | null>(null);

  if (!supported || !canSearch) return null;

  const runSearch = async () => {
    setSearching(true);
    setError(null);
    const result = await searchItems({
      environmentId,
      input: { providerId: provider, query: query.trim() },
    });
    setSearching(false);
    if (result._tag === "Success") {
      setItems(result.value.items);
    } else if (!isAtomCommandInterrupted(result)) {
      setError(String(squashAtomCommandFailure(result)));
    }
  };

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next);
        if (next && items === null && !searching) {
          void runSearch();
        }
      }}
    >
      <PopoverTrigger
        render={
          <Button
            type="button"
            size="icon-micro"
            variant="ghost-muted"
            disabled={props.disabled === true}
            aria-label={gt`Search vault items for ${{ label: props.label }}`}
            title={gt`Search vault items`}
          />
        }
      >
        <SearchIcon />
      </PopoverTrigger>
      <PopoverPopup align="end" width="md" padding="compact" resizes>
        <div className="space-y-2.5">
          <form
            className="flex items-center gap-1.5"
            onSubmit={(event) => {
              event.preventDefault();
              void runSearch();
            }}
          >
            <Input
              size="sm"
              placeholder={gt`Search vault items…`}
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              autoFocus
            />
            <Button type="submit" size="sm" variant="outline" disabled={searching}>
              {searching ? <Spinner size="sm" /> : <T>Search</T>}
            </Button>
          </form>

          {error ? (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          ) : null}

          {items !== null && items.length === 0 ? (
            <p className="py-2 text-xs text-muted-foreground">
              <T>No matching items found. Make sure the vault is unlocked.</T>
            </p>
          ) : null}

          {items !== null && items.length > 0 ? (
            <ul className="max-h-56 divide-y divide-border overflow-y-auto rounded-md border border-border">
              {items.map((item) => {
                const fields = item.fields.length > 0 ? item.fields : ["password"];
                return (
                  <li key={item.id} className="space-y-1.5 px-2.5 py-2">
                    <div className="min-w-0">
                      <p className="truncate text-xs font-medium text-foreground">{item.name}</p>
                      {item.username ? (
                        <p className="truncate text-2xs text-muted-foreground">{item.username}</p>
                      ) : null}
                    </div>
                    <div className="flex flex-wrap gap-1">
                      {fields.map((field) => (
                        <Button
                          key={field}
                          type="button"
                          size="xs"
                          variant="outline"
                          onClick={() => {
                            props.onPickReference(buildVaultItemReference(kind, item.id, field));
                            setOpen(false);
                          }}
                        >
                          {field}
                        </Button>
                      ))}
                    </div>
                  </li>
                );
              })}
            </ul>
          ) : null}
        </div>
      </PopoverPopup>
    </Popover>
  );
}

type SecretCheck =
  | { readonly status: "checking" }
  | { readonly status: "resolved" }
  | { readonly status: "failed"; readonly detail: string };

/** Asks the server to resolve the committed reference, so a typo shows here and not at provider start. */
function SecretCheckButton(props: {
  readonly environmentId: EnvironmentId;
  readonly secret: SecretReference;
  readonly label: string;
  readonly disabled?: boolean | undefined;
}) {
  const gt = useGT();
  const { environmentId, secret } = props;
  const supported = useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.secretSourceCheck === true,
  );
  const canCheck = useAtomValue(serverEnvironment.checkSecretSource.permissionAtom(environmentId));
  const checkSecretSource = useAtomCommand(serverEnvironment.checkSecretSource);
  const secretKey = `${secret.provider}\u0000${secret.reference}`;
  const [check, setCheck] = useState<{
    readonly secretKey: string;
    readonly state: SecretCheck;
  } | null>(null);
  const state = check?.secretKey === secretKey ? check.state : undefined;

  const run = async () => {
    const pending = { secretKey, state: { status: "checking" } } as const;
    setCheck(pending);
    const response = await checkSecretSource({ environmentId, input: { source: secret } });
    const next: SecretCheck =
      response._tag !== "Success"
        ? { status: "failed", detail: gt`Could not reach the server` }
        : response.value._tag === "Resolved"
          ? { status: "resolved" }
          : { status: "failed", detail: response.value.detail };
    setCheck((previous) => (previous === pending ? { secretKey, state: next } : previous));
  };

  if (!supported) return null;
  const description = !canCheck
    ? gt`You cannot check secrets on this environment`
    : state === undefined
      ? gt`Check that the secret resolves`
      : state.status === "checking"
        ? gt`Checking the secret`
        : state.status === "resolved"
          ? gt`Secret resolved`
          : state.detail;
  const unavailable = props.disabled === true || !canCheck || state?.status === "checking";
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          size="icon-micro"
          variant="ghost-muted"
          aria-disabled={unavailable || undefined}
          onClick={unavailable ? undefined : () => void run()}
          aria-label={
            state?.status === "failed"
              ? gt`${{ label: props.label }} failed: ${{ detail: state.detail }}`
              : state?.status === "resolved"
                ? gt`${{ label: props.label }} resolved`
                : props.label
          }
        >
          {state?.status === "checking" ? (
            <Spinner />
          ) : state?.status === "resolved" ? (
            <CheckIcon className="text-success-foreground" />
          ) : state?.status === "failed" ? (
            <AlertTriangleIcon className="text-destructive" />
          ) : (
            <RefreshCwIcon />
          )}
        </Button>
      }
      label={description}
    />
  );
}

type SecretSourceInputProps = Omit<ComponentProps<typeof SecretInput>, "value" | "children"> & {
  readonly value: string | SecretReference;
  /** Offers a check of the committed reference on this environment. */
  readonly environmentId?: EnvironmentId | undefined;
  readonly sources: ReadonlyArray<SecretSource>;
  readonly onSecretChange: (secret: SecretReference | undefined) => void;
  /** Whether the selected source and committed field can be saved or used. */
  readonly onValidityChange?: (valid: boolean) => void;
  /** Places the parts in the caller's layout; `source` is null when there is nothing to pick. */
  readonly children?: (parts: {
    readonly source: ReactNode;
    readonly value: ReactNode;
  }) => ReactNode;
};

/** A secret entered here, or read from a secret provider when one is configured. */
export function SecretSourceInput({
  value,
  environmentId,
  sources,
  onSecretChange,
  onValidityChange,
  children,
  ...rest
}: SecretSourceInputProps) {
  // A provider picked here applies once a reference for it is committed.
  const gt = useGT();
  const messages = useMessages();
  const [pendingProvider, setPendingProvider] = useState<SecretProviderId | null>(null);
  const [rejectedReference, setRejectedReference] = useState<string | null>(null);
  const rejectedReferenceErrorId = useId();
  const secret = typeof value === "string" ? undefined : value;
  const input = { ...rest, value: typeof value === "string" ? value : "" };
  const provider = pendingProvider ?? secret?.provider ?? null;
  const reference = secret !== undefined && secret.provider === provider ? secret.reference : "";
  const providerSource = sources.find((source) => source.id === provider);
  const definition = providerSource && builtInSecretProviderDefinitions.find(providerSource.kind);
  const label = input["aria-label"] ?? gt`Secret`;

  const commitReference = (next: string) => {
    if (provider === null) return;
    if (next.trim().length === 0) {
      setRejectedReference(null);
      onValidityChange?.(pendingProvider === null && secret !== undefined);
      if (pendingProvider === null && secret !== undefined) onSecretChange(undefined);
      return;
    }
    const decoded = decodeSecretReference({ provider, reference: next });
    if (Option.isNone(decoded) || definition?.isReference(decoded.value.reference) === false) {
      setRejectedReference(next);
      onValidityChange?.(false);
      return;
    }
    setRejectedReference(null);
    setPendingProvider(null);
    onValidityChange?.(true);
    onSecretChange(decoded.value);
  };

  const source =
    sources.length === 0 && provider === null ? null : (
      <SecretSourceSelect
        value={provider}
        sources={sources}
        label={label}
        onValueChange={(next) => {
          setRejectedReference(null);
          if (next === null) {
            setPendingProvider(null);
            onValidityChange?.(true);
            if (secret !== undefined) onSecretChange(undefined);
            return;
          }
          onValidityChange?.(next === secret?.provider);
          setPendingProvider(next === secret?.provider ? null : next);
        }}
      />
    );

  const valueField =
    provider === null ? (
      <SecretInput {...input} />
    ) : (
      <div className="flex min-w-0 flex-1 flex-col gap-1">
        <div className="flex min-w-0 items-center gap-1.5">
          <DraftInput
            {...(input.id !== undefined ? { id: input.id } : {})}
            size="sm"
            font="mono"
            className="min-w-0 flex-1"
            value={rejectedReference ?? reference}
            onCommit={commitReference}
            autoComplete="off"
            placeholder={definition?.referencePlaceholder}
            spellCheck={false}
            aria-label={gt`${{ label }} reference`}
            aria-invalid={rejectedReference !== null}
            aria-describedby={
              [
                input["aria-describedby"],
                rejectedReference !== null ? rejectedReferenceErrorId : null,
              ]
                .filter(Boolean)
                .join(" ") || undefined
            }
          />
          {environmentId !== undefined && providerSource !== undefined ? (
            <SecretItemSearchButton
              environmentId={environmentId}
              provider={provider}
              kind={providerSource.kind}
              label={label}
              disabled={input.disabled}
              onPickReference={commitReference}
            />
          ) : null}
          {environmentId !== undefined &&
          secret !== undefined &&
          pendingProvider === null &&
          rejectedReference === null ? (
            <SecretCheckButton
              environmentId={environmentId}
              secret={secret}
              label={gt`Check ${{ label }}`}
              disabled={input.disabled}
            />
          ) : null}
        </div>
        {rejectedReference !== null ? (
          <p id={rejectedReferenceErrorId} role="alert" className="text-2xs text-destructive">
            {definition
              ? invalidSecretReferenceText(definition.invalidReferenceMessage, messages)
              : gt`Enter a valid secret reference.`}
          </p>
        ) : null}
      </div>
    );

  if (children !== undefined) return children({ source, value: valueField });
  if (source === null) return valueField;
  return (
    <div className="flex min-w-0 flex-1 items-start gap-1.5">
      {source}
      {valueField}
    </div>
  );
}
