import type { EnvironmentId, SecretProviderConfig, SecretProviderId } from "@onicode/contracts";
import * as Result from "effect/Result";
import { useState } from "react";
import { T, useGT, useMessages, Var } from "gt-react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { BitwardenIcon, OnePasswordIcon } from "../Icons";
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
import { Toggle, ToggleGroup } from "../ui/toggle-group";
import {
  draftFromSecretProvider,
  secretProviderFromDraft,
  type SecretProviderDraft,
  type SupportedSecretProviderKind,
} from "./SecretProviderDialog.logic";

/** Mounted per open, so each open starts from a fresh draft. */
export function SecretProviderDialog({
  onClose,
  environmentId,
  environmentLabel,
  existingIds,
  existing,
}: {
  readonly onClose: () => void;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly existingIds: ReadonlySet<string>;
  readonly existing?: { readonly id: SecretProviderId; readonly config: SecretProviderConfig };
}) {
  const messages = useMessages();
  const gt = useGT();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [draft, setDraft] = useState<SecretProviderDraft>(
    existing
      ? draftFromSecretProvider(existing.config)
      : { kind: "one_password", name: "", account: "", serverUrl: "" },
  );
  const [submitted, setSubmitted] = useState(false);
  const kind: SupportedSecretProviderKind = draft.kind ?? "one_password";
  const result = secretProviderFromDraft(
    draft,
    existingIds,
    existing ? { mode: "edit", id: existing.id } : { mode: "add" },
    messages,
  );
  const issues = Result.isFailure(result) ? result.failure : {};
  const nameError = submitted ? issues.name : undefined;
  const accountError = submitted ? issues.account : undefined;
  const serverUrlError = submitted ? issues.serverUrl : undefined;

  const update = (patch: Partial<SecretProviderDraft>) => setDraft({ ...draft, ...patch });
  const save = () => {
    setSubmitted(true);
    if (Result.isFailure(result)) return;
    updateSettings({ secretProviders: { [result.success.id]: result.success.config } });
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {existing
              ? gt`Edit ${{ label: existing.config.label }}`
              : kind === "bitwarden"
                ? gt`Add a Bitwarden provider`
                : gt`Add a 1Password provider`}
          </DialogTitle>
          <DialogDescription>
            {kind === "bitwarden" ? (
              <T>
                Provider variables, MCP servers, and relays on <Var>{environmentLabel}</Var> can
                read secrets by reference using the Bitwarden CLI on that server.
              </T>
            ) : (
              <T>
                Provider variables on <Var>{environmentLabel}</Var> can read values from it by name.
                Values are read with the op CLI on that server when a provider starts.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="secret-provider-form"
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            {existing ? null : (
              <div className="grid gap-1.5">
                <Label>
                  <T>Provider</T>
                </Label>
                <ToggleGroup
                  value={[kind]}
                  onValueChange={(values) => {
                    const next = values[0];
                    if (next === "one_password" || next === "bitwarden") {
                      setSubmitted(false);
                      update({ kind: next });
                    }
                  }}
                >
                  <Toggle value="one_password" size="sm">
                    <OnePasswordIcon className="size-3.5" aria-hidden />
                    <span>1Password</span>
                  </Toggle>
                  <Toggle value="bitwarden" size="sm">
                    <BitwardenIcon className="size-3.5" aria-hidden />
                    <span>
                      <T>Bitwarden</T>
                    </span>
                  </Toggle>
                </ToggleGroup>
              </div>
            )}
            <div className="grid gap-1.5">
              <Label htmlFor="secret-provider-name">
                <T>Name</T>
              </Label>
              <Input
                id="secret-provider-name"
                placeholder={kind === "bitwarden" ? gt`Bitwarden` : gt`Personal`}
                value={draft.name}
                onChange={(event) => update({ name: event.target.value })}
                maxLength={64}
                aria-invalid={nameError !== undefined}
                aria-describedby={
                  nameError !== undefined ? "secret-provider-name-error" : undefined
                }
                autoFocus
              />
              {nameError !== undefined ? (
                <p
                  id="secret-provider-name-error"
                  role="alert"
                  className="text-xs text-destructive"
                >
                  {nameError}
                </p>
              ) : null}
            </div>
            <div className="grid gap-1.5">
              <Label htmlFor="secret-provider-account">
                {kind === "bitwarden" ? <T>Account (optional)</T> : <T>Account</T>}
              </Label>
              <Input
                id="secret-provider-account"
                placeholder={kind === "bitwarden" ? "you@example.com" : "my.1password.com"}
                value={draft.account}
                onChange={(event) => update({ account: event.target.value })}
                maxLength={254}
                spellCheck={false}
                aria-invalid={accountError !== undefined}
                aria-describedby={
                  accountError !== undefined ? "secret-provider-account-error" : undefined
                }
              />
              {accountError !== undefined ? (
                <p
                  id="secret-provider-account-error"
                  role="alert"
                  className="text-xs text-destructive"
                >
                  {accountError}
                </p>
              ) : null}
              <p className="text-xs text-muted-foreground">
                {kind === "bitwarden" ? (
                  <T>Email or identifier shown for this Bitwarden vault.</T>
                ) : (
                  <T>
                    The account shorthand, sign-in address without https://, or ID that op account
                    list shows.
                  </T>
                )}
              </p>
            </div>
            {kind === "bitwarden" ? (
              <div className="grid gap-1.5">
                <Label htmlFor="secret-provider-server-url">
                  <T>Server URL (optional)</T>
                </Label>
                <Input
                  id="secret-provider-server-url"
                  placeholder="https://vault.example.com"
                  value={draft.serverUrl ?? ""}
                  onChange={(event) => update({ serverUrl: event.target.value })}
                  maxLength={512}
                  spellCheck={false}
                  aria-invalid={serverUrlError !== undefined}
                  aria-describedby={
                    serverUrlError !== undefined ? "secret-provider-server-url-error" : undefined
                  }
                />
                {serverUrlError !== undefined ? (
                  <p
                    id="secret-provider-server-url-error"
                    role="alert"
                    className="text-xs text-destructive"
                  >
                    {serverUrlError}
                  </p>
                ) : null}
                <p className="text-xs text-muted-foreground">
                  <T>
                    Leave blank for official Bitwarden cloud, or enter a self-hosted Vaultwarden
                    URL.
                  </T>
                </p>
              </div>
            ) : null}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            type="submit"
            form="secret-provider-form"
            disabled={submitted && Result.isFailure(result)}
          >
            {existing ? gt`Save changes` : gt`Add provider`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
