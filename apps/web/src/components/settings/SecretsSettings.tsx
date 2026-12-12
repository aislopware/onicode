import { useAtomValue } from "@effect/atom-react";
import {
  connectionRouteId,
  connectionRouteKind,
  connectionRoutes,
} from "@onicode/client-runtime/connection";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@onicode/client-runtime/state/runtime";
import type {
  EnvironmentId,
  SecretProviderConfig,
  SecretProviderId,
  SecretProviderStatusResult,
} from "@onicode/contracts";
import * as Option from "effect/Option";
import { KeyRoundIcon, LockIcon, PlusIcon, RefreshCwIcon, TriangleAlertIcon } from "~/icons";
import { useEffect, useEffectEvent, useState } from "react";
import { T, useGT, useMessages, Var } from "gt-react";

import { useEnvironmentSettings, useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { type EnvironmentPresentation } from "../../state/environments";
import { offersSecretProviderLifecycle, secretProvidersEnvironment } from "../../state/profileSync";
import { useEnvironmentSessionState, usePreparedConnection } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { BitwardenIcon, OnePasswordIcon, type Icon } from "../Icons";
import {
  AlertDialog,
  AlertDialogClose,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogPopup,
  AlertDialogTitle,
} from "../ui/alert-dialog";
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
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { SecretProviderDialog } from "./SecretProviderDialog";
import {
  classifySecretProvider,
  isInsecureBitwardenTransportUrl,
  type SupportedSecretProviderKind,
} from "./SecretProviderDialog.logic";
import { secretProviderUses, secretsSettingsState } from "./SecretsSettings.logic";
import {
  classifyProviderEnvironmentAccess,
  resolveRemoteOperateAccess,
} from "./ProviderSettingsPanel.logic";
import { useSettingsScope } from "./SettingsScopeContext";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { SyncedProfileStatusBar } from "./SyncedProfileStatusBar";
import { useSearchableSetting } from "./settingsSearch";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { ZeroExposureBrokerSection } from "./ZeroExposureBrokerSection";

const SECRET_PROVIDER_KINDS: Readonly<
  Record<string, { readonly name: string; readonly icon: Icon }>
> = {
  one_password: { name: "1Password", icon: OnePasswordIcon },
  bitwarden: { name: "Bitwarden", icon: BitwardenIcon },
};

export function SecretsSettingsPanel() {
  const gt = useGT();
  const setting = useSearchableSetting();
  const { scope, environment, connectedEnvironments } = useSettingsScope();
  const [runtimeEnvId, setRuntimeEnvId] = useState<EnvironmentId | null>(null);
  const activeEnvironment =
    (runtimeEnvId !== null
      ? connectedEnvironments.find((candidate) => candidate.environmentId === runtimeEnvId)
      : undefined) ?? environment;
  const state = secretsSettingsState(activeEnvironment);
  return (
    <SettingsPageContainer>
      {activeEnvironment ? (
        <SyncedProfileStatusBar
          selectedEnvironmentId={activeEnvironment.environmentId}
          onSelectEnvironmentId={setRuntimeEnvId}
          approvalNamespaces={["secret-provider"]}
          runtimeSelectorLabel={gt`Vault session:`}
        />
      ) : null}
      {activeEnvironment && state === "disabled" ? (
        <SettingsSection {...setting("secret-providers")}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>
              Secret providers are turned off on <Var>{activeEnvironment.label}</Var>.
            </T>
          </p>
        </SettingsSection>
      ) : activeEnvironment && state === "outdated" ? (
        <SettingsSection {...setting("secret-providers")}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>
              Update Onicode on <Var>{activeEnvironment.label}</Var> to manage its secret providers.
            </T>
          </p>
        </SettingsSection>
      ) : activeEnvironment && state === "ready" ? (
        <EnvironmentSecretProviders
          key={activeEnvironment.environmentId}
          environment={activeEnvironment}
          projectScoped={scope.kind === "project" || scope.kind === "checkout"}
        />
      ) : (
        <SettingsSection {...setting("secret-providers")}>
          <p className="px-4 py-3 text-sm text-muted-foreground">
            <T>
              Connect an environment to manage the secret providers its provider variables read
              from.
            </T>
          </p>
        </SettingsSection>
      )}
    </SettingsPageContainer>
  );
}

function EnvironmentSecretProviders({
  environment,
  projectScoped,
}: {
  readonly environment: EnvironmentPresentation;
  readonly projectScoped: boolean;
}) {
  const setting = useSearchableSetting();
  const gt = useGT();
  const environmentId = environment.environmentId;
  const sessionState = useEnvironmentSessionState(environmentId);
  // The server requires the same grant for secret providers as for provider settings.
  const access = classifyProviderEnvironmentAccess({
    connectionPhase: environment.connection.phase,
    hasServerConfig: environment.serverConfig !== null,
    operateAccess: resolveRemoteOperateAccess({
      session: sessionState.data,
      isPending: sessionState.isPending,
      hasError: sessionState.hasError,
    }),
  });
  const readOnly = access.kind !== "editable" || projectScoped;
  const supportsLifecycle = offersSecretProviderLifecycle(environment.serverConfig);
  const providers = useEnvironmentSettings(environmentId, (settings) => settings.secretProviders);
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [dialog, setDialog] = useState<
    null | { readonly mode: "add" } | { readonly mode: "edit"; readonly id: SecretProviderId }
  >(null);
  const entries = Object.entries(providers) as Array<[SecretProviderId, SecretProviderConfig]>;
  const editingConfig = dialog?.mode === "edit" ? providers[dialog.id] : undefined;
  const editing =
    dialog?.mode === "edit" && editingConfig !== undefined
      ? { id: dialog.id, config: editingConfig }
      : undefined;
  return (
    <>
      <SettingsSection
        {...setting("secret-providers")}
        headerAction={
          !readOnly ? (
            <Button size="xs" variant="outline" onClick={() => setDialog({ mode: "add" })}>
              <PlusIcon className="size-3" aria-hidden />
              <T>Add provider</T>
            </Button>
          ) : null
        }
      >
        {projectScoped ? (
          <p className="px-4 pt-3 text-xs text-muted-foreground">
            <T>Environment-wide setting. Select an environment to change it.</T>
          </p>
        ) : null}
        {entries.length === 0 ? (
          <SettingsRow
            title={gt`No secret providers configured.`}
            description={gt`Add a 1Password or Bitwarden vault, then pick it as the source of a provider variable or relay credential.`}
          />
        ) : (
          entries.map(([id, config]) => {
            const classified = classifySecretProvider(config);
            const kind =
              classified.kind === "unsupported"
                ? undefined
                : SECRET_PROVIDER_KINDS[classified.kind];
            return (
              <SettingsRow
                key={id}
                title={
                  <span className="flex min-w-0 items-center gap-2">
                    {kind ? (
                      <kind.icon className="size-4.5 shrink-0 text-foreground/80" aria-hidden />
                    ) : null}
                    <span className="min-w-0 wrap-anywhere">{config.label}</span>
                  </span>
                }
                description={
                  classified.kind === "one_password" && kind ? (
                    <span className="flex min-w-0 items-center gap-1">
                      <span className="shrink-0">{kind.name} ·</span>
                      <RedactedSensitiveText
                        value={classified.account}
                        ariaLabel={gt`Toggle account visibility`}
                        revealTooltip={gt`Click to reveal account`}
                        hideTooltip={gt`Click to hide account`}
                        className="max-w-full truncate"
                      />
                    </span>
                  ) : classified.kind === "bitwarden" && kind ? (
                    <span className="flex min-w-0 flex-wrap items-center gap-1">
                      <span className="shrink-0">{kind.name}</span>
                      {classified.account ? (
                        <>
                          <span className="shrink-0">·</span>
                          <RedactedSensitiveText
                            value={classified.account}
                            ariaLabel={gt`Toggle account visibility`}
                            revealTooltip={gt`Click to reveal account`}
                            hideTooltip={gt`Click to hide account`}
                            className="max-w-full truncate"
                          />
                        </>
                      ) : null}
                      {classified.serverUrl ? (
                        <>
                          <span className="shrink-0">·</span>
                          <span className="truncate font-mono text-xs">{classified.serverUrl}</span>
                        </>
                      ) : null}
                    </span>
                  ) : (
                    gt`Unsupported provider (${{ kind: config.kind }})`
                  )
                }
                status={
                  supportsLifecycle && classified.kind !== "unsupported" ? (
                    <SecretProviderLifecycleBar
                      environment={environment}
                      providerId={id}
                      providerLabel={config.label}
                      kind={classified.kind}
                      readOnly={readOnly}
                    />
                  ) : undefined
                }
                control={
                  !readOnly ? (
                    <div className="flex items-center gap-1">
                      {kind ? (
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => setDialog({ mode: "edit", id })}
                        >
                          <T>Edit</T>
                        </Button>
                      ) : null}
                      <RemoveSecretProviderButton
                        environmentId={environmentId}
                        id={id}
                        label={config.label}
                        onConfirm={() => updateSettings({ secretProviders: { [id]: null } })}
                      />
                    </div>
                  ) : null
                }
              />
            );
          })
        )}
      </SettingsSection>
      {environment.serverConfig?.environment.capabilities.secretBroker === true ? (
        <ZeroExposureBrokerSection environmentId={environmentId} readOnly={readOnly} />
      ) : null}
      {dialog !== null && !readOnly && (dialog.mode === "add" || editing !== undefined) ? (
        <SecretProviderDialog
          onClose={() => setDialog(null)}
          environmentId={environmentId}
          environmentLabel={environment.label}
          existingIds={new Set(Object.keys(providers))}
          {...(editing === undefined ? {} : { existing: editing })}
        />
      ) : null}
    </>
  );
}

function secretProviderStatusBadgeVariant(state: SecretProviderStatusResult["state"]) {
  switch (state) {
    case "ready":
      return "success" as const;
    case "locked":
      return "warning" as const;
    case "unauthenticated":
      return "outline" as const;
    case "cli_missing":
    case "error":
      return "error" as const;
  }
}

function SecretProviderLifecycleBar({
  environment,
  providerId,
  providerLabel,
  kind,
  readOnly,
}: {
  readonly environment: EnvironmentPresentation;
  readonly providerId: SecretProviderId;
  readonly providerLabel: string;
  readonly kind: SupportedSecretProviderKind;
  readonly readOnly: boolean;
}) {
  const gt = useGT();
  const environmentId = environment.environmentId;
  const environmentLabel = environment.label;
  const prepared = usePreparedConnection(environmentId);
  const activeRoute = (() => {
    if (!Option.isSome(prepared)) return null;
    const activeId = connectionRouteId(prepared.value.target);
    return (
      connectionRoutes(environment.entry).find(
        (route) => connectionRouteId(route.target) === activeId,
      ) ?? null
    );
  })();
  const activeRouteKind = activeRoute === null ? null : connectionRouteKind(activeRoute);
  const httpBaseUrl = Option.isSome(prepared) ? prepared.value.httpBaseUrl : environment.displayUrl;
  const insecureTransport = isInsecureBitwardenTransportUrl(httpBaseUrl, {
    isTailscaleRoute: activeRouteKind === "tailnet",
    isSshTunnel:
      activeRouteKind === "ssh" ||
      (Option.isSome(prepared)
        ? prepared.value.target._tag === "SshConnectionTarget"
        : environment.entry.target._tag === "SshConnectionTarget"),
  });

  const canStatus = useAtomValue(secretProvidersEnvironment.status.permissionAtom(environmentId));
  const canAuthenticate = useAtomValue(
    secretProvidersEnvironment.authenticate.permissionAtom(environmentId),
  );
  const canUnlock = useAtomValue(secretProvidersEnvironment.unlock.permissionAtom(environmentId));
  const canLock = useAtomValue(secretProvidersEnvironment.lock.permissionAtom(environmentId));

  const fetchStatus = useAtomCommand(secretProvidersEnvironment.status, { reportFailure: false });
  const lockVault = useAtomCommand(secretProvidersEnvironment.lock, { reportFailure: false });

  const [status, setStatus] = useState<SecretProviderStatusResult | null>(null);
  const [statusError, setStatusError] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [locking, setLocking] = useState(false);
  const [authDialogOpen, setAuthDialogOpen] = useState(false);
  const [unlockDialogOpen, setUnlockDialogOpen] = useState(false);

  const refreshStatus = async () => {
    if (!canStatus) return;
    setChecking(true);
    setStatusError(null);
    const result = await fetchStatus({ environmentId, input: { providerId } });
    setChecking(false);
    if (result._tag === "Success") {
      setStatus(result.value);
    } else if (!isAtomCommandInterrupted(result)) {
      setStatusError(String(squashAtomCommandFailure(result)));
    }
  };

  const loadInitialStatus = useEffectEvent(
    (envId: EnvironmentId, provId: SecretProviderId, isCancelled: () => boolean) => {
      void fetchStatus({ environmentId: envId, input: { providerId: provId } }).then((result) => {
        if (isCancelled()) return;
        if (result._tag === "Success") {
          setStatus(result.value);
          setStatusError(null);
        } else if (!isAtomCommandInterrupted(result)) {
          setStatusError(String(squashAtomCommandFailure(result)));
        }
      });
    },
  );

  // oxlint-disable-next-line onicode/no-unreasoned-state-sync -- queries live status from the remote secret provider CLI on mount
  useEffect(() => {
    if (!canStatus) return;
    let cancelled = false;
    loadInitialStatus(environmentId, providerId, () => cancelled);
    return () => {
      cancelled = true;
    };
  }, [canStatus, environmentId, providerId]);

  const handleLock = async () => {
    setLocking(true);
    const result = await lockVault({ environmentId, input: { providerId } });
    setLocking(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        toastManager.add({
          type: "error",
          title: gt`Could not lock ${{ label: providerLabel }}`,
          description: String(squashAtomCommandFailure(result)),
        });
      }
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Locked ${{ label: providerLabel }}`,
    });
    void refreshStatus();
  };

  const stateLabel =
    status === null
      ? null
      : status.state === "ready"
        ? kind === "bitwarden"
          ? gt`Unlocked`
          : gt`Ready`
        : status.state === "locked"
          ? gt`Locked`
          : status.state === "unauthenticated"
            ? gt`Not signed in`
            : status.state === "cli_missing"
              ? gt`CLI missing`
              : gt`Error`;

  const authenticateButton = (
    <Button
      size="xs"
      variant="outline"
      disabled={insecureTransport || checking}
      onClick={() => setAuthDialogOpen(true)}
    >
      <T>Sign in (API key)</T>
    </Button>
  );

  const unlockButton = (
    <Button
      size="xs"
      variant="outline"
      disabled={insecureTransport || !canUnlock || checking}
      onClick={() => setUnlockDialogOpen(true)}
    >
      <KeyRoundIcon className="size-3" />
      <T>Unlock</T>
    </Button>
  );

  return (
    <div className="mt-1.5 space-y-1.5">
      <div className="flex flex-wrap items-center gap-1.5">
        {status !== null && stateLabel !== null ? (
          <Badge variant={secretProviderStatusBadgeVariant(status.state)} size="sm">
            {stateLabel}
          </Badge>
        ) : checking ? (
          <span className="inline-flex items-center gap-1 text-xs text-muted-foreground">
            <Spinner size="sm" />
            <T>Checking status…</T>
          </span>
        ) : null}

        {status?.message ? (
          <span className="text-xs text-muted-foreground">{status.message}</span>
        ) : statusError ? (
          <span className="text-xs text-destructive-foreground">{statusError}</span>
        ) : null}

        {canStatus ? (
          <Button
            size="xs"
            variant="ghost"
            disabled={checking}
            onClick={() => void refreshStatus()}
            aria-label={gt`Refresh ${{ label: providerLabel }} status`}
          >
            <RefreshCwIcon className="size-3" />
            <T>Check status</T>
          </Button>
        ) : null}

        {kind === "bitwarden" && !readOnly ? (
          <>
            {canAuthenticate ? (
              insecureTransport ? (
                <SharedTooltipTrigger
                  render={<span className="inline-flex" />}
                  label={gt`Signing in with a Bitwarden API key is disabled over plaintext non-loopback connections (ws://).`}
                >
                  {authenticateButton}
                </SharedTooltipTrigger>
              ) : (
                authenticateButton
              )
            ) : null}
            {status?.state === "ready" ? (
              canLock ? (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={locking}
                  onClick={() => void handleLock()}
                >
                  <LockIcon className="size-3" />
                  <T>Lock</T>
                </Button>
              ) : null
            ) : canUnlock ? (
              insecureTransport ? (
                <SharedTooltipTrigger
                  render={<span className="inline-flex" />}
                  label={gt`Unlocking with a master password is disabled over plaintext non-loopback connections (ws://).`}
                >
                  {unlockButton}
                </SharedTooltipTrigger>
              ) : (
                unlockButton
              )
            ) : null}
          </>
        ) : null}
      </div>

      {kind === "bitwarden" && !readOnly && insecureTransport ? (
        <p className="flex items-start gap-1.5 text-xs text-warning-foreground">
          <TriangleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
          <span>
            <T>
              Signing in to or unlocking <Var>{providerLabel}</Var> is disabled over plaintext
              non-loopback connections (ws://). Connect to <Var>{environmentLabel}</Var> over HTTPS,
              Tailscale, or an SSH tunnel to continue.
            </T>
          </span>
        </p>
      ) : null}

      {authDialogOpen ? (
        <BitwardenAuthenticateDialog
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          providerId={providerId}
          providerLabel={providerLabel}
          insecureTransport={insecureTransport}
          onClose={() => setAuthDialogOpen(false)}
          onAuthenticated={() => {
            setAuthDialogOpen(false);
            void refreshStatus();
          }}
        />
      ) : null}

      {unlockDialogOpen ? (
        <BitwardenUnlockDialog
          environmentId={environmentId}
          environmentLabel={environmentLabel}
          providerId={providerId}
          providerLabel={providerLabel}
          insecureTransport={insecureTransport}
          onClose={() => setUnlockDialogOpen(false)}
          onUnlocked={() => {
            setUnlockDialogOpen(false);
            void refreshStatus();
          }}
        />
      ) : null}
    </div>
  );
}

function BitwardenAuthenticateDialog({
  environmentId,
  environmentLabel,
  providerId,
  providerLabel,
  insecureTransport,
  onClose,
  onAuthenticated,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly providerId: SecretProviderId;
  readonly providerLabel: string;
  readonly insecureTransport: boolean;
  readonly onClose: () => void;
  readonly onAuthenticated: () => void;
}) {
  const gt = useGT();
  const authenticate = useAtomCommand(secretProvidersEnvironment.authenticate, {
    reportFailure: false,
  });
  const [clientId, setClientId] = useState("");
  const [clientSecret, setClientSecret] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canSubmit =
    !insecureTransport &&
    !submitting &&
    clientId.trim().length > 0 &&
    clientSecret.trim().length > 0;

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    const result = await authenticate({
      environmentId,
      input: {
        providerId,
        clientId: clientId.trim(),
        clientSecret: clientSecret.trim(),
      },
    });
    setSubmitting(false);
    setClientId("");
    setClientSecret("");
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setError(String(squashAtomCommandFailure(result)));
      }
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Authenticated ${{ label: providerLabel }} on ${{ machine: environmentLabel }}`,
    });
    onAuthenticated();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !submitting) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>
              Sign in to <Var>{providerLabel}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Authenticate the headless Bitwarden CLI on <Var>{environmentLabel}</Var> using your
              personal API key. Credentials are passed directly to the server and never synced.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="bitwarden-auth-form"
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSubmit();
            }}
          >
            {insecureTransport ? (
              <p role="alert" className="text-xs text-warning-foreground">
                <T>
                  Signing in with a Bitwarden API key requires localhost, HTTPS, Tailscale, or an
                  SSH tunnel.
                </T>
              </p>
            ) : null}
            <div className="grid gap-1.5">
              <Label htmlFor="bitwarden-client-id">
                <T>Client ID</T>
              </Label>
              <Input
                id="bitwarden-client-id"
                type="password"
                autoComplete="off"
                placeholder="user.xxxxxxxx-xxxx-xxxx-xxxx-xxxxxxxxxxxx"
                value={clientId}
                onChange={(event) => setClientId(event.target.value)}
                disabled={submitting || insecureTransport}
                autoFocus
              />
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="bitwarden-client-secret">
                <T>Client secret</T>
              </Label>
              <Input
                id="bitwarden-client-secret"
                type="password"
                autoComplete="off"
                value={clientSecret}
                onChange={(event) => setClientSecret(event.target.value)}
                disabled={submitting || insecureTransport}
              />
            </div>
            {error ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" disabled={submitting} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form="bitwarden-auth-form" disabled={!canSubmit}>
            {submitting ? <Spinner size="sm" /> : null}
            <T>Sign in</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function BitwardenUnlockDialog({
  environmentId,
  environmentLabel,
  providerId,
  providerLabel,
  insecureTransport,
  onClose,
  onUnlocked,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly providerId: SecretProviderId;
  readonly providerLabel: string;
  readonly insecureTransport: boolean;
  readonly onClose: () => void;
  readonly onUnlocked: () => void;
}) {
  const gt = useGT();
  const unlock = useAtomCommand(secretProvidersEnvironment.unlock, { reportFailure: false });
  const [masterPassword, setMasterPassword] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const canSubmit = !insecureTransport && !submitting && masterPassword.length > 0;

  const handleSubmit = async () => {
    if (!canSubmit) return;
    setSubmitting(true);
    setError(null);
    const password = masterPassword;
    setMasterPassword("");
    const result = await unlock({
      environmentId,
      input: { providerId, masterPassword: password },
    });
    setSubmitting(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        setError(String(squashAtomCommandFailure(result)));
      }
      return;
    }
    toastManager.add({
      type: "success",
      title: gt`Unlocked ${{ label: providerLabel }} on ${{ machine: environmentLabel }}`,
    });
    onUnlocked();
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open && !submitting) {
          setMasterPassword("");
          onClose();
        }
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            <T>
              Unlock <Var>{providerLabel}</Var>
            </T>
          </DialogTitle>
          <DialogDescription>
            <T>
              Enter your Bitwarden master password to unlock the vault session in memory on{" "}
              <Var>{environmentLabel}</Var>. Your password is never persisted.
            </T>
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="bitwarden-unlock-form"
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              void handleSubmit();
            }}
          >
            {insecureTransport ? (
              <p role="alert" className="text-xs text-warning-foreground">
                <T>
                  Unlocking with a Bitwarden master password requires localhost, HTTPS, Tailscale,
                  or an SSH tunnel.
                </T>
              </p>
            ) : null}
            <div className="grid gap-1.5">
              <Label htmlFor="bitwarden-master-password">
                <T>Master password</T>
              </Label>
              <Input
                id="bitwarden-master-password"
                type="password"
                autoComplete="current-password"
                value={masterPassword}
                onChange={(event) => setMasterPassword(event.target.value)}
                disabled={submitting || insecureTransport}
                autoFocus
              />
            </div>
            {error ? (
              <p role="alert" className="text-xs text-destructive">
                {error}
              </p>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" disabled={submitting} onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button type="submit" form="bitwarden-unlock-form" disabled={!canSubmit}>
            {submitting ? <Spinner size="sm" /> : null}
            <T>Unlock vault</T>
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}

function RemoveSecretProviderButton({
  environmentId,
  id,
  label,
  onConfirm,
}: {
  readonly environmentId: EnvironmentId;
  readonly id: SecretProviderId;
  readonly label: string;
  readonly onConfirm: () => void;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button size="xs" variant="ghost" onClick={() => setOpen(true)}>
        <T>Remove</T>
      </Button>
      <AlertDialog open={open} onOpenChange={setOpen}>
        <AlertDialogPopup>
          <AlertDialogHeader>
            <AlertDialogTitle>
              <T>
                Remove <Var>{label}</Var>?
              </T>
            </AlertDialogTitle>
            <SecretProviderUses environmentId={environmentId} id={id} label={label} />
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogClose render={<Button variant="outline" />}>
              <T>Cancel</T>
            </AlertDialogClose>
            <Button
              variant="destructive"
              onClick={() => {
                setOpen(false);
                onConfirm();
              }}
            >
              <T>Remove provider</T>
            </Button>
          </AlertDialogFooter>
        </AlertDialogPopup>
      </AlertDialog>
    </>
  );
}

function SecretProviderUses({
  environmentId,
  id,
  label,
}: {
  readonly environmentId: EnvironmentId;
  readonly id: SecretProviderId;
  readonly label: string;
}) {
  const messages = useMessages();
  const uses = secretProviderUses(useEnvironmentSettings(environmentId), id, messages);
  if (uses.length === 0) {
    return (
      <AlertDialogDescription>
        <T>
          Nothing reads from <Var>{label}</Var>. The secrets themselves are untouched.
        </T>
      </AlertDialogDescription>
    );
  }
  return (
    <>
      <AlertDialogDescription>
        <T>
          These read from <Var>{label}</Var> and will be unset. The secrets themselves are
          untouched.
        </T>
      </AlertDialogDescription>
      <ul className="max-h-48 list-disc space-y-0.5 overflow-y-auto ps-5 text-sm wrap-anywhere">
        {uses.map((use) => (
          <li key={use.id}>{use.label}</li>
        ))}
      </ul>
    </>
  );
}
