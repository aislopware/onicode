import { errorDisplayMessage } from "./errors/translatable.ts";
import { hasFeatureFlag } from "./state/server.ts";
import {
  SecretReference,
  secretRequestPageUrl,
  type OrchestrationV2TurnItem,
  type SecretProviderId,
  type SecretRequestAnswerInput,
  type ServerConfig,
  type ServerSettings,
} from "@onicode/contracts";
import { builtInSecretProviderDefinitions } from "@onicode/secret-provider-definitions/registry";
export {
  formatRemainingLeaseTtl,
  formatWysiwysGrantView,
  type WysiwysGrantView,
} from "@onicode/secret-provider-definitions/zeroExposure";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { mFallback, msg, type Msg } from "gt-i18n";
import type { M } from "gt-i18n";

export type SecretRequestItem = Extract<
  OrchestrationV2TurnItem,
  { readonly type: "secret_request" }
>;

export const secretRequestPrivacyLabel = (
  item: Pick<SecretRequestItem, "delivery">,
  resolve: M = mFallback,
) =>
  item.delivery === "file"
    ? resolve(msg("Agent access for 24h"))
    : resolve(msg("Hidden from agent"));

/**
 * A `file` request lets the agent's commands read the value, so its card must not promise more.
 * Cards from before delivery was recorded could have been either, so they promise only the common part.
 */
export const secretRequestPrivacyNote = (
  item: Pick<SecretRequestItem, "delivery" | "fields">,
  resolve: M = mFallback,
) =>
  item.delivery === "lease"
    ? resolve(msg("Sealed in the zero-exposure broker; never visible to the agent or server"))
    : item.delivery === "secretRef"
      ? resolve(msg("Stored securely, never shown to the agent"))
      : item.delivery === undefined
        ? resolve(msg("Kept out of chat"))
        : item.fields === undefined
          ? resolve(
              msg(
                "Kept out of chat, in a private file this agent's commands can read for 24 hours",
              ),
            )
          : resolve(
              msg("Kept out of chat, in private files this agent's commands can read for 24 hours"),
            );
const SECRET_REQUEST_DEFAULT_PLACEHOLDER = msg("Paste the secret");
/** For a desktop card: the phone's keyboard reaches a password manager, a desktop field does not. */
export const SECRET_REQUEST_PHONE_NOTE = msg(
  "Also on your phone, where your password manager can fill it",
);

/**
 * Where an answer goes, named from Onicode's own state. The card's label and reason are the
 * agent's words, so they cannot be trusted to say it. A scratch project has no name worth showing.
 */
export function secretRequestDestination(input: {
  readonly environmentLabel: string | null | undefined;
  readonly project: { readonly title: string; readonly isScratch?: boolean } | null | undefined;
}): { readonly project: string | null; readonly environment: string | null } | null {
  const environment = input.environmentLabel?.trim() || null;
  const project = (input.project?.isScratch === true ? null : input.project?.title.trim()) || null;
  return project === null && environment === null ? null : { project, environment };
}

export interface SecretRequestInput {
  /** Key in the card's values: the field name, or "" for a request without fields. */
  readonly key: string;
  readonly label: string;
  readonly placeholder: string;
  /** Masked, with a toggle to show it. */
  readonly secret: boolean;
  /** May be left empty. */
  readonly optional: boolean;
}

export function secretRequestInputs(
  item: Pick<SecretRequestItem, "label" | "placeholder" | "fields">,
  resolve: M = mFallback,
): ReadonlyArray<SecretRequestInput> {
  if (item.fields === undefined) {
    return [
      {
        key: "",
        label: item.label,
        placeholder: item.placeholder ?? resolve(SECRET_REQUEST_DEFAULT_PLACEHOLDER),
        secret: true,
        optional: false,
      },
    ];
  }
  return item.fields.map((field) => {
    const optional = field.optional === true;
    return {
      key: field.name,
      label: optional ? resolve(msg`${{ label: field.label }} (optional)`) : field.label,
      placeholder: field.placeholder ?? "",
      secret: field.secret !== false,
      optional,
    };
  });
}

// Backticks, <angle brackets> and markdown link targets (balanced parentheses allowed) keep their
// exact text; a bare link drops trailing sentence punctuation.
const REASON_LINK =
  /`(https?:\/\/[^`\s]+)`|<(https?:\/\/[^>\s]+)>|\]\((https?:\/\/(?:[^()\s]|\([^()\s]*\))+)\)|(https?:\/\/(?:[^\s<>"'`[\]]|\[(?:[^\s<>"'`[\]]|\[[^\s<>"'`[\]]*\])*\])+)/giu;
/**
 * Drops trailing sentence punctuation, unmatched emphasis runs, and numeric citations
 * (`https://a.dev/login[1]`) from a bare link in a single linear backward pass.
 * A `)` stays when the link opened a matching `(`, and a citation in the host or a query key
 * (`?ids[1]`, `?scope[read]`) stays part of the link.
 */
function trimBareLink(bare: string, before: string): string {
  let end = bare.length;
  let extraClosers = 0;
  for (const char of bare) {
    if (char === "(") extraClosers -= 1;
    if (char === ")") extraClosers += 1;
  }

  const trimPunctuationEnd = () => {
    while (end > 0 && ".,;:!?)".includes(bare[end - 1]!)) {
      if (bare[end - 1] === ")") {
        if (extraClosers <= 0) break;
        extraClosers -= 1;
      }
      end -= 1;
    }
  };

  const authority = bare.indexOf("//") + 2;
  const pathOffset = bare.slice(authority).search(/[/?#]/u);
  const pathStart = pathOffset === -1 ? -1 : authority + pathOffset;
  let lastQuery = bare.length;
  let lastHash = bare.length;
  let lastEq = bare.length;
  let lastAmp = bare.length;
  const prevIndex = (current: number, needle: string, limit: number) =>
    current < limit ? current : bare.lastIndexOf(needle, limit - 1);

  const emphasisOpen = new Map<string, boolean>();
  const isEmphasisOpen = (run: string): boolean => {
    const cached = emphasisOpen.get(run);
    if (cached !== undefined) return cached;
    const escaped = run.replaceAll("*", "\\*");
    // Nested emphasis (`**_url_**`) opens one run right after another.
    const opener = [...before.matchAll(new RegExp(`(?:^|[\\s(*_])${escaped}(?=\\S|$)`, "gu"))].at(
      -1,
    );
    const open =
      opener !== undefined &&
      !new RegExp(`\\S${escaped}(?:[\\s.,;:!?)]|$)`, "u").test(
        before.slice(opener.index + opener[0].length),
      );
    emphasisOpen.set(run, open);
    return open;
  };

  const trimEmphasisOnce = () => {
    if (end === 0) return;
    const tail = bare[end - 1];
    if (tail !== "*" && tail !== "_") return;
    let runLen = 1;
    while (runLen < 3 && end - runLen > 0 && bare[end - runLen - 1] === tail) runLen += 1;
    const run = bare.slice(end - runLen, end);
    if (!isEmphasisOpen(run)) return;
    end -= runLen;
    trimPunctuationEnd();
  };

  const trimCitationOnce = () => {
    if (pathStart === -1 || end < 3 || bare[end - 1] !== "]") return;
    let i = end - 2;
    while (i >= 0 && bare.charCodeAt(i) >= 48 && bare.charCodeAt(i) <= 57) i -= 1;
    if (i === end - 2 || i < pathStart || bare[i] !== "[") return;
    lastQuery = prevIndex(lastQuery, "?", i);
    lastHash = prevIndex(lastHash, "#", i);
    if (lastQuery > lastHash) {
      lastEq = prevIndex(lastEq, "=", i);
      lastAmp = prevIndex(lastAmp, "&", i);
      if (lastEq <= Math.max(lastQuery, lastAmp)) return;
    }
    end = i;
    trimPunctuationEnd();
  };

  trimPunctuationEnd();
  for (;;) {
    const beforeStep = end;
    trimEmphasisOnce();
    trimCitationOnce();
    if (end === beforeStep) break;
  }
  return bare.slice(0, end);
}

function reasonLinks(reason: string) {
  return Array.from(reason.matchAll(REASON_LINK), (match) => {
    const [, ticked, angled, target, bare] = match;
    const start = match.index;
    const link =
      bare === undefined
        ? (ticked ?? angled ?? target ?? "")
        : trimBareLink(bare, reason.slice(0, start));
    const end = start + (bare === undefined ? match[0].length : link.length);
    return { start, end, href: secretRequestPageUrl(link)?.href ?? link, target };
  });
}

function requestLink(url: string | undefined, links: ReturnType<typeof reasonLinks>) {
  const first = links[0]?.href;
  const raw = url ?? (links.every((link) => link.href === first) ? first : undefined);
  const page = raw === undefined ? null : secretRequestPageUrl(raw);
  return page === null ? null : { href: page.href, host: page.host };
}

export function secretRequestLink(item: Pick<SecretRequestItem, "url" | "reason">) {
  return requestLink(item.url, item.url === undefined ? reasonLinks(item.reason) : []);
}

/** Match normalized destinations, but split at the original spelling in the reason. */
export function secretRequestReasonParts(item: Pick<SecretRequestItem, "url" | "reason">) {
  const reason = item.reason.trim();
  const links = reasonLinks(reason);
  const link = requestLink(item.url, links);
  if (link === null) return { before: reason, link, after: "" };
  const span = links.find(({ href, end }) => href === link.href && !reason.startsWith("](", end));
  if (span === undefined) return { before: reason === "" ? "" : reason + " ", link, after: "" };
  const after = reason.slice(span.end);
  const before = reason.slice(0, span.start);
  if (span.target !== undefined) {
    const open = before.lastIndexOf("[");
    if (open !== -1) {
      const label = before.slice(open + 1);
      const prefix = before.slice(0, open);
      return label &&
        label.toLowerCase() !== link.host &&
        secretRequestPageUrl(label)?.href !== link.href
        ? { before: prefix + label + " (", link, after: ")" + after }
        : { before: prefix, link, after };
    }
  }
  return { before, link, after };
}

export type SecretRequestDisplay =
  | { readonly kind: "pending" }
  | { readonly kind: "pending-elsewhere"; readonly label: string }
  | {
      readonly kind: "answered";
      readonly outcome: "saved" | "declined" | "ended";
      readonly label: string;
    };

const PENDING_DISPLAY: SecretRequestDisplay = { kind: "pending" };

/**
 * `visibility` is the projected row's: a request inherited from another
 * thread (a fork) can only be answered where it was asked.
 */
export function secretRequestDisplay(
  item: Pick<SecretRequestItem, "secretStatus" | "delivery">,
  visibility: "local" | "inherited" | "synthetic",
  resolve: M = mFallback,
): SecretRequestDisplay {
  switch (item.secretStatus) {
    case "pending":
      return visibility === "local"
        ? PENDING_DISPLAY
        : {
            kind: "pending-elsewhere",
            label: resolve(msg("Waiting for an answer in the original thread")),
          };
    case "saved":
      return {
        kind: "answered",
        outcome: "saved",
        label:
          item.delivery === "lease"
            ? resolve(msg("Granted via zero-exposure broker"))
            : resolve(msg("Saved securely and kept private")),
      };
    case "declined":
      return { kind: "answered", outcome: "declined", label: resolve(msg("Declined")) };
    case "cancelled":
      return { kind: "answered", outcome: "ended", label: resolve(msg("Request ended")) };
  }
}

/** A configured secret provider a pending card can read its answer from. */
export interface SecretRequestSource {
  readonly id: SecretProviderId;
  readonly label: string;
  readonly isReference: (reference: string) => boolean;
  readonly referencePlaceholder: string;
  readonly invalidReferenceMessage: string;
}

const NO_SOURCES: ReadonlyArray<SecretRequestSource> = [];

// Secret provider packages author this text in English; the same English, translatable here.
const INVALID_REFERENCE_MESSAGES: ReadonlyMap<string, string | Msg> = new Map([
  [
    "Use a 1Password reference like op://vault/item/field.",
    msg`Use a 1Password reference like ${{ example: "op://vault/item/field" }}.`,
  ],
]);

/** A secret provider's `invalidReferenceMessage` in the UI language when it is a known one. */
export function invalidSecretReferenceText(message: string, resolve: M = mFallback): string {
  const translated = INVALID_REFERENCE_MESSAGES.get(message);
  return translated === undefined ? message : resolve(translated);
}
const decodeConfigByKind = new Map(
  builtInSecretProviderDefinitions.definitions.map((definition) => [
    definition.kind,
    Schema.decodeUnknownOption(definition.configSchema),
  ]),
);

/**
 * Empty unless the server has secret providers on and accepts reference answers; providers this
 * build cannot read are left out.
 */
export function secretRequestSources(
  config: Pick<ServerConfig, "featureFlags" | "secretRequestReferences"> | null | undefined,
  providers: ServerSettings["secretProviders"],
  resolve: M = mFallback,
): ReadonlyArray<SecretRequestSource> {
  if (!hasFeatureFlag(config, "secretProviders") || config?.secretRequestReferences !== true)
    return NO_SOURCES;
  return configuredSecretSources(providers, resolve);
}

export function configuredSecretSources(
  providers: ServerSettings["secretProviders"],
  resolve: M = mFallback,
): ReadonlyArray<SecretRequestSource> {
  return (Object.keys(providers) as Array<SecretProviderId>).flatMap((id) => {
    const provider = providers[id];
    const definition =
      provider === undefined ? undefined : builtInSecretProviderDefinitions.find(provider.kind);
    if (
      provider === undefined ||
      definition === undefined ||
      decodeConfigByKind.get(definition.kind)?.(provider.config)._tag !== "Some"
    ) {
      return [];
    }
    return [
      {
        id,
        label: provider.label,
        isReference: definition.isReference,
        referencePlaceholder: definition.referencePlaceholder,
        invalidReferenceMessage: invalidSecretReferenceText(
          definition.invalidReferenceMessage,
          resolve,
        ),
      },
    ];
  });
}

const decodeSecretReference = Schema.decodeUnknownOption(SecretReference);

/** The reference `text` names, or undefined when it is not `source`'s syntax. */
export function secretRequestReference(
  source: SecretRequestSource,
  text: string,
): SecretReference | undefined {
  const decoded = decodeSecretReference({ provider: source.id, reference: text.trim() });
  return Option.isSome(decoded) && source.isReference(decoded.value.reference)
    ? decoded.value
    : undefined;
}

/** A card value by input key. Own keys only: a field may be named `constructor`. */
export const secretRequestValue = (values: Readonly<Record<string, string>>, key: string) =>
  Object.hasOwn(values, key) ? (values[key] ?? "") : "";

export type SecretRequestReply =
  /** Keyed by `SecretRequestInput.key`. */
  | { readonly type: "save"; readonly values: Readonly<Record<string, string>> }
  /** Single-value cards only: the server reads it through `source`. */
  | { readonly type: "reference"; readonly source: SecretRequestSource; readonly reference: string }
  /** Zero-exposure broker lease signed by Touch ID / Face ID hardware approver. */
  | {
      readonly type: "sealed_lease";
      readonly brokerRequestId: string;
      readonly signedDecisionB64: string;
      readonly itemLabel?: string | undefined;
    }
  | { readonly type: "decline" };

/** Null until every required input (and at least one) has a value, or while a reference is not `source`'s syntax. */
export function secretRequestAnswerInput(
  item: Pick<SecretRequestItem, "id" | "threadId" | "label" | "placeholder" | "fields">,
  answer: SecretRequestReply,
): SecretRequestAnswerInput | null {
  const base = { threadId: item.threadId, turnItemId: item.id };
  if (answer.type === "decline") return { ...base, answer: { type: "decline" } };
  if (answer.type === "sealed_lease") {
    return {
      ...base,
      answer: {
        type: "sealed_lease",
        brokerRequestId: answer.brokerRequestId,
        signedDecisionB64: answer.signedDecisionB64,
        ...(answer.itemLabel === undefined ? {} : { itemLabel: answer.itemLabel }),
      },
    };
  }
  if (answer.type === "reference") {
    const reference =
      item.fields === undefined
        ? secretRequestReference(answer.source, answer.reference)
        : undefined;
    return reference === undefined ? null : { ...base, answer: { type: "reference", reference } };
  }
  const entries: Array<readonly [string, string]> = [];
  for (const input of secretRequestInputs(item)) {
    const value = secretRequestValue(answer.values, input.key).trim();
    if (value.length > 0) entries.push([input.key, value]);
    else if (!input.optional) return null;
  }
  if (entries.length === 0) return null;
  if (item.fields === undefined) {
    return { ...base, answer: { type: "save", secret: entries[0]?.[1] ?? "" } };
  }

  return { ...base, answer: { type: "save", values: Object.fromEntries(entries) } };
}

const USER_FACING_FAILURE_TAGS = new Set(["SecretRequestError", "EnvironmentAuthorizationError"]);

/** The reasons an answer can fail with, in the active language; the server sends English only. */
function answerFailureText(failure: object, resolve: M): string | undefined {
  if (!("_tag" in failure) || failure._tag !== "SecretRequestError" || !("reason" in failure)) {
    return undefined;
  }
  switch (failure.reason) {
    case "load_failed":
      return resolve(msg("Could not load the secret request."));
    case "not_found":
      return resolve(msg("This secret request no longer exists."));
    case "already_answered":
      return resolve(msg("This secret request was already answered."));
    case "fields_mismatch":
      return resolve(msg("This request asks for different values. Update the app and try again."));
    case "agent_stopped":
      return resolve(msg("The agent that asked has stopped, so this secret can't be used."));
    case "store_failed":
      return resolve(msg("Could not store the secret."));
    case "record_failed":
      return resolve(msg("Could not save the secret. Try again."));
    case "reference_unreadable":
      return "provider" in failure && typeof failure.provider === "string"
        ? resolve(
            msg`Could not read the secret from the secret provider "${{ provider: failure.provider }}". Unlock it and try again, or enter the value.`,
          )
        : resolve(msg("Could not read the secret from the secret provider."));
    default:
      return undefined;
  }
}

/**
 * Only known server errors pass their message through: anything else (transport or encoding
 * failures) gets the generic copy, so the typed value can never surface in the UI.
 */
export function secretRequestFailureMessage(failure: unknown, resolve: M = mFallback): string {
  if (
    typeof failure === "object" &&
    failure !== null &&
    "_tag" in failure &&
    typeof failure._tag === "string" &&
    USER_FACING_FAILURE_TAGS.has(failure._tag) &&
    "message" in failure &&
    typeof failure.message === "string" &&
    failure.message.trim().length > 0
  ) {
    return (
      answerFailureText(failure, resolve) ??
      errorDisplayMessage(failure, resolve) ??
      failure.message
    );
  }
  return resolve(msg("Could not answer the request. Try again."));
}
