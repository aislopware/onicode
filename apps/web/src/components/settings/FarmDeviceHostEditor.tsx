import { thrownErrorMessage } from "@onicode/client-runtime/errors";
import { useAtomValue } from "@effect/atom-react";
import { useId, useState, type ReactNode } from "react";
import {
  isSecretReference,
  type DeviceFarmDiscoveredHub,
  type DeviceFarmIdentity,
  type EnvironmentId,
  type FarmDeviceHostConfig,
  type FarmIosMode,
  type SettingsSecretValue,
} from "@onicode/contracts";
import * as Cause from "effect/Cause";
import * as Option from "effect/Option";
import { AsyncResult, Atom } from "effect/reactivity";
import { XIcon } from "~/icons";
import { T, type M, useGT, useMessages, plural, part } from "gt-react";

import { deviceFarmDiscoverQuery, deviceFarmIdentityCheck } from "../../state/device";
import {
  environmentAtomList,
  environmentIdsKey,
} from "@onicode/client-runtime/state/environment-atom-list";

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
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Switch } from "../ui/switch";
import { SecretSourceInput, useSecretSources } from "./SecretSourceInput";
import {
  farmDeviceHostProblem,
  planFarmDeviceHostSave,
  type FarmHostEnvironment,
  type FarmTokenEntry,
} from "./farmDeviceHostsSettings.logic";

const failureMessage = (cause: Cause.Cause<unknown>, m: M) => {
  const error = Cause.squash(cause);
  return error instanceof Error ? (thrownErrorMessage(error, m) ?? error.message) : String(error);
};

const discoveredHubsAtom = environmentAtomList("web-farm-discovered-hubs", (environmentId) =>
  deviceFarmDiscoverQuery({ environmentId, input: {} }),
);

const NO_CHECK = Atom.make(AsyncResult.initial()).pipe(Atom.withLabel("farm-identity:none"));

function formatHubHost(hubUrl: string): string {
  return hubUrl.replace(/^https?:\/\//, "").replace(/\/+$/, "");
}

function defaultLabelForDiscovered(
  hub: DeviceFarmDiscoveredHub,
  gt: ReturnType<typeof useGT>,
): string {
  if (hub.source === "local" || hub.name === "local") return gt`Device Farm (local)`;
  if (hub.name && hub.name !== "default" && hub.name !== "FARM_HUB") return hub.name;
  return "Device Farm";
}

export function FarmDeviceHostEditor(props: {
  host: FarmDeviceHostConfig;
  isNew: boolean;
  environments: ReadonlyArray<FarmHostEnvironment>;
  busy: boolean;
  onSave: (host: FarmDeviceHostConfig, tokens: ReadonlyMap<EnvironmentId, FarmTokenEntry>) => void;
  onClose: () => void;
}) {
  const messages = useMessages();
  const gt = useGT();
  const [draft, setDraft] = useState(props.host);
  const [urlEdited, setUrlEdited] = useState(false);
  const [labelEdited, setLabelEdited] = useState(!props.isNew);
  const discoveredResults = useAtomValue(
    discoveredHubsAtom(
      environmentIdsKey(
        props.isNew ? props.environments.map((environment) => environment.environmentId) : [],
      ),
    ),
  );
  const discoveredHubs: Array<DeviceFarmDiscoveredHub> = [];
  const seenHubUrls = new Set<string>();
  for (const result of discoveredResults) {
    const found = Option.getOrUndefined(AsyncResult.value(result))?.hubs ?? [];
    for (const hub of found) {
      if (seenHubUrls.has(hub.hubUrl)) continue;
      seenHubUrls.add(hub.hubUrl);
      discoveredHubs.push(hub);
    }
  }
  const preferredDiscovered =
    discoveredHubs.find((hub) => hub.isDefault && hub.reachable) ??
    discoveredHubs.find((hub) => hub.reachable) ??
    discoveredHubs.find((hub) => hub.isDefault) ??
    discoveredHubs[0];
  const hubUrl = urlEdited || draft.hubUrl ? draft.hubUrl : (preferredDiscovered?.hubUrl ?? "");
  const label =
    urlEdited || labelEdited || !props.isNew || !preferredDiscovered
      ? draft.label
      : defaultLabelForDiscovered(preferredDiscovered, gt);

  const savedValue = (environment: FarmHostEnvironment) =>
    environment.hosts.find((host) => host.id === props.host.id)?.token ?? "";
  const savedToken = (environment: FarmHostEnvironment) => savedValue(environment) !== "";
  const [tokens, setTokens] = useState<ReadonlyMap<EnvironmentId, FarmTokenEntry>>(
    () =>
      new Map(
        props.environments.map((environment) => [
          environment.environmentId,
          savedToken(environment) ? { kind: "saved" } : { kind: "cleared" },
        ]),
      ),
  );
  const next: FarmDeviceHostConfig = {
    ...draft,
    label: label.trim(),
    hubUrl: hubUrl.trim().replace(/\/+$/, ""),
  };
  const checkUrl = farmDeviceHostProblem(next) === null ? next.hubUrl : null;
  const [invalidTokens, setInvalidTokens] = useState<ReadonlySet<EnvironmentId>>(new Set());
  const plan = planFarmDeviceHostSave(props.environments, next, tokens, messages);
  const problem =
    "problem" in plan
      ? plan.problem
      : invalidTokens.size > 0
        ? gt`Enter a valid secret reference.`
        : null;
  const several = props.environments.length > 1;
  const iosModeId = useId();

  const limit = (
    field: "maxLeases" | "maxLeaseMinutes",
    fieldLabel: string,
    min: number,
    max: number,
  ) => (
    <label className="block space-y-1.5">
      <span>{fieldLabel}</span>
      <Input
        type="number"
        min={min}
        max={max}
        value={Number.isNaN(draft[field]) ? "" : draft[field]}
        disabled={props.busy}
        onChange={(event) => {
          const value = event.target.valueAsNumber;
          setDraft((current) => ({ ...current, [field]: value }));
        }}
      />
    </label>
  );

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !props.busy) props.onClose();
      }}
    >
      <DialogPopup showCloseButton={!props.busy}>
        <form
          className="flex min-h-0 flex-col"
          onSubmit={(event) => {
            event.preventDefault();
            if (problem === null && !props.busy) props.onSave(next, tokens);
          }}
        >
          <DialogHeader>
            <DialogTitle>
              {props.isNew ? gt`Add Device Farm hub` : gt`Edit Device Farm hub`}
            </DialogTitle>
            <DialogDescription>
              {several
                ? gt`Each selected environment leases physical and virtual devices from your Device Farm hub and returns them when closed.`
                : gt`Lease physical phones, virtual iPhones, simulators, and emulators from your Device Farm hub.`}
            </DialogDescription>
          </DialogHeader>
          <DialogPanel>
            {props.isNew && discoveredHubs.length > 0 ? (
              <div className="space-y-1.5 text-sm">
                <span className="text-xs font-medium text-muted-foreground">
                  <T>Detected hubs on this machine</T>
                </span>
                <div className="flex flex-wrap gap-1.5">
                  {discoveredHubs.map((hub) => {
                    const selected = hubUrl.trim().replace(/\/+$/, "") === hub.hubUrl;
                    return (
                      <Button
                        key={hub.hubUrl}
                        type="button"
                        size="xs"
                        variant={selected ? "secondary" : "outline"}
                        disabled={props.busy}
                        onClick={() => {
                          setUrlEdited(true);
                          setDraft((current) => ({
                            ...current,
                            hubUrl: hub.hubUrl,
                            ...(labelEdited ? {} : { label: defaultLabelForDiscovered(hub, gt) }),
                          }));
                        }}
                      >
                        <span className="truncate">{formatHubHost(hub.hubUrl)}</span>
                        {hub.deviceCount !== undefined ? (
                          <span className="text-muted-foreground">
                            {gt`${plural({ count: hub.deviceCount }, { one: part`${{ count: hub.deviceCount }} device`, other: part`${{ count: hub.deviceCount }} devices` })}`}
                          </span>
                        ) : null}
                      </Button>
                    );
                  })}
                </div>
              </div>
            ) : null}
            <label className="block space-y-1.5 text-sm">
              <span>
                <T>Name</T>
              </span>
              <Input
                autoFocus
                required
                value={label}
                disabled={props.busy}
                onChange={(event) => {
                  const value = event.target.value;
                  setLabelEdited(true);
                  setDraft((current) => ({ ...current, label: value }));
                }}
              />
            </label>
            <label className="block space-y-1.5 text-sm">
              <span>
                <T>Hub URL</T>
              </span>
              <Input
                required
                type="url"
                placeholder="https://devicefarm.ts.example.dev"
                value={hubUrl}
                disabled={props.busy}
                onChange={(event) => {
                  const value = event.target.value;
                  setUrlEdited(true);
                  setDraft((current) => ({ ...current, hubUrl: value }));
                }}
              />
            </label>
            <div className="space-y-3">
              {props.environments.map((environment) => (
                <FarmTokenField
                  key={environment.environmentId}
                  environmentId={environment.environmentId}
                  hostId={props.isNew ? null : props.host.id}
                  hubUrl={checkUrl}
                  label={
                    several
                      ? gt`Bearer token (optional) · ${{ label: environment.label }}`
                      : gt`Bearer token (optional)`
                  }
                  token={tokens.get(environment.environmentId) ?? { kind: "cleared" }}
                  saved={savedValue(environment)}
                  busy={props.busy}
                  onChange={(token) =>
                    setTokens((current) => new Map(current).set(environment.environmentId, token))
                  }
                  onValidityChange={(valid) =>
                    setInvalidTokens((current) => {
                      const nextInvalid = new Set(current);
                      if (valid) nextInvalid.delete(environment.environmentId);
                      else nextInvalid.add(environment.environmentId);
                      return nextInvalid;
                    })
                  }
                />
              ))}
              <p className="text-xs text-muted-foreground">
                <T>
                  Leave blank when authenticating over Tailscale WhoIs or using the machine's{" "}
                  <code>farm</code> CLI config (<code>~/.config/farm/config.toml</code> or{" "}
                  <code>FARM_TOKEN</code>).
                </T>
              </p>
            </div>
            <div className="space-y-3 rounded-lg border border-border p-3 text-sm">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 space-y-0.5">
                  <div className="font-medium">
                    <T>Sticky leases</T>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    <T>Prefer re-leasing the same device across sessions when available.</T>
                  </p>
                </div>
                <Switch
                  checked={draft.sticky}
                  disabled={props.busy}
                  aria-label={gt`Sticky leases`}
                  onCheckedChange={(checked) =>
                    setDraft((current) => ({ ...current, sticky: Boolean(checked) }))
                  }
                />
              </div>
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0 space-y-0.5">
                  <div className="font-medium">
                    <T>Stop virtual devices on return</T>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    <T>
                      Shut down simulators, emulators, and virtual iPhones when returned to the
                      farm.
                    </T>
                  </p>
                </div>
                <Switch
                  checked={draft.stopOnRelease}
                  disabled={props.busy}
                  aria-label={gt`Stop virtual devices on return`}
                  onCheckedChange={(checked) =>
                    setDraft((current) => ({ ...current, stopOnRelease: Boolean(checked) }))
                  }
                />
              </div>
              <div className="flex items-center justify-between gap-3">
                <label htmlFor={iosModeId} className="min-w-0 space-y-0.5">
                  <div className="font-medium">
                    <T>iOS simulator boot</T>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    <T>Slim skips heavy Apple daemons for faster boot.</T>
                  </p>
                </label>
                <div className="w-36 shrink-0">
                  <Select<FarmIosMode>
                    value={draft.iosMode}
                    disabled={props.busy}
                    onValueChange={(value) => {
                      if (value === "slim" || value === "full") {
                        setDraft((current) => ({ ...current, iosMode: value }));
                      }
                    }}
                  >
                    <SelectTrigger id={iosModeId} size="sm">
                      <SelectValue>
                        {draft.iosMode === "slim" ? gt`Slim (faster)` : gt`Full`}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectPopup>
                      <SelectItem value="slim">{gt`Slim (faster)`}</SelectItem>
                      <SelectItem value="full">{gt`Full`}</SelectItem>
                    </SelectPopup>
                  </Select>
                </div>
              </div>
            </div>
            <div className="grid grid-cols-2 gap-3 text-sm">
              {limit("maxLeases", gt`Devices at once`, 1, 50)}
              {limit("maxLeaseMinutes", gt`Lease minutes`, 5, 1440)}
            </div>
            <p className="text-xs text-muted-foreground">
              {props.isNew
                ? gt`Active leases renew up to the lease limit and then return to the farm.`
                : gt`Active leases renew up to the lease limit and then return to the farm. Saving restarts this host, which returns its active leases.`}
            </p>
            {problem === null || !hubUrl ? null : (
              <p className="text-xs text-destructive" role="alert">
                {problem}
              </p>
            )}
          </DialogPanel>
          <DialogFooter>
            <Button type="button" variant="ghost" disabled={props.busy} onClick={props.onClose}>
              <T>Cancel</T>
            </Button>
            <Button type="submit" disabled={props.busy || problem !== null}>
              {props.busy ? <Spinner size="xs" /> : null} <T>Save hub</T>
            </Button>
          </DialogFooter>
        </form>
      </DialogPopup>
    </Dialog>
  );
}

function describeIdentity(identity: DeviceFarmIdentity, gt: ReturnType<typeof useGT>): string {
  const parts: Array<string> = [
    identity.role
      ? gt`Connected as ${{ principal: identity.signedInAs }} (${{ role: identity.role }})`
      : gt`Connected as ${{ principal: identity.signedInAs }}`,
  ];
  if (identity.tokenSource === "none") parts.push(gt`Tailscale WhoIs`);
  else if (identity.tokenSource === "config") parts.push(gt`farm CLI config`);
  else if (identity.tokenSource === "env") parts.push("FARM_TOKEN");
  else if (identity.tokenSource === "local") parts.push(gt`local daemon`);
  if (identity.hubVersion) parts.push(`v${identity.hubVersion}`);
  if (identity.onlineDeviceCount !== undefined) {
    parts.push(
      gt`${plural({ count: identity.onlineDeviceCount }, { one: part`${{ count: identity.onlineDeviceCount }} device online`, other: part`${{ count: identity.onlineDeviceCount }} devices online` })}`,
    );
  }
  return parts.join(" · ");
}

function FarmTokenField(props: {
  environmentId: EnvironmentId;
  hostId: string | null;
  hubUrl: string | null;
  label: ReactNode;
  token: FarmTokenEntry;
  saved: SettingsSecretValue;
  busy: boolean;
  onChange: (token: FarmTokenEntry) => void;
  onValidityChange: (valid: boolean) => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const id = useId();
  const sources = useSecretSources(props.environmentId);
  const [inputKey, setInputKey] = useState(0);
  const savedLiteral = typeof props.saved === "string" && props.saved !== "";
  const entered =
    props.token.kind !== "new"
      ? ""
      : typeof props.token.value === "string"
        ? props.token.value.trim()
        : props.token.value;
  const check = useAtomValue(
    props.hubUrl === null
      ? NO_CHECK
      : deviceFarmIdentityCheck({
          environmentId: props.environmentId,
          input: {
            hubUrl: props.hubUrl,
            ...(entered
              ? { token: entered }
              : props.token.kind === "saved" && props.hostId !== null
                ? { hostId: props.hostId }
                : {}),
          },
        }),
  );
  const identity = AsyncResult.isSuccess(check) ? check.value : null;
  const status =
    props.hubUrl === null ? null : check._tag === "Initial" || check.waiting ? (
      <span className="text-muted-foreground">
        <T>Checking hub…</T>
      </span>
    ) : identity ? (
      <span className="inline-flex items-center gap-1.5 text-foreground">
        <span className="size-1.5 shrink-0 rounded-full bg-success" aria-hidden="true" />
        <span>{describeIdentity(identity, gt)}</span>
      </span>
    ) : AsyncResult.isFailure(check) ? (
      <span className="text-destructive">{failureMessage(check.cause, messages)}</span>
    ) : null;
  return (
    <div className="space-y-1.5 text-sm">
      <label htmlFor={id} className="block">
        {props.label}
      </label>
      <div className="flex items-center gap-2">
        <SecretSourceInput
          key={inputKey}
          id={id}
          aria-label={gt`Bearer token`}
          environmentId={props.environmentId}
          className="min-w-0 flex-1"
          configured={props.token.kind === "saved" && typeof props.saved === "string"}
          value={
            props.token.kind === "new"
              ? props.token.value
              : props.token.kind === "saved" && isSecretReference(props.saved)
                ? props.saved
                : ""
          }
          sources={sources}
          onValidityChange={props.onValidityChange}
          onSecretChange={(secret) =>
            props.onChange(
              secret
                ? { kind: "new", value: secret }
                : savedLiteral
                  ? { kind: "saved" }
                  : { kind: "cleared" },
            )
          }
          disabled={props.busy}
          onChange={(event) => {
            const value = event.target.value;
            props.onChange(
              value
                ? { kind: "new", value }
                : savedLiteral
                  ? { kind: "saved" }
                  : { kind: "cleared" },
            );
          }}
        />
        {props.token.kind !== "cleared" ? (
          <Button
            type="button"
            size="icon-sm"
            variant="ghost-destructive"
            aria-label={gt`Clear bearer token`}
            disabled={props.busy}
            onClick={() => {
              props.onChange({ kind: "cleared" });
              props.onValidityChange(true);
              setInputKey((key) => key + 1);
            }}
          >
            <XIcon className="size-3.5" />
          </Button>
        ) : null}
      </div>
      {status ? <p className="text-xs">{status}</p> : null}
    </div>
  );
}
