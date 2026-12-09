/**
 * The server's `IssueTrackerHost`: standalone tracker credentials out of the secret store, one
 * per tracker account. The first account's name is stable across releases so a saved key
 * survives upgrades.
 *
 * @module issue/IssueTrackerHostLive
 */
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  SecretReference,
  type IssueTrackerAccountId,
  type IssueTrackerKind,
} from "@onicode/contracts";
import * as SecretResolver from "@onicode/secret-provider-core/server/SecretResolver";
import {
  IssueTrackerError,
  type IssueTrackerCredential,
} from "@onicode/source-control-core/server/IssueTracker";
import * as IssueTrackerHost from "@onicode/source-control-core/server/IssueTrackerHost";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";

export function issueTrackerSecretName(
  tracker: IssueTrackerKind,
  accountId: IssueTrackerAccountId | null = null,
): string {
  const kind = Buffer.from(tracker, "utf8").toString("base64url");
  return accountId === null
    ? `issue-tracker-${kind}-token`
    : `issue-tracker-${kind}-account-${accountId}-token`;
}

const StoredCredential = Schema.fromJsonString(
  Schema.Struct({ token: Schema.String, fields: Schema.Record(Schema.String, Schema.String) }),
);
const StoredCredentialWithSecret = Schema.fromJsonString(
  Schema.Struct({
    token: Schema.String,
    fields: Schema.Record(Schema.String, Schema.String),
    secret: Schema.optionalKey(SecretReference),
  }),
);
const decodeStored = Schema.decodeUnknownOption(StoredCredential);
const decodeStoredWithSecret = Schema.decodeUnknownOption(StoredCredentialWithSecret);
const encodeStored = Schema.encodeSync(StoredCredential);
const decoder = new TextDecoder();
const encoder = new TextEncoder();

interface DecodedStoredCredential extends IssueTrackerCredential {
  readonly secret?: SecretReference | undefined;
}

/**
 * A key alone is stored as itself, which is how Linear's was saved before trackers had fields;
 * one with fields is stored as JSON, which no API key reads as.
 */
export function encodeIssueTrackerCredential(credential: IssueTrackerCredential): Uint8Array {
  return encoder.encode(
    Object.keys(credential.fields).length === 0 ? credential.token : encodeStored(credential),
  );
}

export function decodeIssueTrackerCredential(bytes: Uint8Array): IssueTrackerCredential {
  const text = decoder.decode(bytes);
  return Option.getOrElse(decodeStored(text), () => ({ token: text, fields: {} }));
}

function decodeStoredCredentialWithSecret(bytes: Uint8Array): DecodedStoredCredential {
  const text = decoder.decode(bytes);
  return Option.getOrElse(decodeStoredWithSecret(text), () => decodeIssueTrackerCredential(bytes));
}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const initialResolver = yield* Effect.serviceOption(SecretResolver.SecretResolver);

  const getCredential = Effect.fn("IssueTrackerHostLive.getCredential")(function* (
    tracker: IssueTrackerKind,
  ) {
    const accountId = yield* IssueTrackerHost.IssueTrackerAccount;
    const storedBytes = yield* secrets.get(issueTrackerSecretName(tracker, accountId)).pipe(
      Effect.mapError(
        (cause) =>
          new IssueTrackerError({
            tracker,
            operation: "readCredential",
            reason: "failed",
            detail: "The stored credential could not be read.",
            cause,
          }),
      ),
    );
    if (Option.isNone(storedBytes)) return Option.none<IssueTrackerCredential>();

    const decoded = decodeStoredCredentialWithSecret(storedBytes.value);
    if (decoded.secret === undefined) {
      return Option.some<IssueTrackerCredential>({
        token: decoded.token,
        fields: decoded.fields,
      });
    }

    const resolver = Option.isSome(initialResolver)
      ? initialResolver
      : yield* Effect.serviceOption(SecretResolver.SecretResolver);
    if (Option.isNone(resolver)) {
      return yield* new IssueTrackerError({
        tracker,
        operation: "readCredential",
        reason: "unauthenticated",
        detail: `Secret provider "${decoded.secret.provider}" is unavailable.`,
      });
    }

    const [resolved] = yield* resolver.value.read([decoded.secret]);
    if (resolved === undefined || resolved.trim() === "") {
      const label = yield* resolver.value.label(decoded.secret.provider);
      return yield* new IssueTrackerError({
        tracker,
        operation: "readCredential",
        reason: "unauthenticated",
        detail: `Could not read this secret from "${label}". Check the provider's settings and that its store is unlocked.`,
      });
    }

    return Option.some<IssueTrackerCredential>({
      token: resolved,
      fields: decoded.fields,
    });
  });

  return IssueTrackerHost.IssueTrackerHost.of({
    credentials: {
      get: getCredential,
    },
  });
});

export const layer = Layer.effect(IssueTrackerHost.IssueTrackerHost, make);
