import { EnvironmentId, type ExecutionEnvironmentDescriptor } from "@onicode/contracts";
import { resolveRemoteWebSocketConnectionUrl } from "./remote.ts";
import { environmentCompatibilityError } from "../connection/compatibility.ts";
import { environmentMismatchError, mapRemoteEnvironmentError } from "../connection/errors.ts";
import type { ConnectionAttemptError, PreparedHttpAuthorization } from "../connection/model.ts";
import { isNearbyAddress } from "../connection/routes.ts";
import { fetchRemoteEnvironmentDescriptor } from "../environment/descriptor.ts";
import { ClientAppVersion } from "../platform/capabilities.ts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as HttpClient from "effect/http/HttpClient";

export interface AuthorizedRemoteEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly httpBaseUrl: string;
  readonly socketUrl: string;
  readonly httpAuthorization: PreparedHttpAuthorization;
  readonly descriptor?: ExecutionEnvironmentDescriptor;
  /** True when an isolated `update` WebSocket ticket was issued for an update-only socket. */
  readonly updateOnly?: boolean;
}

export class RemoteEnvironmentAuthorization extends Context.Service<
  RemoteEnvironmentAuthorization,
  {
    readonly authorizeBearer: (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly httpBaseUrl: string;
      readonly wsBaseUrl: string;
      readonly bearerToken: string;
      /** An SSH forward listens on loopback but reaches a remote host. */
      readonly viaSsh?: true;
      /** Selects `"update"` when preparing an update-only socket for an outdated server. */
      readonly ticketUse?: "rpc" | "update";
      /** Skips feed floor above serverVersion for Desktop's own primary embedded backend while keeping exact parity. */
      readonly ignoreMinClientFloor?: boolean;
    }) => Effect.Effect<AuthorizedRemoteEnvironment, ConnectionAttemptError>;
    /**
     * Lets the next direct authorization of this address skip its own descriptor
     * read. Kept only where the address reaches the same machine on every network.
     */
    readonly rememberCheckedDescriptor: (
      httpBaseUrl: string,
      descriptor: Option.Option<ExecutionEnvironmentDescriptor>,
      keepsItsHost: boolean,
    ) => Effect.Effect<void>;
  }
>()("@onicode/client-runtime/authorization/service/RemoteEnvironmentAuthorization") {}

const CHECKED_DESCRIPTOR_TTL_NANOS = 5_000_000_000n;
// A loopback or LAN host answers well inside this, so a dead one frees its attempt sooner.
const NEARBY_DESCRIPTOR_TIMEOUT_MS = 3_000;

const make = Effect.gen(function* () {
  const httpClient = yield* HttpClient.HttpClient;

  // A route or host check hands its descriptor to the connect it leads to, once,
  // so the connect skips a round trip. Only over HTTPS or loopback: any other
  // plain http address can belong to another machine after a network change.
  const checkedDescriptors = new Map<
    string,
    { readonly descriptor: ExecutionEnvironmentDescriptor; readonly at: bigint }
  >();

  /**
   * A saved LAN address can belong to another machine on a different network.
   */
  const verifyDirectEndpoint = Effect.fn("clientRuntime.connection.remote.verifyDirectEndpoint")(
    function* (input: {
      readonly expectedEnvironmentId: EnvironmentId;
      readonly httpBaseUrl: string;
      readonly viaSsh?: true;
    }) {
      const checked = checkedDescriptors.get(input.httpBaseUrl);
      checkedDescriptors.delete(input.httpBaseUrl);
      // A remembered mismatch still reads again, so a host that answers for the
      // right environment a moment later is not blocked.
      const descriptor =
        checked !== undefined &&
        checked.descriptor.environmentId === input.expectedEnvironmentId &&
        (yield* Clock.monotonicTimeNanos) - checked.at <= CHECKED_DESCRIPTOR_TTL_NANOS
          ? checked.descriptor
          : yield* fetchRemoteEnvironmentDescriptor({
              httpBaseUrl: input.httpBaseUrl,
              ...(input.viaSsh !== true && isNearbyAddress(input.httpBaseUrl)
                ? { timeoutMs: NEARBY_DESCRIPTOR_TIMEOUT_MS }
                : {}),
            }).pipe(
              Effect.mapError(mapRemoteEnvironmentError),
              Effect.provideService(HttpClient.HttpClient, httpClient),
            );
      if (descriptor.environmentId !== input.expectedEnvironmentId) {
        return yield* environmentMismatchError();
      }
      return descriptor;
    },
  );

  const authorizeBearer = Effect.fn("clientRuntime.connection.remote.authorizeBearer")(function* (
    input: Parameters<RemoteEnvironmentAuthorization["Service"]["authorizeBearer"]>[0],
  ) {
    const descriptor = yield* verifyDirectEndpoint(input);
    const clientVersion = yield* ClientAppVersion;
    if (input.ticketUse !== "update") {
      const compatibilityError = environmentCompatibilityError(
        descriptor,
        clientVersion,
        input.ignoreMinClientFloor === true ? { ignoreMinClientFloor: true } : undefined,
      );
      if (compatibilityError !== null) {
        return yield* compatibilityError;
      }
    }
    const supportsUpdateTicket =
      input.ticketUse === "update" && descriptor.minClientVersion !== undefined;
    const requestedUse: "rpc" | "update" = supportsUpdateTicket ? "update" : "rpc";
    const omitLegacyVersionHeader = input.ticketUse === "update" && !supportsUpdateTicket;
    const resolveSocket = (use: "rpc" | "update", omitClientVersionHeader: boolean) =>
      resolveRemoteWebSocketConnectionUrl({
        wsBaseUrl: input.wsBaseUrl,
        httpBaseUrl: input.httpBaseUrl,
        bearerToken: input.bearerToken,
        use,
        ...(omitClientVersionHeader ? { omitClientVersionHeader: true } : {}),
      }).pipe(Effect.map((socketUrl) => ({ socketUrl, updateOnly: use === "update" })));
    const { socketUrl, updateOnly } = yield* resolveSocket(
      requestedUse,
      omitLegacyVersionHeader,
    ).pipe(
      Effect.catchIf(
        (error) =>
          requestedUse === "update" &&
          (error._tag === "EnvironmentRequestInvalidError" ||
            error._tag === "EnvironmentResourceNotFoundError" ||
            (error._tag === "RemoteEnvironmentAuthUndeclaredStatusError" &&
              (error.status === 400 || error.status === 404))),
        // Pre-version-sync servers predate `/api/auth/websocket-ticket/update`; fall back to an
        // `rpc` ticket solely to run the self-update bootstrap on those legacy hosts.
        () => resolveSocket("rpc", true),
      ),
      Effect.mapError(mapRemoteEnvironmentError),
      Effect.provideService(HttpClient.HttpClient, httpClient),
    );
    return {
      environmentId: descriptor.environmentId,
      label: descriptor.label,
      httpBaseUrl: input.httpBaseUrl,
      socketUrl,
      descriptor,
      updateOnly,
      httpAuthorization: {
        _tag: "Bearer" as const,
        token: input.bearerToken,
      },
    };
  });

  return RemoteEnvironmentAuthorization.of({
    authorizeBearer,
    // Untraced: it runs on every route and host check.
    rememberCheckedDescriptor: Effect.fnUntraced(function* (httpBaseUrl, descriptor, keepsItsHost) {
      if (Option.isNone(descriptor) || !keepsItsHost) {
        checkedDescriptors.delete(httpBaseUrl);
        return;
      }
      checkedDescriptors.set(httpBaseUrl, {
        descriptor: descriptor.value,
        at: yield* Clock.monotonicTimeNanos,
      });
    }),
  });
});

export const layer = Layer.effect(RemoteEnvironmentAuthorization, make);
