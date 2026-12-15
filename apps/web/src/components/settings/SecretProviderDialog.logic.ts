import {
  SecretProviderId,
  SecretProviderKind,
  SecretProviderLabel,
  TrimmedString,
  type SecretProviderConfig,
} from "@onicode/contracts";
import {
  OnePasswordSecretProviderConfig,
  type OnePasswordAccount,
} from "@onicode/secret-provider-onepassword/shared/definition";
import { isLocalLoopbackHost, isTailnetHost } from "@onicode/shared/hostClassification";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

const decodeSecretProviderId = Schema.decodeOption(SecretProviderId);
const decodeOnePasswordConfig = Schema.decodeUnknownOption(OnePasswordSecretProviderConfig);

const BitwardenAccountSchema = TrimmedString.check(
  Schema.isMaxLength(254),
  Schema.makeFilter((value: string) =>
    value === "" || (!value.startsWith("-") && !/\s/.test(value))
      ? true
      : mSource(msg("Bitwarden account must be an email or identifier with no spaces.")),
  ),
);

const BitwardenServerUrlSchema = TrimmedString.check(
  Schema.isMaxLength(512),
  Schema.makeFilter((value: string) => {
    if (value === "") return true;
    if (value.startsWith("-") || !URL.canParse(value)) {
      return mSource(msg("Bitwarden server URL must be a valid http(s) URL."));
    }
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return mSource(msg("Bitwarden server URL must use https:// or http://."));
    }
    if (parsed.username !== "" || parsed.password !== "") {
      return mSource(msg("Bitwarden server URL must not include embedded credentials."));
    }
    return true;
  }),
);

const BitwardenConfigSchema = Schema.Struct({
  account: Schema.optionalKey(BitwardenAccountSchema),
  serverUrl: Schema.optionalKey(BitwardenServerUrlSchema),
});

const decodeBitwardenConfig = Schema.decodeUnknownOption(BitwardenConfigSchema);

export type SupportedSecretProviderKind = "one_password" | "bitwarden";

export type ClassifiedSecretProvider =
  | { readonly kind: "one_password"; readonly account: OnePasswordAccount }
  | { readonly kind: "bitwarden"; readonly account: string; readonly serverUrl: string }
  | { readonly kind: "unsupported" };

/** Unknown kinds and configs that no longer decode are shown read-only; removal stays available. */
export function classifySecretProvider(provider: SecretProviderConfig): ClassifiedSecretProvider {
  if (provider.kind === "one_password") {
    const decoded = decodeOnePasswordConfig(provider.config);
    return decoded._tag === "Some"
      ? { kind: "one_password", account: decoded.value.account }
      : { kind: "unsupported" };
  }
  if (provider.kind === "bitwarden") {
    const decoded = decodeBitwardenConfig(provider.config);
    return decoded._tag === "Some"
      ? {
          kind: "bitwarden",
          account: decoded.value.account ?? "",
          serverUrl: decoded.value.serverUrl ?? "",
        }
      : { kind: "unsupported" };
  }
  return { kind: "unsupported" };
}

/** Stable and readable in settings.json, so re-adding a provider under the same name restores its variables. */
function secretProviderIdFromName(name: string): SecretProviderId | null {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64)
    .replace(/-$/, "");
  return Option.getOrNull(decodeSecretProviderId(slug));
}

/** Names with no Latin letter or digit (Cyrillic, CJK) have no slug, so they take the first free generic id. */
function fallbackSecretProviderId(
  existingIds: ReadonlySet<string>,
  kind: SupportedSecretProviderKind,
): SecretProviderId {
  const prefix = kind === "bitwarden" ? "bitwarden" : "one-password";
  for (let n = 1; ; n += 1) {
    const id = SecretProviderId.make(n === 1 ? prefix : `${prefix}-${n}`);
    if (!existingIds.has(id)) return id;
  }
}

export interface SecretProviderDraft {
  readonly kind?: SupportedSecretProviderKind;
  readonly name: string;
  readonly account: string;
  readonly serverUrl?: string;
}

export function draftFromSecretProvider(provider: SecretProviderConfig): SecretProviderDraft {
  const classified = classifySecretProvider(provider);
  if (classified.kind === "bitwarden") {
    return {
      kind: "bitwarden",
      name: provider.label,
      account: classified.account,
      serverUrl: classified.serverUrl,
    };
  }
  return {
    kind: "one_password",
    name: provider.label,
    account: classified.kind === "one_password" ? classified.account : "",
    serverUrl: "",
  };
}

export type SecretProviderTarget =
  | { readonly mode: "add" }
  | { readonly mode: "edit"; readonly id: SecretProviderId };

export type SecretProviderDraftIssues = {
  readonly [Field in keyof SecretProviderDraft]?: string;
};

function decodeField<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  value: string,
  emptyMessage: string,
): Result.Result<S["Type"], string> {
  const trimmed = value.trim();
  if (trimmed.length === 0) return Result.fail(emptyMessage);
  return Result.mapError(Schema.decodeResult(schema)(trimmed), (error) => error.message);
}

function decodeOptionalField<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  value: string,
): Result.Result<S["Type"] | undefined, string> {
  const trimmed = value.trim();
  if (trimmed.length === 0) return Result.succeed(undefined);
  return Result.mapError(Schema.decodeResult(schema)(trimmed), (error) => error.message);
}

/** The settings entry a draft adds or replaces, or every field that blocks it, one message each. */
export function secretProviderFromDraft(
  draft: SecretProviderDraft,
  existingIds: ReadonlySet<string>,
  target: SecretProviderTarget,
  resolve: MessageResolver = mSource,
): Result.Result<
  { readonly id: SecretProviderId; readonly config: SecretProviderConfig },
  SecretProviderDraftIssues
> {
  const kind: SupportedSecretProviderKind = draft.kind ?? "one_password";
  const label = decodeField(SecretProviderLabel, draft.name, resolve(msg("Enter a name.")));

  let id: SecretProviderId | null = null;
  let nameIssue: string | undefined;
  if (Result.isFailure(label)) {
    nameIssue = label.failure;
  } else if (target.mode === "edit") {
    id = target.id;
  } else {
    id = secretProviderIdFromName(label.success) ?? fallbackSecretProviderId(existingIds, kind);
    if (existingIds.has(id)) nameIssue = resolve(msg("A secret provider with this name exists."));
  }

  if (kind === "bitwarden") {
    const account = decodeOptionalField(BitwardenAccountSchema, draft.account);
    const serverUrl = decodeOptionalField(BitwardenServerUrlSchema, draft.serverUrl ?? "");
    if (
      id === null ||
      nameIssue !== undefined ||
      Result.isFailure(label) ||
      Result.isFailure(account) ||
      Result.isFailure(serverUrl)
    ) {
      return Result.fail({
        ...(nameIssue === undefined ? {} : { name: nameIssue }),
        ...(Result.isFailure(account) ? { account: account.failure } : {}),
        ...(Result.isFailure(serverUrl) ? { serverUrl: serverUrl.failure } : {}),
      });
    }
    return Result.succeed({
      id,
      config: {
        kind: SecretProviderKind.make("bitwarden"),
        label: label.success,
        config: {
          ...(account.success === undefined ? {} : { account: account.success }),
          ...(serverUrl.success === undefined ? {} : { serverUrl: serverUrl.success }),
        },
      },
    });
  }

  const account = decodeField(
    OnePasswordSecretProviderConfig.fields.account,
    draft.account,
    resolve(msg("Enter the 1Password account.")),
  );

  if (
    id === null ||
    nameIssue !== undefined ||
    Result.isFailure(label) ||
    Result.isFailure(account)
  ) {
    return Result.fail({
      ...(nameIssue === undefined ? {} : { name: nameIssue }),
      ...(Result.isFailure(account) ? { account: account.failure } : {}),
    });
  }
  return Result.succeed({
    id,
    config: {
      kind: SecretProviderKind.make("one_password"),
      label: label.success,
      config: { account: account.success },
    },
  });
}

/**
 * Bitwarden sign-in (API key) and unlock (master password) allow HTTPS/WSS, loopback, SSH
 * tunnels, and verified Tailscale routes (.ts.net, fd7a:115c:a1e0::/48, or tailnet route);
 * plaintext LAN, *.localhost, and unverified CGNAT endpoints are blocked.
 */
export function isInsecureBitwardenTransportUrl(
  httpBaseUrl: string | null | undefined,
  options?: {
    readonly isTailscaleRoute?: boolean;
    readonly isSshTunnel?: boolean;
  },
): boolean {
  if (options?.isSshTunnel === true) return false;
  if (!httpBaseUrl || !URL.canParse(httpBaseUrl)) return true;
  const parsed = new URL(httpBaseUrl);
  if (parsed.protocol === "https:" || parsed.protocol === "wss:") return false;
  if (parsed.protocol !== "http:" && parsed.protocol !== "ws:") return true;
  if (isLocalLoopbackHost(parsed.hostname)) return false;
  if (options?.isTailscaleRoute === true || isTailnetHost(parsed.hostname)) return false;
  return true;
}

export function buildVaultItemReference(
  kind: SecretProviderKind,
  itemId: string,
  field: string,
): string {
  if (kind === "bitwarden") {
    if (
      field === "password" ||
      field === "username" ||
      field === "notes" ||
      field.startsWith("field:")
    ) {
      return `bw://${itemId}/${field}`;
    }
    return `bw://${itemId}/field:${field}`;
  }
  if (field.startsWith("op://")) return field;
  return `op://${itemId}/${field}`;
}
