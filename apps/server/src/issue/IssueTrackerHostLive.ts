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
import type { IssueTrackerAccountId, IssueTrackerKind } from "@onicode/contracts";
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
const decodeStored = Schema.decodeUnknownOption(StoredCredential);
const encodeStored = Schema.encodeSync(StoredCredential);
const decoder = new TextDecoder();
const encoder = new TextEncoder();

/**
 * A key alone is stored as itself (legacy format before trackers had fields), unless it begins
 * with `{` (which could decode as a structured `{ token, fields }` envelope and inject fields).
 */
export function encodeIssueTrackerCredential(credential: IssueTrackerCredential): Uint8Array {
  const needsStructuredEnvelope =
    Object.keys(credential.fields).length > 0 || credential.token.trimStart().startsWith("{");
  return encoder.encode(needsStructuredEnvelope ? encodeStored(credential) : credential.token);
}

export function decodeIssueTrackerCredential(bytes: Uint8Array): IssueTrackerCredential {
  const text = decoder.decode(bytes);
  return Option.getOrElse(decodeStored(text), () => ({ token: text, fields: {} }));
}

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;

  const getCredential = Effect.fn("IssueTrackerHostLive.getCredential")(function* (
    tracker: IssueTrackerKind,
  ) {
    const accountId = yield* IssueTrackerHost.IssueTrackerAccount;
    const secretName = issueTrackerSecretName(tracker, accountId);
    const storedBytes = yield* secrets.get(secretName).pipe(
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

    const decoded = decodeIssueTrackerCredential(storedBytes.value);
    if (decoded.token.trim() === "") {
      // Legacy reference-backed blobs stored `{ token: "", fields, secret }`; fail closed without
      // deleting the entry here so we never race `connect()` and Settings preserves saved fields/notice.
      return Option.none<IssueTrackerCredential>();
    }

    return Option.some<IssueTrackerCredential>({
      token: decoded.token,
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
