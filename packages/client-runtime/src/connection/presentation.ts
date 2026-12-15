import type { ServerConfig, VersionMismatchDetails } from "@onicode/contracts";
import { isLocalLoopbackHost } from "@onicode/shared/hostClassification";
import * as Option from "effect/Option";
import { mFallback, msg, type M } from "gt-i18n";

import { type MarkedText, resolveMarkedText } from "../errors/translatable.ts";
import type { ConnectionCatalogEntry } from "./catalog.ts";
import type { ConnectionTarget, SupervisorConnectionState } from "./model.ts";
import { connectionRouteId, connectionRoutes, routeHttpBaseUrl } from "./routes.ts";

export type EnvironmentConnectionPhase =
  | "available"
  | "offline"
  | "connecting"
  | "reconnecting"
  | "connected"
  | "error"
  | "unsupported";

export interface EnvironmentConnectionPresentation {
  readonly phase: EnvironmentConnectionPhase;
  readonly error: string | null;
  /** `error` as marked text, when the failure carries it. Read both through `connectionErrorText`. */
  readonly i18nError?: MarkedText;
  readonly traceId: string | null;
  /** Structured version mismatch details when blocked on version sync. */
  readonly versionMismatch?: VersionMismatchDetails;
}

/**
 * Provider statuses are pushed every few minutes with fresh `checkedAt` stamps, and every root
 * coordinator reads environment presentations. Leaving them out keeps a presentation stable
 * across those pushes; provider readers subscribe to the server's providers atom instead.
 */
export type EnvironmentServerConfig = Omit<ServerConfig, "providers">;

export interface EnvironmentPresentation {
  readonly entry: ConnectionCatalogEntry;
  readonly connection: EnvironmentConnectionPresentation;
  readonly serverConfig: EnvironmentServerConfig | null;
  /** See `SupervisorConnectionState.refusedRouteIds`. */
  readonly refusedRouteIds: ReadonlyArray<string>;
}

function failureError(
  failure: SupervisorConnectionState["lastFailure"],
): Pick<EnvironmentConnectionPresentation, "error" | "i18nError" | "traceId" | "versionMismatch"> {
  const versionMismatch =
    failure?._tag === "ConnectionBlockedError" ? failure.versionMismatch : undefined;
  return {
    error: failure?.message ?? null,
    ...(failure?.i18nMessage !== undefined ? { i18nError: failure.i18nMessage } : {}),
    traceId: failure?.traceId ?? null,
    ...(versionMismatch !== undefined ? { versionMismatch } : {}),
  };
}

export function presentConnectionState(
  state: SupervisorConnectionState,
): EnvironmentConnectionPresentation {
  switch (state.phase) {
    case "available":
      return { phase: "available", error: null, traceId: null };
    case "offline":
      return { phase: "offline", error: null, traceId: null };
    case "connecting":
      return {
        phase: state.attempt <= 1 && state.lastFailure === null ? "connecting" : "reconnecting",
        ...failureError(state.lastFailure),
      };
    case "connected":
      return { phase: "connected", error: null, traceId: null };
    case "backoff":
      return {
        phase: "reconnecting",
        ...failureError(state.lastFailure),
      };
    case "blocked":
      return {
        phase: state.lastFailure?.reason === "unsupported" ? "unsupported" : "error",
        ...failureError(state.lastFailure),
      };
  }
}

/** The connection's error in the active language, or null when it has none. */
export function connectionErrorText(
  connection: Pick<EnvironmentConnectionPresentation, "error" | "i18nError">,
  resolve: M = mFallback,
): string | null {
  if (connection.error === null) return null;
  return connection.i18nError !== undefined
    ? resolveMarkedText(connection.i18nError, resolve)
    : connection.error;
}

export function connectionStatusText(
  connection: EnvironmentConnectionPresentation,
  resolve: M = mFallback,
): string {
  const error = connectionErrorText(connection, resolve);
  switch (connection.phase) {
    case "available":
      return resolve(msg({ context: "connection status" })`Available`);
    case "offline":
      return resolve(msg({ context: "connection status" })`Offline`);
    case "connecting":
      return resolve(msg("Connecting…"));
    case "reconnecting":
      return error
        ? resolve(msg`Failed to connect. Reconnecting… Reason: ${{ error }}`)
        : resolve(msg("Reconnecting…"));
    case "connected":
      return resolve(msg({ context: "connection status" })`Connected`);
    case "unsupported":
      if (connection.versionMismatch?.outdatedSide === "server") {
        return resolve(msg("Server update required"));
      }
      if (
        connection.versionMismatch?.outdatedSide === "client" ||
        connection.versionMismatch?.outdatedSide === "both"
      ) {
        return resolve(msg("App update required"));
      }
      return resolve(msg("Client not supported"));
    case "error":
      return error
        ? resolve(msg`Connection failed. Reason: ${{ error }}`)
        : resolve(msg("Connection failed"));
  }
}

export function connectionStatusTitle(
  connection: EnvironmentConnectionPresentation,
  resolve: M = mFallback,
): string {
  if (connection.phase === "reconnecting" && connection.error) {
    return resolve(msg("Failed to connect. Reconnecting…"));
  }
  return connectionStatusText({ ...connection, error: null }, resolve);
}

/**
 * The connected route wins, then the first saved route with an address. SSH routes ride a
 * local forward that disappears with the client, so they have no stable address.
 */
export function environmentMcpUrl(input: {
  readonly entry: ConnectionCatalogEntry;
  readonly connectedTarget?: ConnectionTarget | null | undefined;
}): string | null {
  return routeMcpUrls(input)[0] ?? null;
}

/**
 * The MCP address for an environment an agent can sign in at, in the same route order. Agents
 * only sign in over https or loopback, so a plain-http LAN address is not offered.
 */
export function signInMcpUrl(input: {
  readonly entry: ConnectionCatalogEntry;
  readonly connectedTarget?: ConnectionTarget | null | undefined;
}): string | null {
  return routeMcpUrls(input).find(isAgentSignInMcpUrl) ?? null;
}

function routeMcpUrls(input: {
  readonly entry: ConnectionCatalogEntry;
  readonly connectedTarget?: ConnectionTarget | null | undefined;
}): ReadonlyArray<string> {
  const connectedRouteId = input.connectedTarget ? connectionRouteId(input.connectedTarget) : null;
  const routes = connectionRoutes(input.entry);
  const connectedRoute = routes.find(
    (route) => connectionRouteId(route.target) === connectedRouteId,
  );
  return (connectedRoute ? [connectedRoute, ...routes] : routes).flatMap((route) => {
    const httpBaseUrl = routeHttpBaseUrl(route);
    const mcpUrl = httpBaseUrl === null ? null : mcpUrlFromBase(httpBaseUrl);
    return mcpUrl === null ? [] : [mcpUrl];
  });
}

function isAgentSignInMcpUrl(mcpUrl: string): boolean {
  const url = new URL(mcpUrl);
  return url.protocol === "https:" || isLocalLoopbackHost(url.hostname);
}

function mcpUrlFromBase(httpBaseUrl: string): string | null {
  let url: URL;
  try {
    url = new URL(httpBaseUrl);
  } catch {
    return null;
  }
  url.pathname = "/mcp";
  url.search = "";
  url.hash = "";
  return url.toString();
}

export function connectionCatalogDisplayUrl(entry: ConnectionCatalogEntry): string | null {
  switch (entry.target._tag) {
    case "PrimaryConnectionTarget":
      return entry.target.httpBaseUrl;
    case "BearerConnectionTarget":
      return Option.isSome(entry.profile) && entry.profile.value._tag === "BearerConnectionProfile"
        ? entry.profile.value.httpBaseUrl
        : null;
    case "SshConnectionTarget":
      return Option.isSome(entry.profile) && entry.profile.value._tag === "SshConnectionProfile"
        ? `${entry.profile.value.target.username}@${entry.profile.value.target.hostname}`
        : null;
  }
}
