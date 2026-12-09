import { SecretProviderKind, TrimmedString } from "@onicode/contracts";
import { defineSecretProvider } from "@onicode/secret-provider-core/shared/definition";
import * as Schema from "effect/Schema";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_REFERENCE_LENGTH = 1024;
const REFERENCE_PREFIX = "bw://";

export const BitwardenAccount = TrimmedString.check(
  Schema.isMaxLength(254),
  Schema.makeFilter((value: string) =>
    value === "" || (!value.startsWith("-") && !/\s/.test(value))
      ? true
      : "Bitwarden account must be an email or identifier with no spaces.",
  ),
);

export const BitwardenServerUrl = TrimmedString.check(
  Schema.isMaxLength(512),
  Schema.makeFilter((value: string) => {
    if (value === "") return true;
    if (value.startsWith("-") || !URL.canParse(value)) {
      return "Bitwarden server URL must be a valid http(s) URL.";
    }
    const parsed = new URL(value);
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") {
      return "Bitwarden server URL must use https:// or http://.";
    }
    if (parsed.username !== "" || parsed.password !== "") {
      return "Bitwarden server URL must not include embedded credentials.";
    }
    return true;
  }),
);

export const BitwardenSecretProviderConfig = Schema.Struct({
  account: Schema.optionalKey(BitwardenAccount),
  serverUrl: Schema.optionalKey(BitwardenServerUrl),
});
export type BitwardenSecretProviderConfig = typeof BitwardenSecretProviderConfig.Type;

export type BitwardenFieldSelector =
  | { readonly kind: "password" }
  | { readonly kind: "username" }
  | { readonly kind: "notes" }
  | { readonly kind: "field"; readonly name: string };

export interface ParsedBitwardenReference {
  readonly itemId: string;
  readonly selector: BitwardenFieldSelector;
}

/**
 * Canonical Bitwarden reference syntax: `bw://<item-uuid>/<password|username|notes|field:<name>>`.
 * Item UUIDs avoid mutable item names; `totp` is intentionally disallowed.
 */
export function parseBitwardenReference(reference: string): ParsedBitwardenReference | undefined {
  if (
    reference.length === 0 ||
    reference.length > MAX_REFERENCE_LENGTH ||
    !reference.startsWith(REFERENCE_PREFIX) ||
    /[\r\n\0]/.test(reference)
  ) {
    return undefined;
  }
  const rest = reference.slice(REFERENCE_PREFIX.length);
  const slash = rest.indexOf("/");
  if (slash <= 0) return undefined;
  const itemId = rest.slice(0, slash);
  const target = rest.slice(slash + 1);
  if (!UUID_PATTERN.test(itemId)) return undefined;
  if (target === "password" || target === "username" || target === "notes") {
    return { itemId: itemId.toLowerCase(), selector: { kind: target } };
  }
  if (target.startsWith("field:")) {
    const name = target.slice("field:".length);
    if (name.trim().length === 0) return undefined;
    return { itemId: itemId.toLowerCase(), selector: { kind: "field", name } };
  }
  return undefined;
}

export const definition = defineSecretProvider({
  kind: SecretProviderKind.make("bitwarden"),
  label: "Bitwarden",
  configSchema: BitwardenSecretProviderConfig,
  isReference: (reference) => parseBitwardenReference(reference) !== undefined,
  referencePlaceholder: "bw://<item-uuid>/password",
  invalidReferenceMessage:
    "Use a Bitwarden reference like bw://<item-uuid>/password or bw://<item-uuid>/field:<name>.",
});
