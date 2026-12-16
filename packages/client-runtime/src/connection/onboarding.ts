import { msg } from "gt-i18n";
import { detailFromError, translatableDetail } from "../errors/translatable.ts";
import type {
  DesktopSshEnvironmentTarget,
  EnvironmentId,
  ProfileSyncSessionVoucher,
} from "@onicode/contracts";
import { resolveRemotePairingTarget } from "@onicode/shared/remote";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as HttpClient from "effect/http/HttpClient";

import {
  bootstrapRemoteBearerSession,
  exchangeProfileSessionVoucher,
} from "../authorization/remote.ts";
import { deriveWsBaseUrl, normalizeHttpBaseUrl } from "../environment/endpoint.ts";
import {
  isEncryptedVoucherOrigin,
  validateAndRankPeerOrigins,
} from "../state/profileSyncHealth.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import * as ClientCapabilities from "../platform/capabilities.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  type ConnectionCatalogEntry,
  type ConnectionCredential,
  type ConnectionRoute,
  SshConnectionProfile,
  SshConnectionRegistration,
} from "./catalog.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import { mapRemoteEnvironmentError } from "./errors.ts";
import {
  BearerConnectionTarget,
  ConnectionBlockedError,
  SshConnectionTarget,
  type ConnectionAttemptError,
} from "./model.ts";
import * as Persistence from "../platform/persistence.ts";
import * as EnvironmentRegistry from "./registry.ts";
import { environmentCompatibilityError } from "./compatibility.ts";
import {
  connectionRouteId,
  connectionRoutes,
  credentialConnectionId,
  isLearned,
  routeEntry,
  routeHttpBaseUrl,
  sshTargetKey,
} from "./routes.ts";

export interface PairingConnectionInput {
  readonly pairingUrl?: string;
  readonly host?: string;
  readonly pairingCode?: string;
  readonly expectedEnvironmentId?: EnvironmentId;
}

/** A server found on the tailnet, which signs this device in by its tailnet identity. */
export interface TailnetConnectionInput {
  readonly httpBaseUrl: string;
  readonly expectedEnvironmentId?: EnvironmentId;
}

export interface SshConnectionInput {
  readonly target: DesktopSshEnvironmentTarget;
  readonly label?: string;
  readonly expectedEnvironmentId?: EnvironmentId;
}

export interface BearerConnectionUpdateInput {
  readonly environmentId: EnvironmentId;
  readonly httpBaseUrl: string;
}

/** A peer discovered from the active Profile Sync roster, signed in via a one-time session voucher. */
export interface ProfileVoucherConnectionInput {
  readonly origins: ReadonlyArray<string>;
  readonly voucher: ProfileSyncSessionVoucher;
  readonly signatureB64: string;
  readonly expectedEnvironmentId?: EnvironmentId;
}

export class ConnectionOnboarding extends Context.Service<
  ConnectionOnboarding,
  {
    readonly registerPairing: (
      input: PairingConnectionInput,
    ) => Effect.Effect<
      EnvironmentId,
      ConnectionAttemptError | Persistence.ConnectionPersistenceError
    >;
    readonly registerTailnet: (
      input: TailnetConnectionInput,
    ) => Effect.Effect<
      EnvironmentId,
      ConnectionAttemptError | Persistence.ConnectionPersistenceError
    >;
    readonly registerSsh: (
      input: SshConnectionInput,
    ) => Effect.Effect<
      EnvironmentId,
      ConnectionAttemptError | Persistence.ConnectionPersistenceError
    >;
    readonly registerProfileVoucher: (
      input: ProfileVoucherConnectionInput,
    ) => Effect.Effect<
      EnvironmentId,
      ConnectionAttemptError | Persistence.ConnectionPersistenceError
    >;
    readonly updateBearer: (
      input: BearerConnectionUpdateInput,
    ) => Effect.Effect<void, ConnectionAttemptError | Persistence.ConnectionPersistenceError>;
    /** Whether `host` answers this device as `environmentId`. Nothing is sent but the question. */
    readonly reaches: (input: {
      readonly host: string;
      readonly environmentId: EnvironmentId;
    }) => Effect.Effect<boolean>;
  }
>()("@onicode/client-runtime/connection/onboarding/ConnectionOnboarding") {}

const resolvePairingTarget = Effect.fn("clientRuntime.connection.onboarding.resolvePairingTarget")(
  function* (input: PairingConnectionInput) {
    return yield* Effect.try({
      try: () => resolveRemotePairingTarget(input),
      catch: (cause) =>
        new ConnectionBlockedError({
          reason: "configuration",
          ...(cause instanceof Error
            ? detailFromError(cause)
            : translatableDetail(msg("The pairing details are invalid."))),
        }),
    });
  },
);

function bearerConnectionId(environmentId: EnvironmentId, httpBaseUrl: string): string {
  return `bearer:${environmentId}:${new URL(httpBaseUrl).origin}`;
}

function differentMachineError(label: string) {
  return new ConnectionBlockedError({
    reason: "configuration",
    ...translatableDetail(
      msg`That address reaches ${{ host: label }}, a different machine. Add it as its own environment instead.`,
    ),
  });
}

const resolveTailnetTarget = Effect.fn("clientRuntime.connection.onboarding.resolveTailnetTarget")(
  function* (input: TailnetConnectionInput) {
    const httpBaseUrl = yield* Effect.try({
      try: () => normalizeHttpBaseUrl(input.httpBaseUrl),
      catch: (cause) =>
        new ConnectionBlockedError({
          reason: "configuration",
          detail: cause instanceof Error ? cause.message : "The environment URL is invalid.",
        }),
    });
    return {
      httpBaseUrl,
      wsBaseUrl: deriveWsBaseUrl(httpBaseUrl),
      credential: { tailnet: true } as const,
    };
  },
);

const preparePairingRegistration = Effect.fn(
  "clientRuntime.connection.onboarding.preparePairingRegistration",
)(function* (
  input: PairingConnectionInput | ({ readonly tailnet: true } & TailnetConnectionInput),
) {
  const tailnet = "tailnet" in input;
  const target = tailnet ? yield* resolveTailnetTarget(input) : yield* resolvePairingTarget(input);
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const descriptor = yield* fetchRemoteEnvironmentDescriptor({
    httpBaseUrl: target.httpBaseUrl,
  }).pipe(Effect.mapError(mapRemoteEnvironmentError));
  // Checked before redeeming the one-time code, so a wrong link is not spent.
  if (
    input.expectedEnvironmentId !== undefined &&
    descriptor.environmentId !== input.expectedEnvironmentId
  ) {
    return yield* differentMachineError(descriptor.label);
  }
  if (tailnet && descriptor.capabilities.tailnetSignIn !== true) {
    return yield* new ConnectionBlockedError({
      reason: "authentication",
      detail: `${descriptor.label} does not sign in tailnet devices. Pair it with a code from that machine instead.`,
    });
  }
  const connectionId = bearerConnectionId(descriptor.environmentId, target.httpBaseUrl);
  const route = {
    target: new BearerConnectionTarget({
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      connectionId,
    }),
    profile: new BearerConnectionProfile({
      connectionId,
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      httpBaseUrl: target.httpBaseUrl,
      wsBaseUrl: target.wsBaseUrl,
      ...(tailnet ? { network: "tailscale" as const } : {}),
    }),
  };
  // The registry checks again under its lease; this early check keeps a refused code unspent.
  if (input.expectedEnvironmentId === undefined) {
    const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
    yield* registry.assertKnownAddress({ ...route, profile: Option.some(route.profile) });
  }
  const clientVersion = yield* ClientCapabilities.ClientAppVersion;
  const compatibilityError = environmentCompatibilityError(descriptor, clientVersion);
  // An outdated server that can self-update is still saved so it can be updated from this client.
  if (compatibilityError !== null && compatibilityError.serverUpdateRequired !== true) {
    return yield* compatibilityError;
  }
  const access = yield* bootstrapRemoteBearerSession({
    httpBaseUrl: target.httpBaseUrl,
    credential: target.credential,
    clientMetadata: presentation.metadata,
    ...(descriptor.minClientVersion === undefined ? { omitClientVersionHeader: true } : {}),
  }).pipe(Effect.mapError(mapRemoteEnvironmentError));

  return new BearerConnectionRegistration({
    ...route,
    credential: new BearerConnectionCredential({
      token: access.access_token,
    }),
  });
});

const registerPairingConnection = Effect.fn(
  "clientRuntime.connection.onboarding.registerPairingConnection",
)(function* (
  input: PairingConnectionInput | ({ readonly tailnet: true } & TailnetConnectionInput),
) {
  const registration = yield* preparePairingRegistration(input);
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const knownAddressOnly = input.expectedEnvironmentId === undefined;
  if (!(yield* registry.register(registration, { knownAddressOnly }))) {
    return registration.target.environmentId;
  }
  yield* registry.setCompatibility(registration.target.environmentId, null);
  yield* registry
    .setEnabled(registration.target.environmentId, true)
    .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }));
  return registration.target.environmentId;
});

const registerProfileVoucherConnection = Effect.fn(
  "clientRuntime.connection.onboarding.registerProfileVoucherConnection",
)(function* (input: ProfileVoucherConnectionInput) {
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const clientVersion = yield* ClientCapabilities.ClientAppVersion;
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  if (
    input.expectedEnvironmentId !== undefined &&
    input.expectedEnvironmentId !== input.voucher.targetEnvironmentId
  ) {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      ...translatableDetail(msg("Session voucher target does not match the selected machine.")),
    });
  }
  const rankedOrigins = validateAndRankPeerOrigins(input.origins);
  const normalizedOrigins = rankedOrigins.filter(isEncryptedVoucherOrigin);
  if (normalizedOrigins.length === 0) {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      ...translatableDetail(
        rankedOrigins.length > 0
          ? msg(
              "Automatic sign-in requires an HTTPS address. Pair manually to connect over plain HTTP.",
            )
          : msg("No reachable machine address was advertised for this peer."),
      ),
    });
  }

  const expectedId = input.voucher.targetEnvironmentId;
  let matchedOrigin: string | null = null;
  let matchedDescriptor: Effect.Success<
    ReturnType<typeof fetchRemoteEnvironmentDescriptor>
  > | null = null;
  let lastError: ConnectionAttemptError | null = null;

  // Probe descriptor before spending the single-use voucher nonce.
  for (const httpBaseUrl of normalizedOrigins) {
    const fetched = yield* fetchRemoteEnvironmentDescriptor({
      httpBaseUrl,
      timeoutMs: REACHABILITY_TIMEOUT_MS,
    }).pipe(Effect.mapError(mapRemoteEnvironmentError), Effect.result);
    if (fetched._tag === "Failure") {
      lastError = fetched.failure;
      continue;
    }
    if (fetched.success.environmentId !== expectedId) {
      lastError = differentMachineError(fetched.success.label);
      continue;
    }
    matchedOrigin = httpBaseUrl;
    matchedDescriptor = fetched.success;
    break;
  }

  if (matchedOrigin === null || matchedDescriptor === null) {
    return yield* (
      lastError ??
      new ConnectionBlockedError({
        reason: "configuration",
        ...translatableDetail(msg("Could not reach this machine on any advertised address.")),
      })
    );
  }

  const canonicalOrigin = normalizeHttpBaseUrl(matchedOrigin);
  const wsBaseUrl = deriveWsBaseUrl(canonicalOrigin);
  const connectionId = bearerConnectionId(matchedDescriptor.environmentId, canonicalOrigin);
  const route = {
    target: new BearerConnectionTarget({
      environmentId: matchedDescriptor.environmentId,
      label: matchedDescriptor.label,
      connectionId,
    }),
    profile: new BearerConnectionProfile({
      connectionId,
      environmentId: matchedDescriptor.environmentId,
      label: matchedDescriptor.label,
      httpBaseUrl: canonicalOrigin,
      wsBaseUrl,
    }),
  };

  const compatibilityError = environmentCompatibilityError(matchedDescriptor, clientVersion);
  if (compatibilityError !== null && compatibilityError.serverUpdateRequired !== true) {
    return yield* compatibilityError;
  }

  const access = yield* exchangeProfileSessionVoucher({
    httpBaseUrl: matchedOrigin,
    payload: {
      voucher: input.voucher,
      signatureB64: input.signatureB64,
      client: presentation.metadata,
    },
    ...(matchedDescriptor.minClientVersion === undefined ? { omitClientVersionHeader: true } : {}),
  }).pipe(Effect.mapError(mapRemoteEnvironmentError));

  const registration = new BearerConnectionRegistration({
    ...route,
    credential: new BearerConnectionCredential({
      token: access.access_token,
    }),
  });

  if (!(yield* registry.register(registration, { knownAddressOnly: false }))) {
    return registration.target.environmentId;
  }
  yield* registry.setCompatibility(registration.target.environmentId, null);
  yield* registry
    .setEnabled(registration.target.environmentId, true)
    .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }));
  return registration.target.environmentId;
});

const isBearerCredential = Schema.is(BearerConnectionCredential);

const REACHABILITY_TIMEOUT_MS = 6_000;

const reachesEnvironment = Effect.fn("clientRuntime.connection.onboarding.reachesEnvironment")(
  function* (input: { readonly host: string; readonly environmentId: EnvironmentId }) {
    const httpBaseUrl = yield* Effect.try({
      try: () => normalizeHttpBaseUrl(input.host),
      catch: () =>
        new ConnectionBlockedError({
          reason: "configuration",
          ...translatableDetail(msg("The environment URL is invalid.")),
        }),
    });
    const descriptor = yield* fetchRemoteEnvironmentDescriptor({
      httpBaseUrl,
      timeoutMs: REACHABILITY_TIMEOUT_MS,
    });
    return descriptor.environmentId === input.environmentId;
  },
  Effect.orElseSucceed(() => false),
);
const isBearerProfile = Schema.is(BearerConnectionProfile);

function sameHttpBaseUrl(route: ConnectionRoute, input: BearerConnectionUpdateInput): boolean {
  try {
    return normalizeHttpBaseUrl(input.httpBaseUrl) === routeHttpBaseUrl(route);
  } catch {
    return false;
  }
}

const updateBearerConnection = Effect.fn(
  "clientRuntime.connection.onboarding.updateBearerConnection",
)(function* (input: BearerConnectionUpdateInput) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
  const saved = (yield* SubscriptionRef.get(registry.entries)).get(input.environmentId);
  const routes = saved === undefined ? [] : connectionRoutes(saved);
  const shown = routes.find((candidate) => candidate.target._tag === "BearerConnectionTarget");
  // A learned route borrows the credential of the route it was learned over and
  // is replaced whenever the server reports again, so the edit lands on the owner.
  const owner =
    shown === undefined || !isLearned(shown)
      ? shown
      : routes.find(
          (candidate) =>
            connectionRouteId(candidate.target) ===
            credentialConnectionId(connectionRouteId(shown.target)),
        );
  const entry = saved === undefined || owner === undefined ? saved : routeEntry(saved, owner);
  const credential =
    entry?.target._tag === "BearerConnectionTarget"
      ? yield* credentials.get(entry.target.connectionId)
      : Option.none();
  // Leaving the shown learned address as it was renames without moving the owner.
  const ownerUrl = owner === undefined ? null : routeHttpBaseUrl(owner);
  const edit =
    shown !== undefined && shown !== owner && ownerUrl !== null && sameHttpBaseUrl(shown, input)
      ? { ...input, httpBaseUrl: ownerUrl }
      : input;
  const registration = yield* prepareBearerConnectionUpdate({
    input: edit,
    entry: Option.fromUndefinedOr(entry),
    credential,
  });
  yield* registry.register(registration);
});

export const prepareBearerConnectionUpdate = Effect.fn(
  "clientRuntime.connection.onboarding.prepareBearerConnectionUpdate",
)(function* (options: {
  readonly input: BearerConnectionUpdateInput;
  readonly entry: Option.Option<ConnectionCatalogEntry>;
  readonly credential: Option.Option<ConnectionCredential>;
}) {
  const entry = Option.getOrNull(options.entry);
  if (
    entry === undefined ||
    entry === null ||
    entry.target._tag !== "BearerConnectionTarget" ||
    Option.isNone(entry.profile) ||
    !isBearerProfile(entry.profile.value)
  ) {
    return yield* new ConnectionBlockedError({
      reason: "configuration",
      ...translatableDetail(msg("Only saved bearer environments can be edited.")),
    });
  }

  const credential = options.credential;
  if (Option.isNone(credential) || !isBearerCredential(credential.value)) {
    return yield* new ConnectionBlockedError({
      reason: "authentication",
      ...translatableDetail(msg("The saved bearer credential is unavailable.")),
    });
  }

  // The server names itself, so a new address keeps the saved name.
  const label = entry.target.label;
  const httpBaseUrl = yield* Effect.try({
    try: () => normalizeHttpBaseUrl(options.input.httpBaseUrl),
    catch: (cause) =>
      new ConnectionBlockedError({
        reason: "configuration",
        ...(cause instanceof Error
          ? detailFromError(cause)
          : translatableDetail(msg("The environment URL is invalid."))),
      }),
  });
  const connectionId = entry.target.connectionId;
  const savedProfile = entry.profile.value;
  return new BearerConnectionRegistration({
    target: new BearerConnectionTarget({
      environmentId: options.input.environmentId,
      label,
      connectionId,
    }),
    profile: new BearerConnectionProfile({
      connectionId,
      environmentId: options.input.environmentId,
      label,
      httpBaseUrl,
      wsBaseUrl: deriveWsBaseUrl(httpBaseUrl),
      // A moved address may sit off the tailnet.
      ...(savedProfile.network === undefined || savedProfile.httpBaseUrl !== httpBaseUrl
        ? {}
        : { network: savedProfile.network }),
    }),
    credential: credential.value,
  });
});

const provisionSshRegistration = Effect.fn(
  "clientRuntime.connection.onboarding.prepareSshRegistration",
)(function* (input: SshConnectionInput) {
  const gateway = yield* ClientCapabilities.SshEnvironmentGateway;
  const provisioned = yield* gateway.provision(input.target, input.expectedEnvironmentId);
  const connectionId = `ssh:${provisioned.environmentId}:${sshTargetKey(provisioned.bootstrap.target)}`;
  const label = input.label?.trim() || provisioned.label || provisioned.bootstrap.target.alias;

  const registration = new SshConnectionRegistration({
    target: new SshConnectionTarget({
      environmentId: provisioned.environmentId,
      label,
      connectionId,
    }),
    profile: new SshConnectionProfile({
      connectionId,
      environmentId: provisioned.environmentId,
      label,
      target: provisioned.bootstrap.target,
    }),
    credential: new BearerConnectionCredential({ token: provisioned.bearerToken }),
  });
  return {
    registration,
    finishTunnelClaim: provisioned.finishTunnelClaim,
    sshTunnelClaim: provisioned.bootstrap.tunnelClaim,
  };
});

const registerSshConnection = Effect.fn(
  "clientRuntime.connection.onboarding.registerSshConnection",
)(function* (input: SshConnectionInput) {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const { registration, finishTunnelClaim, sshTunnelClaim } = yield* restore(
        provisionSshRegistration(input),
      );
      const { environmentId, label } = registration.target;
      // Once the write starts, its outcome must decide whether the tunnel is retained.
      const registered = yield* Effect.gen(function* () {
        if (
          input.expectedEnvironmentId !== undefined &&
          environmentId !== input.expectedEnvironmentId
        ) {
          return yield* differentMachineError(label);
        }
        return yield* registry.register(registration, {
          knownAddressOnly: input.expectedEnvironmentId === undefined,
          ...(sshTunnelClaim === undefined ? {} : { sshTunnelClaim }),
        });
      }).pipe(
        Effect.onExit(
          (exit) => finishTunnelClaim?.(Exit.isSuccess(exit) && exit.value) ?? Effect.void,
        ),
      );
      if (registered) {
        yield* registry.setCompatibility(environmentId, null);
        yield* registry
          .setEnabled(environmentId, true)
          .pipe(Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.void }));
      }
      return environmentId;
    }),
  );
});

/** @public */
export const make = Effect.gen(function* () {
  const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
  const presentation = yield* ClientCapabilities.ClientPresentation;
  const httpClient = yield* HttpClient.HttpClient;
  const ssh = yield* ClientCapabilities.SshEnvironmentGateway;
  const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;

  // Provisioning retains the delegated onboarding operation spans.
  return ConnectionOnboarding.of({
    registerPairing: Effect.fnUntraced(
      function* (input) {
        return yield* registerPairingConnection(input);
      },
      Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
      Effect.provideService(ClientCapabilities.ClientPresentation, presentation),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    ),
    registerTailnet: Effect.fnUntraced(
      function* (input) {
        return yield* registerPairingConnection({ ...input, tailnet: true });
      },
      Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
      Effect.provideService(ClientCapabilities.ClientPresentation, presentation),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    ),
    registerSsh: Effect.fnUntraced(
      function* (input) {
        return yield* registerSshConnection(input);
      },
      Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
      Effect.provideService(ClientCapabilities.SshEnvironmentGateway, ssh),
    ),
    registerProfileVoucher: Effect.fnUntraced(
      function* (input) {
        return yield* registerProfileVoucherConnection(input);
      },
      Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
      Effect.provideService(ClientCapabilities.ClientPresentation, presentation),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    ),
    updateBearer: Effect.fnUntraced(
      function* (input) {
        return yield* updateBearerConnection(input);
      },
      Effect.provideService(EnvironmentRegistry.EnvironmentRegistry, registry),
      Effect.provideService(ConnectionCredentialStore.ConnectionCredentialStore, credentials),
    ),
    reaches: Effect.fnUntraced(
      function* (input) {
        return yield* reachesEnvironment(input);
      },
      Effect.provideService(HttpClient.HttpClient, httpClient),
    ),
  });
});

export const layer = Layer.effect(ConnectionOnboarding, make);
