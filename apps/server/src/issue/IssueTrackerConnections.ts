/**
 * Standalone issue trackers as Settings manages them: one credential per tracker account in the
 * secret store, and the per-project binding that puts an account's scope beside the project's
 * git-host issues. A tracker's first account predates accounts and has no id; each added one
 * gets its own. Disconnecting an account clears the bindings that pointed at it.
 */
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as DateTime from "effect/DateTime";
import * as SecureRandom from "effect/crypto/SecureRandom";
import {
  IssueTrackerAccountId,
  IssueTrackerConnectionError,
  IssueTrackerKind,
  SecretReference,
  type IssueTrackerBindProjectInput,
  type IssueTrackerConnectInput,
  type IssueTrackerConnection,
  type IssueTrackerConnectionList,
} from "@onicode/contracts";
import * as SecretResolver from "@onicode/secret-provider-core/server/SecretResolver";
import { secretDestination } from "@onicode/shared/secretDestination";
import {
  isStandaloneIssueTracker,
  type IssueTrackerCredential,
  type StandaloneIssueTrackerApi,
} from "@onicode/source-control-core/server/IssueTracker";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as IssueTrackerBindings from "../persistence/IssueTrackerBindings.ts";
import * as IssueService from "./IssueService.ts";
import {
  decodeIssueTrackerCredential,
  encodeIssueTrackerCredential,
  issueTrackerSecretName,
} from "./IssueTrackerHostLive.ts";
import * as IssueTrackerRegistry from "./IssueTrackerRegistry.ts";

const decoder = new TextDecoder();
const encoder = new TextEncoder();

export interface StoredIssueTrackerCredential extends IssueTrackerCredential {
  readonly secret?: SecretReference | undefined;
}

const StoredCredentialWithSecret = Schema.fromJsonString(
  Schema.Struct({
    token: Schema.String,
    fields: Schema.Record(Schema.String, Schema.String),
    secret: Schema.optionalKey(SecretReference),
  }),
);
const decodeStoredWithSecret = Schema.decodeUnknownOption(StoredCredentialWithSecret);
const encodeStoredWithSecret = Schema.encodeSync(StoredCredentialWithSecret);

function encodeStoredCredential(credential: StoredIssueTrackerCredential): Uint8Array {
  if (credential.secret !== undefined) {
    return encoder.encode(
      encodeStoredWithSecret({
        token: "",
        fields: credential.fields,
        secret: credential.secret,
      }),
    );
  }
  return encodeIssueTrackerCredential({ token: credential.token, fields: credential.fields });
}

function decodeStoredCredential(bytes: Uint8Array): StoredIssueTrackerCredential {
  const text = decoder.decode(bytes);
  return Option.getOrElse(decodeStoredWithSecret(text), () => decodeIssueTrackerCredential(bytes));
}

const DESTINATION_FIELD_PATTERN = /^(?:site|siteUrl|url|baseUrl|endpoint|host)$/i;

function normalizeTrackerDestinationValue(value: string | undefined): string {
  const trimmed = value?.trim() ?? "";
  if (trimmed.length === 0) return "";
  if (URL.canParse(trimmed)) return String(secretDestination(trimmed));
  if (!/\s/.test(trimmed) && URL.canParse(`https://${trimmed}`)) {
    return String(secretDestination(`https://${trimmed}`));
  }
  return trimmed.toLowerCase().replace(/\/+$/, "");
}

export function sameIssueTrackerDestinations(
  left: Readonly<Record<string, string>>,
  right: Readonly<Record<string, string>>,
): boolean {
  const keys = new Set(
    [...Object.keys(left), ...Object.keys(right)].filter((key) =>
      DESTINATION_FIELD_PATTERN.test(key),
    ),
  );
  for (const key of keys) {
    if (
      normalizeTrackerDestinationValue(left[key]) !== normalizeTrackerDestinationValue(right[key])
    ) {
      return false;
    }
  }
  return true;
}

const sameSecretReference = (left: SecretReference, right: SecretReference) =>
  left.provider === right.provider && left.reference === right.reference;

export type IssueTrackerConnectInputWithSecret = IssueTrackerConnectInput & {
  readonly secret?: SecretReference | undefined;
  readonly keepSavedCredential?: boolean | undefined;
};

export type IssueTrackerConnectionWithSecret = IssueTrackerConnection & {
  readonly secret?: SecretReference | undefined;
};

export type IssueTrackerConnectionListWithSecrets = Omit<
  IssueTrackerConnectionList,
  "trackers" | "accounts"
> & {
  readonly trackers: ReadonlyArray<IssueTrackerConnectionWithSecret>;
  readonly accounts?: ReadonlyArray<IssueTrackerConnectionWithSecret> | undefined;
};

export interface IssueTrackerClientCapabilities {
  readonly issueTrackerSecretReferences?: boolean;
}

/** Strips `secret` references for clients lacking `ISSUE_TRACKER_SECRET_REFERENCES_CAPABILITY`. */
export function redactIssueTrackerConnectionForClient(
  connection: IssueTrackerConnectionWithSecret,
  client: IssueTrackerClientCapabilities,
): IssueTrackerConnectionWithSecret {
  if (client.issueTrackerSecretReferences === true || connection.secret === undefined) {
    return connection;
  }
  const { secret: _omit, ...rest } = connection;
  return rest;
}

export function redactIssueTrackerConnectionListForClient(
  list: IssueTrackerConnectionListWithSecrets,
  client: IssueTrackerClientCapabilities,
): IssueTrackerConnectionListWithSecrets {
  if (client.issueTrackerSecretReferences === true) return list;
  return {
    ...list,
    trackers: list.trackers.map((entry) => redactIssueTrackerConnectionForClient(entry, client)),
    ...(list.accounts === undefined
      ? {}
      : {
          accounts: list.accounts.map((entry) =>
            redactIssueTrackerConnectionForClient(entry, client),
          ),
        }),
  };
}

export class IssueTrackerConnections extends Context.Service<
  IssueTrackerConnections,
  {
    /** Every standalone tracker account, each probed against its stored credential, and the bindings. */
    readonly list: Effect.Effect<
      IssueTrackerConnectionListWithSecrets,
      IssueTrackerConnectionError
    >;
    /**
     * Vets the credential with the tracker and stores it only when the tracker accepts it. A null
     * token (without `secret` or `keepSavedCredential`) removes the stored one and unbinds projects.
     */
    readonly connect: (
      input: IssueTrackerConnectInputWithSecret,
    ) => Effect.Effect<IssueTrackerConnectionWithSecret, IssueTrackerConnectionError>;
    /** Binds a project to one of an account's scopes, or unbinds it with a null binding. */
    readonly bindProject: (
      input: IssueTrackerBindProjectInput,
    ) => Effect.Effect<void, IssueTrackerConnectionError>;
  }
>()("onicode/issue/IssueTrackerConnections") {}

const make = Effect.gen(function* () {
  const registry = yield* IssueTrackerRegistry.IssueTrackerRegistry;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const bindings = yield* IssueTrackerBindings.IssueTrackerBindingsRepository;
  const resolver = Option.getOrUndefined(
    yield* Effect.serviceOption(SecretResolver.SecretResolver),
  );
  // Account checks, credential writes, and removals run one at a time, so a removal cannot land
  // between a check and the write that relied on it.
  const accountLock = yield* Semaphore.make(1);
  const random = yield* SecureRandom.SecureRandom;

  const requireTracker = (
    tracker: IssueTrackerKind,
  ): Effect.Effect<StandaloneIssueTrackerApi, IssueTrackerConnectionError> =>
    registry.get(tracker).pipe(
      Effect.filterOrFail(
        (found): found is StandaloneIssueTrackerApi =>
          found !== null && isStandaloneIssueTracker(found),
        () =>
          new IssueTrackerConnectionError({
            tracker,
            reason: "unknown-tracker",
            detail: "This server has no such issue tracker.",
          }),
      ),
    );

  /** The kind an error about no tracker in particular is filed under. */
  const anyTracker = registry.standaloneKinds[0] ?? IssueTrackerKind.make("none");

  const secretFailure = (tracker: IssueTrackerKind, detail: string) => (cause: unknown) =>
    new IssueTrackerConnectionError({ tracker, reason: "failed", detail, cause });

  const accountFields = (accountId: IssueTrackerAccountId | null) =>
    accountId === null ? {} : { accountId };

  const disconnected = (
    api: StandaloneIssueTrackerApi,
    accountId: IssueTrackerAccountId | null,
  ): IssueTrackerConnectionWithSecret => ({
    ...api.standalone,
    ...accountFields(accountId),
    connected: false,
    account: null,
    detail: null,
    scopes: [],
  });

  const requireAccount = Effect.fn("IssueTrackerConnections.requireAccount")(function* (
    tracker: IssueTrackerKind,
    accountId: IssueTrackerAccountId | undefined,
  ) {
    if (accountId === undefined) return null;
    const saved = yield* bindings.listAccounts.pipe(
      Effect.mapError(secretFailure(tracker, "The saved accounts could not be read.")),
    );
    if (saved.some((account) => account.tracker === tracker && account.accountId === accountId))
      return accountId;
    return yield* new IssueTrackerConnectionError({
      tracker,
      reason: "failed",
      detail: "This account is not saved on the server.",
    });
  });

  const resolveCredential = Effect.fn("IssueTrackerConnections.resolveCredential")(function* (
    tracker: IssueTrackerKind,
    stored: StoredIssueTrackerCredential,
    options?: { readonly fresh?: boolean },
  ): Effect.fn.Return<IssueTrackerCredential, IssueTrackerConnectionError> {
    if (stored.secret === undefined) return { token: stored.token, fields: stored.fields };
    if (resolver === undefined) {
      return yield* new IssueTrackerConnectionError({
        tracker,
        reason: "failed",
        detail: `Secret provider "${stored.secret.provider}" is unavailable.`,
      });
    }
    const [resolved] = yield* resolver.read(
      [stored.secret],
      options?.fresh === true ? { fresh: true } : undefined,
    );
    if (resolved === undefined || resolved.trim() === "") {
      const label = yield* resolver.label(stored.secret.provider);
      return yield* new IssueTrackerConnectionError({
        tracker,
        reason: "failed",
        detail: `Could not read this secret from "${label}". Check the provider's settings and that its store is unlocked.`,
      });
    }
    return { token: resolved, fields: stored.fields };
  });

  /** The tracker's view of a stored credential; a refusal is status, not a failure. */
  const status = (
    api: StandaloneIssueTrackerApi,
    accountId: IssueTrackerAccountId | null,
    stored: StoredIssueTrackerCredential,
  ) =>
    resolveCredential(api.kind, stored).pipe(
      Effect.flatMap((credential) =>
        api.probeCredential(credential).pipe(
          Effect.map((probe): IssueTrackerConnectionWithSecret => ({
            ...api.standalone,
            ...accountFields(accountId),
            connected: true,
            account: probe.account,
            detail: null,
            ...(probe.workspace === undefined ? {} : { workspace: probe.workspace }),
            scopes: probe.scopes,
            fields: stored.fields,
            ...(stored.secret === undefined ? {} : { secret: stored.secret }),
          })),
          Effect.catch((error) =>
            Effect.succeed<IssueTrackerConnectionWithSecret>({
              ...api.standalone,
              ...accountFields(accountId),
              connected: true,
              account: null,
              detail: IssueService.trackerDetail(error),
              scopes: [],
              fields: stored.fields,
              ...(stored.secret === undefined ? {} : { secret: stored.secret }),
            }),
          ),
        ),
      ),
      Effect.catch((error) =>
        Effect.succeed<IssueTrackerConnectionWithSecret>({
          ...api.standalone,
          ...accountFields(accountId),
          connected: true,
          account: null,
          detail: error.detail,
          scopes: [],
          fields: stored.fields,
          ...(stored.secret === undefined ? {} : { secret: stored.secret }),
        }),
      ),
    );

  const readStored = (api: StandaloneIssueTrackerApi, accountId: IssueTrackerAccountId | null) =>
    secrets
      .get(issueTrackerSecretName(api.kind, accountId))
      .pipe(
        Effect.mapError(secretFailure(api.kind, "The stored credential could not be read.")),
        Effect.map(Option.map(decodeStoredCredential)),
      );

  const current = (api: StandaloneIssueTrackerApi, accountId: IssueTrackerAccountId | null) =>
    readStored(api, accountId).pipe(
      Effect.flatMap((stored) =>
        Option.isNone(stored)
          ? Effect.succeed(disconnected(api, accountId))
          : status(api, accountId, stored.value),
      ),
    );

  const storedFields = (api: StandaloneIssueTrackerApi, accountId: IssueTrackerAccountId | null) =>
    readStored(api, accountId).pipe(
      Effect.map((stored) => (Option.isNone(stored) ? undefined : stored.value.fields)),
    );

  const list: IssueTrackerConnections["Service"]["list"] = Effect.all({
    trackers: registry.standalone.pipe(
      Effect.flatMap((trackers) =>
        Effect.forEach(trackers, (api) => current(api, null), { concurrency: 4 }),
      ),
    ),
    accounts: bindings.listAccounts.pipe(
      Effect.mapError(secretFailure(anyTracker, "The saved accounts could not be read.")),
      Effect.flatMap((accounts) =>
        registry.standalone.pipe(
          Effect.flatMap((standalone) =>
            Effect.forEach(
              accounts.flatMap((account) => {
                const api = standalone.find((tracker) => tracker.kind === account.tracker);
                return api === undefined ? [] : [{ api, accountId: account.accountId }];
              }),
              ({ api, accountId }) => current(api, accountId),
              { concurrency: 4 },
            ),
          ),
        ),
      ),
    ),
    bindings: bindings.list().pipe(
      // No single tracker is at fault; the first registered one carries the report.
      Effect.mapError(secretFailure(anyTracker, "The project bindings could not be read.")),
    ),
  }).pipe(
    Effect.map(({ trackers, accounts, bindings: bound }) => {
      const all = [...bound];
      return {
        trackers,
        accounts,
        bindings: Object.fromEntries(all.filter(([, binding]) => binding.accountId === undefined)),
        accountBindings: Object.fromEntries(
          all.filter(([, binding]) => binding.accountId !== undefined),
        ),
      };
    }),
  );

  const disconnect = Effect.fn("IssueTrackerConnections.disconnect")(function* (
    api: StandaloneIssueTrackerApi,
    accountId: IssueTrackerAccountId | null,
  ) {
    yield* secrets
      .remove(issueTrackerSecretName(api.kind, accountId))
      .pipe(Effect.mapError(secretFailure(api.kind, "The credential could not be removed.")));
    // Bindings to an account nobody is signed into would only produce errors in every listing.
    yield* bindings
      .removeAccount({ tracker: api.kind, accountId })
      .pipe(Effect.mapError(secretFailure(api.kind, "The project bindings could not be cleared.")));
    return disconnected(api, accountId);
  });

  /** Whether another of the tracker's accounts already holds this exact credential. */
  const heldElsewhere = Effect.fn("IssueTrackerConnections.heldElsewhere")(function* (
    api: StandaloneIssueTrackerApi,
    accountId: IssueTrackerAccountId | null,
    credential: StoredIssueTrackerCredential,
  ) {
    const wanted = decoder.decode(encodeStoredCredential(credential));
    const saved = yield* bindings.listAccounts.pipe(
      Effect.mapError(secretFailure(api.kind, "The saved accounts could not be read.")),
    );
    const others = [
      null,
      ...saved
        .filter((account) => account.tracker === api.kind)
        .map((account) => account.accountId),
    ].filter((other) => other !== accountId);
    for (const other of others) {
      const stored = yield* secrets
        .get(issueTrackerSecretName(api.kind, other))
        .pipe(Effect.mapError(secretFailure(api.kind, "The stored credential could not be read.")));
      if (Option.isSome(stored) && decoder.decode(stored.value) === wanted) return true;
    }
    return false;
  });

  const connect: IssueTrackerConnections["Service"]["connect"] = Effect.fn(
    "IssueTrackerConnections.connect",
  )(function* (input) {
    const api = yield* requireTracker(input.tracker);
    const addAccount = input.addAccount === true;
    const token = input.token;
    const secret = input.secret;
    const keepSavedCredential = input.keepSavedCredential === true;
    if (token === null && secret === undefined && !keepSavedCredential) {
      if (addAccount) {
        return yield* new IssueTrackerConnectionError({
          tracker: input.tracker,
          reason: "failed",
          detail: "A new account needs a credential.",
        });
      }
      return yield* accountLock.withPermits(1)(
        Effect.flatMap(requireAccount(api.kind, input.accountId), (existing) =>
          disconnect(api, existing),
        ),
      );
    }
    const wanted = api.standalone.credential.fields ?? [];
    const savedExisting = addAccount
      ? Option.none<StoredIssueTrackerCredential>()
      : yield* readStored(api, input.accountId ?? null);
    // A client from before the tracker had fields sends the token alone; replacing a saved
    // account's token keeps the fields it was saved with.
    const reusesSavedFields = input.fields === undefined && !addAccount && wanted.length > 0;
    const fields = reusesSavedFields ? Option.getOrUndefined(savedExisting)?.fields : input.fields;
    const missing = wanted.filter((field) => fields?.[field.key] === undefined);
    if (missing.length > 0) {
      const name = api.standalone.displayName;
      const labels = missing.map((field) => field.label.toLowerCase());
      return yield* new IssueTrackerConnectionError({
        tracker: input.tracker,
        reason: "rejected",
        detail:
          input.fields === undefined
            ? `${name} also needs its ${new Intl.ListFormat("en").format(labels)}, which this ` +
              "version of the app can't send. " +
              `Update the app, or connect ${name} from the desktop app.`
            : `${name} needs its ${labels[0]} too.`,
      });
    }
    const normalizedFields = Object.fromEntries(
      wanted.map((field) => [field.key, fields![field.key]!]),
    );

    const savedCredential = Option.getOrUndefined(savedExisting);
    const echoingSaved =
      !addAccount &&
      savedCredential !== undefined &&
      ((keepSavedCredential && secret === undefined && (token === null || token === "")) ||
        (secret !== undefined &&
          savedCredential.secret !== undefined &&
          sameSecretReference(secret, savedCredential.secret)));
    // A kept or echoed credential must never be sent to a redirected Jira site or tracker host.
    if (echoingSaved && !sameIssueTrackerDestinations(savedCredential.fields, normalizedFields)) {
      yield* accountLock.withPermits(1)(
        Effect.flatMap(requireAccount(api.kind, input.accountId), (existing) =>
          secrets
            .remove(issueTrackerSecretName(api.kind, existing))
            .pipe(Effect.mapError(secretFailure(api.kind, "The credential could not be cleared."))),
        ),
      );
      return yield* new IssueTrackerConnectionError({
        tracker: input.tracker,
        reason: "rejected",
        detail:
          "The saved credential was cleared because the tracker site changed. Enter a credential for the new site.",
      });
    }

    let toStore: StoredIssueTrackerCredential;
    if (secret !== undefined) {
      toStore = { token: "", fields: normalizedFields, secret };
    } else if (keepSavedCredential) {
      if (savedCredential === undefined) {
        return yield* new IssueTrackerConnectionError({
          tracker: input.tracker,
          reason: "rejected",
          detail: "No saved credential is available to keep. Enter a new credential.",
        });
      }
      toStore =
        savedCredential.secret !== undefined
          ? { token: "", fields: normalizedFields, secret: savedCredential.secret }
          : { token: savedCredential.token, fields: normalizedFields };
    } else if (token !== null) {
      toStore = { token, fields: normalizedFields };
    } else {
      return yield* new IssueTrackerConnectionError({
        tracker: input.tracker,
        reason: "rejected",
        detail: "A credential is required.",
      });
    }

    const toProbe = yield* resolveCredential(api.kind, toStore, { fresh: true });
    // The tracker is asked before the lock, so a slow probe never holds up other settings.
    const probed = yield* api.probeCredential(toProbe).pipe(
      Effect.mapError(
        (error) =>
          new IssueTrackerConnectionError({
            tracker: input.tracker,
            reason: error.reason === "unauthenticated" ? "rejected" : "failed",
            detail: IssueService.trackerDetail(error),
            cause: error,
          }),
      ),
    );
    const accountId = yield* accountLock.withPermits(1)(
      Effect.gen(function* () {
        const accountId = addAccount
          ? IssueTrackerAccountId.make(
              yield* random
                .uuidV4()
                .pipe(
                  Effect.mapError(secretFailure(api.kind, "The account could not be created.")),
                ),
            )
          : yield* requireAccount(api.kind, input.accountId);
        // The saved fields were read before the probe; another client may have changed them since.
        if (reusesSavedFields) {
          const current = yield* storedFields(api, accountId);
          if (wanted.some((field) => current?.[field.key] !== normalizedFields[field.key])) {
            return yield* new IssueTrackerConnectionError({
              tracker: input.tracker,
              reason: "failed",
              detail: `This ${api.standalone.displayName} account changed while connecting. Try again.`,
            });
          }
        }
        if (yield* heldElsewhere(api, accountId, toStore)) {
          return yield* new IssueTrackerConnectionError({
            tracker: input.tracker,
            reason: "failed",
            detail: "This credential is already connected as another account.",
          });
        }
        yield* secrets
          .set(issueTrackerSecretName(api.kind, accountId), encodeStoredCredential(toStore))
          .pipe(Effect.mapError(secretFailure(api.kind, "The credential could not be stored.")));
        if (addAccount && accountId !== null) {
          const createdAt = DateTime.formatIso(yield* DateTime.now);
          yield* bindings.addAccount({ tracker: api.kind, accountId, createdAt }).pipe(
            Effect.tapError(() =>
              Effect.ignore(secrets.remove(issueTrackerSecretName(api.kind, accountId))),
            ),
            Effect.mapError(secretFailure(api.kind, "The account could not be saved.")),
          );
        }
        return accountId;
      }),
    );
    return {
      ...api.standalone,
      ...accountFields(accountId),
      connected: true,
      account: probed.account,
      detail: null,
      ...(probed.workspace === undefined ? {} : { workspace: probed.workspace }),
      scopes: probed.scopes,
      fields: toStore.fields,
      ...(toStore.secret === undefined ? {} : { secret: toStore.secret }),
    };
  });

  const bindProject: IssueTrackerConnections["Service"]["bindProject"] = Effect.fn(
    "IssueTrackerConnections.bindProject",
  )(function* (input) {
    // Older clients cannot see a project bound with an added account and offer it as unbound; a
    // request that does not name the binding's account leaves it alone.
    const current = (yield* bindings
      .list(input.projectId)
      .pipe(
        Effect.mapError(secretFailure(anyTracker, "The project bindings could not be read.")),
      )).get(input.projectId);
    if (input.binding === null) {
      if (current !== undefined && current.accountId !== input.accountId) return;
    } else {
      const api = yield* requireTracker(input.binding.tracker);
      if (
        input.binding.accountId === undefined &&
        current?.accountId !== undefined &&
        current.accountId !== input.accountId
      ) {
        return yield* new IssueTrackerConnectionError({
          tracker: api.kind,
          reason: "failed",
          detail: "This project is bound with another account. Update Onicode to change it.",
        });
      }
      yield* requireAccount(api.kind, input.binding.accountId);
    }
    // Unbinding names no tracker; the first registered one carries any report.
    const tracker = input.binding?.tracker ?? anyTracker;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    yield* bindings
      .set({ projectId: input.projectId, binding: input.binding, updatedAt })
      .pipe(Effect.mapError(secretFailure(tracker, "The project binding could not be saved.")));
  }, accountLock.withPermits(1));

  return IssueTrackerConnections.of({ list, connect, bindProject });
});

export const layer = Layer.effect(IssueTrackerConnections, make);
