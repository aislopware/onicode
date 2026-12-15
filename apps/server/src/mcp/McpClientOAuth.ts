// Onicode signs agents' MCP servers in itself and keeps the tokens in its secret store.
// Only code mode's connections read them, to add them to the upstream request; they never reach
// provider config, logs, transcripts or tool output.
import type { ResolvedMcpServer } from "@onicode/contracts";
import * as SecretResolver from "@onicode/secret-provider-core/server/SecretResolver";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FiberMap from "effect/FiberMap";
import * as Base64Url from "effect/encoding/Base64Url";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as KeyedLock from "@onicode/shared/KeyedLock";
import { pastedUrl } from "@onicode/shared/oauthCallback";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { resolveMcpServerSecrets } from "../mcpServerSecrets.ts";
import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import {
  parseCredentialDestination,
  parseDiscoveredDestination,
} from "./mcpUpstreamDestination.ts";

/** Safe to show: never carries a URL with a code, a token or a secret. */
export class McpClientOAuthError extends Schema.TaggedError<McpClientOAuthError>()(
  "McpClientOAuthError",
  {
    server: Schema.String,
    detail: Schema.String,
    /** Onicode refused where the server sends its sign-in; no other client may sign it in either. */
    untrusted: Schema.optional(Schema.Boolean),
    /** The authorization server refused the grant or client; retrying won't help. */
    rejected: Schema.optional(Schema.Boolean),
  },
) {}

const StoredToken = Schema.fromJsonString(
  Schema.Struct({
    accessToken: Schema.String,
    refreshToken: Schema.optional(Schema.String),
    /** Epoch milliseconds. */
    expiresAt: Schema.optional(Schema.Number),
    tokenEndpoint: Schema.String,
    clientId: Schema.String,
    /** Only a secret the server issued at registration; a registered client's stays in settings. */
    issuedClientSecret: Schema.optional(Schema.String),
    /** The client came from settings, so its secret is read from there and only for this client. */
    configuredClient: Schema.optional(Schema.Boolean),
    /** The authorization server that issued the grant; refresh only goes to its token endpoint. */
    issuer: Schema.String,
    /** The token endpoint takes the client secret only as HTTP Basic. */
    basicAuth: Schema.optional(Schema.Boolean),
    resource: Schema.String,
    /** The server's URL when it was signed in; a changed URL needs a new sign-in. */
    url: Schema.String,
  }),
);
type StoredToken = typeof StoredToken.Type;
const decodeStored = Schema.decodeUnknownOption(StoredToken);
const encodeStored = Schema.encodeEffect(StoredToken);
const JsonObject = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeJsonObject = Schema.decodeUnknownOption(JsonObject);
const encodeRegistration = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown)),
);

interface Discovery {
  /** The resource identifier tokens are requested for: the one its metadata names, else the URL. */
  readonly resource: string;
  readonly issuer: string;
  /** The issuer exactly as its metadata names it; RFC 9207 compares `iss` to this string. */
  readonly issuerIdentifier: string;
  /** The issuer sends `iss` with every authorization response. */
  readonly issParameterSupported: boolean;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly registrationEndpoint: string | undefined;
  /** The metadata names a registration endpoint this server may not send requests to. */
  readonly registrationRefused: boolean;
  readonly scopes: ReadonlyArray<string>;
  readonly basicAuthOnly: boolean;
}

/** `untrusted`: the documents name an address the server may not send sign-in requests to. */
type Discovered = Discovery | "untrusted" | null;

interface PendingSignIn {
  readonly startedAt: number;
  readonly configuredClient: boolean;
  readonly state: string;
  readonly verifier: string;
  readonly redirectUri: string;
  readonly clientId: string;
  readonly issuedClientSecret: string | undefined;
  readonly discovery: Discovery;
  readonly url: string;
}

const REFRESH_MARGIN_MS = 5 * 60_000;
/** The background refresh waits at least this long, so a short-lived or unrefreshable token never spins. */
const BACKGROUND_RETRY_MS = 60_000;
/** Upper bound on exponential backoff between background refresh retries during an issuer outage. */
const BACKGROUND_RETRY_MAX_MS = 30 * 60_000;
const backgroundRetryDelayMs = (failures: number) =>
  Math.min(BACKGROUND_RETRY_MS * 2 ** Math.min(failures - 1, 10), BACKGROUND_RETRY_MAX_MS);
const PENDING_TTL_MS = 10 * 60_000;
/** RFC 6749 token error codes; anything else an upstream sends is not shown. */
const OAUTH_ERROR_CODES: ReadonlySet<string> = new Set([
  "invalid_request",
  "invalid_client",
  "invalid_grant",
  "unauthorized_client",
  "unsupported_grant_type",
  "invalid_scope",
  "access_denied",
  "server_error",
  "temporarily_unavailable",
]);
const DISCOVERY_TTL_MS = 10 * 60_000;
/** Metadata and token responses are small JSON; a larger body is not one Onicode will hold. */
const MAX_RESPONSE_BYTES = 256 * 1024;
/**
 * Token errors that mean the grant itself is gone. A refused client (`invalid_client`,
 * `unauthorized_client`) is a settings problem: fixing the client recovers the same grant.
 */
const TERMINAL_OAUTH_ERRORS: ReadonlySet<string> = new Set(["invalid_grant"]);
const REQUEST_TIMEOUT = "15 seconds";

const stringOf = (value: unknown) => (typeof value === "string" ? value : undefined);

/** The body as text, or undefined once it passes `MAX_RESPONSE_BYTES`; it is read no further. */
const readCapped = <E>(body: Stream.Stream<Uint8Array, E>) =>
  Effect.suspend(() => {
    const chunks: Array<Uint8Array> = [];
    let size = 0;
    let over = false;
    return body.pipe(
      Stream.takeWhile((chunk) => {
        size += chunk.byteLength;
        over = size > MAX_RESPONSE_BYTES;
        if (!over) chunks.push(chunk);
        return !over;
      }),
      Stream.runDrain,
      Effect.map(() => {
        if (over) return undefined;
        const bytes = new Uint8Array(size);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
        return new TextDecoder().decode(bytes);
      }),
    );
  });

/** A pasted address may lack its scheme; `localhost:3118/…` would otherwise parse as one. */
function parsePasted(text: string): URL | undefined {
  try {
    return pastedUrl(text);
  } catch {
    return undefined;
  }
}

/** Equal as identifiers: RFC 8414 and 9728 compare them exactly, a trailing slash aside. */
const sameIdentifier = (left: string, right: string) =>
  left.replace(/\/$/, "") === right.replace(/\/$/, "");

const RESOURCE_METADATA_PATH = "/.well-known/oauth-protected-resource";

/**
 * The resource a metadata document names covers the server's URL: the same origin, at or above
 * its path. Slack names its origin from the origin's document, as the MCP SDK accepts.
 */
const coversResource = (named: string, url: URL) => {
  if (!URL.canParse(named)) return false;
  const resource = new URL(named);
  const path = resource.pathname.replace(/\/$/, "");
  return (
    // Written canonically, so no `#`, `?`, `@`, dot segment or stray whitespace hides in it and
    // the identifier sent on is the one compared.
    (resource.href === named || resource.href === `${named}/`) &&
    resource.origin === url.origin &&
    resource.search === "" &&
    resource.hash === "" &&
    resource.username === "" &&
    resource.password === "" &&
    (url.pathname === path || url.pathname.startsWith(`${path}/`))
  );
};

/**
 * Only the origin serves `/.well-known`, so only its two documents for this server may name a
 * resource above the server's path; one elsewhere may be the path's own, which could claim its
 * neighbours' tokens. Exact paths: a proxy may decode an encoded `/` into another route.
 */
const originsOwnDocument = (from: URL, server: URL) =>
  from.search === "" &&
  !/%(?:2f|5c)/i.test(server.pathname) &&
  (from.pathname === RESOURCE_METADATA_PATH ||
    from.pathname === `${RESOURCE_METADATA_PATH}${server.pathname === "/" ? "" : server.pathname}`);

const configuredOAuth = (server: ResolvedMcpServer) =>
  server.transport.type === "http" ? server.transport.oauth : undefined;
const configuredSecret = (server: ResolvedMcpServer) =>
  configuredOAuth(server)?.clientSecret?.value || undefined;
const hasConfiguredSecret = (server: ResolvedMcpServer) => {
  const clientSecret = configuredOAuth(server)?.clientSecret;
  return Boolean(clientSecret?.value || clientSecret?.secret !== undefined);
};

/**
 * Where a client from settings may sign in: the issuer pinned in settings, else, when it has a
 * secret, only the server's own origin. Discovery alone never decides where a secret goes.
 */
const configuredIssuerAllowed = (server: ResolvedMcpServer, issuer: string) => {
  const pinned = configuredOAuth(server)?.issuer;
  if (pinned !== undefined) return sameIdentifier(pinned, issuer);
  if (!hasConfiguredSecret(server) || server.transport.type !== "http") return true;
  return new URL(issuer).origin === new URL(server.transport.url).origin;
};

/**
 * A client secret from settings goes only to the issuer's own origin or the exact endpoint pinned
 * in settings. Without one, everything sent there (codes, verifiers, a secret the issuer itself
 * issued, refresh tokens) came from that issuer, so the token endpoint its verified metadata
 * names is trusted: providers such as PlanetScale serve it from another host.
 */
const tokenEndpointTrusted = (server: ResolvedMcpServer, issuer: string, endpoint: string) => {
  const pinned = configuredOAuth(server)?.tokenEndpoint;
  // Exactly the pinned address: secrets go where the request goes, slash and all.
  if (pinned !== undefined) return URL.canParse(pinned) && new URL(pinned).href === endpoint;
  if (!hasConfiguredSecret(server)) return true;
  return new URL(endpoint).origin === new URL(issuer).origin;
};

/**
 * A grant serves the client and endpoints it was issued for: a settings change of client, issuer
 * or token endpoint retires it before anything is sent with it.
 */
const grantMatches = (
  server: ResolvedMcpServer,
  grant: {
    readonly configuredClient?: boolean | undefined;
    readonly clientId: string;
    readonly issuer: string;
    readonly tokenEndpoint: string;
  },
) => {
  const configured = configuredOAuth(server);
  if (!tokenEndpointTrusted(server, grant.issuer, grant.tokenEndpoint)) return false;
  if (grant.configuredClient !== true) return configured === undefined;
  return configured?.clientId === grant.clientId && configuredIssuerAllowed(server, grant.issuer);
};

/** A grant saved before discovery was checked may name an address it now refuses. */
const grantAddressesAllowed = (grant: StoredToken) => {
  const server = parseCredentialDestination(grant.url);
  return (
    server !== undefined &&
    parseDiscoveredDestination(grant.issuer, server) !== undefined &&
    parseDiscoveredDestination(grant.tokenEndpoint, server) !== undefined
  );
};

function discoveryFrom(
  server: URL,
  resource: string,
  issuer: string,
  protectedResource: Readonly<Record<string, unknown>> | undefined,
  authServer: Readonly<Record<string, unknown>> | undefined,
): Discovered {
  // The metadata must name the issuer it was fetched for, or another server's endpoints could
  // stand in for it (RFC 8414 §3.3).
  const named = stringOf(authServer?.issuer);
  if (named === undefined || !sameIdentifier(named, issuer)) return null;
  // Codes, verifiers, client secrets and refresh tokens go to these, so each must pass the
  // credential policy, and may reach this machine only when the server is on it. Null: refused.
  const endpoint = (value: unknown) => {
    const text = stringOf(value);
    if (text === undefined) return undefined;
    return parseDiscoveredDestination(text, server)?.toString() ?? null;
  };
  const authorizationEndpoint = endpoint(authServer?.authorization_endpoint);
  const tokenEndpoint = endpoint(authServer?.token_endpoint);
  const registrationEndpoint = endpoint(authServer?.registration_endpoint);
  if (authorizationEndpoint === null || tokenEndpoint === null) return "untrusted";
  if (authorizationEndpoint === undefined || tokenEndpoint === undefined) return null;
  const scopes = protectedResource?.scopes_supported;
  const methods = authServer?.token_endpoint_auth_methods_supported;
  return {
    resource,
    issuer,
    issuerIdentifier: named,
    issParameterSupported: authServer?.authorization_response_iss_parameter_supported === true,
    authorizationEndpoint,
    tokenEndpoint,
    // Like the token endpoint, wherever the issuer's verified metadata puts it: registration
    // sends no secret, and any secret it issues is the issuer's own.
    registrationEndpoint: registrationEndpoint ?? undefined,
    registrationRefused: registrationEndpoint === null,
    scopes: Array.isArray(scopes)
      ? scopes.filter((scope): scope is string => typeof scope === "string")
      : [],
    // RFC 8414 §2: without the list, the server takes `client_secret_basic`.
    basicAuthOnly:
      methods === undefined ||
      (Array.isArray(methods) &&
        methods.includes("client_secret_basic") &&
        !methods.includes("client_secret_post")),
  };
}

export interface McpOAuthSyncCoordinatorShape {
  /** Whether this host is the single refresher owner that should arm proactive `refreshAhead`. */
  readonly shouldArmBackgroundRefresh: (secretKey: string) => Effect.Effect<boolean>;
  /**
   * Before a non-owner attempts an on-demand refresh, decides whether takeover is allowed
   * (e.g. token expired and refresher owner unreachable past the grace window) or deferred.
   */
  readonly beforeOnDemandRefresh: (input: {
    readonly secretKey: string;
    readonly expiredMsAgo: number;
    readonly refused: boolean;
  }) => Effect.Effect<"allow" | "defer">;
  /** Called after this host completes a sign-in or refresh so Profile Sync publishes with updated epoch. */
  readonly onGrantRefreshed: (secretKey: string, tookOver: boolean) => Effect.Effect<void>;
  /**
   * Called when upstream terminally rejects a refresh (`invalid_grant`). Returns `false` for
   * non-owners so a stale local refresh attempt cannot wipe a grant the owner already rotated.
   */
  readonly allowForgetOnRejectedRefresh: (secretKey: string) => Effect.Effect<boolean>;
}

export class McpOAuthSyncCoordinator extends Context.Service<
  McpOAuthSyncCoordinator,
  McpOAuthSyncCoordinatorShape
>()("onicode/mcp/McpClientOAuth/McpOAuthSyncCoordinator") {}

export class McpClientOAuth extends Context.Service<
  McpClientOAuth,
  {
    /** The page to approve on. Its redirect is a loopback address the user pastes back. */
    readonly start: (
      server: ResolvedMcpServer,
    ) => Effect.Effect<{ readonly authorizationUrl: string }, McpClientOAuthError>;
    readonly complete: (
      server: ResolvedMcpServer,
      callbackUrl: string,
    ) => Effect.Effect<void, McpClientOAuthError>;
    /**
     * `noSignIn`: it answers but offers no OAuth sign-in; `unreachable`: nothing answered.
     * Undefined for a server with no address, which runs as a command, or one Onicode won't reach.
     */
    readonly status: (
      server: ResolvedMcpServer,
    ) => Effect.Effect<"signedIn" | "signedOut" | "noSignIn" | "unreachable" | undefined>;
    /** A fresh access token; undefined when Onicode holds no usable sign-in for the server's URL. */
    readonly accessToken: (
      server: ResolvedMcpServer,
      refused?: string,
    ) => Effect.Effect<string | undefined>;
    readonly holdsToken: (server: ResolvedMcpServer) => Effect.Effect<boolean>;
    /** Forgets Onicode's sign-in to the server, and any sign-in still waiting for its address. */
    readonly signOut: (server: ResolvedMcpServer) => Effect.Effect<void, McpClientOAuthError>;
  }
>()("onicode/mcp/McpClientOAuth") {}

const make = Effect.gen(function* () {
  const store = yield* ServerSecretStore.ServerSecretStore;
  const http = yield* HttpClient.HttpClient;
  const digest = yield* Digest.Digest;
  const random = yield* SecureRandom.SecureRandom;
  const secretResolverOpt = yield* Effect.serviceOption(SecretResolver.SecretResolver);
  const syncCoordinatorOpt = yield* Effect.serviceOption(McpOAuthSyncCoordinator);
  const resolveServerClientSecret = Effect.fnUntraced(function* (server: ResolvedMcpServer) {
    if (
      Option.isNone(secretResolverOpt) ||
      server.transport.type !== "http" ||
      server.transport.oauth?.clientSecret?.secret === undefined ||
      server.transport.oauth.clientSecret.value.length > 0
    ) {
      return server;
    }
    const [resolved] = yield* resolveMcpServerSecrets(secretResolverOpt.value, [server]);
    return resolved ?? server;
  });
  const pending = new Map<string, PendingSignIn>();
  const discovered = new Map<string, { readonly at: number; readonly value: Discovered }>();
  // Per server, so one slow sign-in server never holds another server's requests.
  const refreshLock = yield* KeyedLock.make<string>();
  /** Grants a refresh rotated that couldn't be saved yet; they stay authoritative until saved. */
  const unsaved = new Map<string, StoredToken>();
  /** Sign-outs per server, so a start that began before one never publishes its attempt. */
  const signOuts = new Map<string, number>();
  /**
   * The grant each background refresh waits on and the latest config to refresh it with. A read
   * that finds the grant unusable under newer settings removes it, so none goes out stale.
   */
  let nextGrantId = 0;
  const backgroundGrants = new Map<
    string,
    {
      readonly server: ResolvedMcpServer;
      readonly expiresAt: number | undefined;
      readonly grantId: number;
      readonly retrying: boolean;
      readonly refusedAccessToken?: string | undefined;
    }
  >();
  const backgroundRefreshes = yield* FiberMap.make<string>();

  // Name and URL: two projects can give one name different servers, each with its own grant.
  const keyCache = new Map<string, string>();
  const KEY_CACHE_MAX = 512;
  const keyOf = (server: ResolvedMcpServer) => {
    const raw = `${server.name}\u0000${urlOf(server) ?? ""}`;
    const cached = keyCache.get(raw);
    if (cached !== undefined) return Effect.succeed(cached);
    return digest.digestHex(Digest.sha256, new TextEncoder().encode(raw)).pipe(
      Effect.map((hex) => {
        const key = `mcp-client-oauth-${hex.slice(0, 32)}`;
        if (!keyCache.has(raw) && keyCache.size >= KEY_CACHE_MAX) {
          const oldest = keyCache.keys().next().value;
          if (oldest !== undefined) keyCache.delete(oldest);
        }
        keyCache.set(raw, key);
        return key;
      }),
    );
  };
  const urlOf = (server: ResolvedMcpServer) =>
    server.transport.type === "http" ? server.transport.url : undefined;
  // Avoid `auth` in errorTag so Sentry's scrubber never replaces it with `[Filtered]`.
  const isMcpClientOAuthError = Schema.is(McpClientOAuthError);
  const signInErrorTag = (error: unknown): string => {
    if (isMcpClientOAuthError(error)) {
      if (error.untrusted) return "McpSignInUntrusted";
      if (error.rejected) return "McpSignInRejected";
      return "McpSignInFailed";
    }
    return FeatureMetrics.errorTagOf(error);
  };
  const signInStage =
    (stage: "started" | "completed") =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.tap(() => FeatureMetrics.count(FeatureMetrics.mcpSignIns, { stage })),
        Effect.tapError((error) =>
          FeatureMetrics.count(FeatureMetrics.mcpSignIns, {
            stage: "failed",
            errorTag: signInErrorTag(error),
          }),
        ),
      );
  const fail = (server: ResolvedMcpServer, detail: string) =>
    new McpClientOAuthError({ server: server.name, detail });
  const refuseTrust = (server: ResolvedMcpServer) =>
    new McpClientOAuthError({
      server: server.name,
      detail: `${server.name} sends its sign-in to a server it doesn't trust. Set its OAuth issuer and token endpoint to trust them.`,
      untrusted: true,
    });
  const refuseAddress = (server: ResolvedMcpServer) =>
    new McpClientOAuthError({
      server: server.name,
      detail: `${server.name} sends its sign-in to an insecure or local address, so Onicode won't sign it in.`,
      untrusted: true,
    });
  const randomText = (bytes: number) =>
    random.randomBytes(bytes).pipe(Effect.map(Base64Url.encode));

  /** Status and a JSON object body; redirects are never followed, so a token can't leave. */
  const send = (request: HttpClientRequest.HttpClientRequest) =>
    http.execute(HttpClientRequest.acceptJson(request)).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      // Span attributes would record discovered and configured URLs.
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.flatMap((response) =>
        readCapped(response.stream).pipe(
          Effect.map((text) => ({
            status: response.status,
            body: text === undefined ? undefined : Option.getOrUndefined(decodeJsonObject(text)),
          })),
        ),
      ),
      Effect.timeout(REQUEST_TIMEOUT),
    );

  /**
   * A server may name its resource metadata only in the challenge to an unauthenticated request
   * (MCP authorization, RFC 9728 §5.1). Only an address on the server's own origin is followed.
   */
  const challengedMetadata = (resource: URL) =>
    http.execute(HttpClientRequest.get(resource.toString())).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.map((response) => {
        const challenge = response.headers["www-authenticate"] ?? "";
        const named = /resource_metadata="([^"]+)"/i.exec(challenge)?.[1];
        const url = named === undefined ? undefined : parseDiscoveredDestination(named, resource);
        return response.status === 401 && url?.origin === resource.origin ? url : undefined;
      }),
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap((url) => (url === undefined ? Effect.undefined : resourceDocument(url))),
    );

  const metadata = (url: string) =>
    send(HttpClientRequest.get(url)).pipe(
      Effect.map((response) => (response.status === 200 ? response.body : undefined)),
      Effect.orElseSucceed(() => undefined),
    );
  const resourceDocument = (from: URL) =>
    metadata(from.toString()).pipe(
      Effect.map((document) => (document === undefined ? undefined : { document, from })),
    );

  /** RFC 9728 resource metadata, then RFC 8414 server metadata; null when it takes no OAuth. */
  const discover = Effect.fn("McpClientOAuth.discover")(function* (
    url: string,
  ): Effect.fn.Return<Discovered> {
    const now = yield* Clock.currentTimeMillis;
    const cached = discovered.get(url);
    if (cached !== undefined && now - cached.at < DISCOVERY_TTL_MS) return cached.value;
    const resource = parseCredentialDestination(url);
    if (resource === undefined) return null;
    const resourcePath = resource.pathname === "/" ? "" : resource.pathname;
    // The server's own documents first: a challenge outranks the origin's (MCP authorization).
    const found =
      (yield* resourceDocument(
        new URL(`${resource.origin}${RESOURCE_METADATA_PATH}${resourcePath}`),
      )) ??
      (yield* challengedMetadata(resource)) ??
      (resourcePath === ""
        ? undefined
        : yield* resourceDocument(new URL(`${resource.origin}${RESOURCE_METADATA_PATH}`)));
    const protectedResource = found?.document;
    // A resource document naming another resource describes some other server (RFC 9728 §3.3).
    const named = stringOf(protectedResource?.resource);
    if (
      named !== undefined &&
      !sameIdentifier(named, url) &&
      !(
        found !== undefined &&
        originsOwnDocument(found.from, resource) &&
        coversResource(named, resource)
      )
    ) {
      discovered.set(url, { at: now, value: null });
      return null;
    }
    const servers = protectedResource?.authorization_servers;
    const issuerText =
      Array.isArray(servers) && typeof servers[0] === "string" ? servers[0] : resource.origin;
    const issuer = parseDiscoveredDestination(issuerText, resource);
    if (issuer === undefined) {
      discovered.set(url, { at: now, value: "untrusted" });
      return "untrusted";
    }
    const issuerPath = issuer.pathname === "/" ? "" : issuer.pathname;
    const authServer =
      (yield* metadata(`${issuer.origin}/.well-known/oauth-authorization-server${issuerPath}`)) ??
      (yield* metadata(`${issuer.origin}/.well-known/openid-configuration${issuerPath}`)) ??
      // OpenID Connect Discovery appends to an issuer's path instead.
      (issuerPath === ""
        ? undefined
        : yield* metadata(`${issuer.origin}${issuerPath}/.well-known/openid-configuration`));
    const value = discoveryFrom(
      resource,
      named ?? url,
      issuer.toString(),
      protectedResource,
      authServer,
    );
    discovered.set(url, { at: now, value });
    return value;
  });

  const readStored = Effect.fn("McpClientOAuth.readStored")(function* (server: ResolvedMcpServer) {
    const key = yield* keyOf(server);
    const held = unsaved.get(key);
    const stored =
      held !== undefined
        ? Option.some(held)
        : Option.flatMap(
            yield* store.get(key).pipe(Effect.orElseSucceed(() => Option.none<Uint8Array>())),
            (value) => decodeStored(new TextDecoder().decode(value)),
          );
    return stored.pipe(
      Option.filter(
        (token) =>
          token.url === urlOf(server) &&
          grantMatches(server, token) &&
          grantAddressesAllowed(token),
      ),
    );
  });
  const writeStored = Effect.fn("McpClientOAuth.writeStored")(function* (
    server: ResolvedMcpServer,
    token: StoredToken,
  ) {
    const text = yield* encodeStored(token);
    yield* store.set(yield* keyOf(server), new TextEncoder().encode(text));
  });
  const forget = (server: ResolvedMcpServer) =>
    keyOf(server).pipe(
      Effect.tap((key) => Effect.sync(() => unsaved.delete(key))),
      Effect.flatMap(store.remove),
      Effect.ignore,
    );

  /** Only for a grant `readStored` matched to the current client. */
  const clientSecretOf = (server: ResolvedMcpServer, token: StoredToken) =>
    token.issuedClientSecret ??
    (token.configuredClient === true ? configuredSecret(server) : undefined);

  const tokenRequest = Effect.fn("McpClientOAuth.tokenRequest")(function* (
    server: ResolvedMcpServer,
    endpoint: string,
    form: Record<string, string>,
    client: { readonly id: string; readonly secret: string | undefined },
    basicAuthOnly: boolean,
  ) {
    const fields: Record<string, string> = { ...form, client_id: client.id };
    let request = HttpClientRequest.post(endpoint);
    if (client.secret !== undefined) {
      if (basicAuthOnly) {
        request = HttpClientRequest.basicAuth(
          request,
          encodeURIComponent(client.id),
          encodeURIComponent(client.secret),
        );
      } else {
        fields.client_secret = client.secret;
      }
    }
    const response = yield* send(HttpClientRequest.bodyUrlParams(request, fields)).pipe(
      Effect.mapError(() => fail(server, `Couldn't reach ${server.name}'s sign-in server.`)),
    );
    const accessToken = stringOf(response.body?.access_token);
    if (response.status === 200 && accessToken !== undefined) {
      const expiresIn = response.body?.expires_in;
      const refreshToken = stringOf(response.body?.refresh_token);
      const now = yield* Clock.currentTimeMillis;
      return {
        accessToken,
        ...(refreshToken === undefined ? {} : { refreshToken }),
        ...(typeof expiresIn === "number" ? { expiresAt: now + expiresIn * 1000 } : {}),
      };
    }
    // The server's error code only: some descriptions echo the request.
    const sent = stringOf(response.body?.error);
    const code = sent !== undefined && OAUTH_ERROR_CODES.has(sent) ? sent : "";
    return yield* new McpClientOAuthError({
      server: server.name,
      ...((response.status === 400 || response.status === 401) && TERMINAL_OAUTH_ERRORS.has(code)
        ? { rejected: true }
        : {}),
      detail:
        code === "invalid_client"
          ? `${server.name} didn't accept the client. Check its client ID and secret.`
          : `${server.name} didn't accept the sign-in${code ? ` (${code})` : ""}. Start again.`,
    });
  });

  const register = Effect.fn("McpClientOAuth.register")(function* (
    server: ResolvedMcpServer,
    endpoint: string,
    redirectUri: string,
  ) {
    const body = yield* encodeRegistration({
      client_name: "Onicode",
      redirect_uris: [redirectUri],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    }).pipe(Effect.orDie);
    const response = yield* send(
      HttpClientRequest.post(endpoint).pipe(HttpClientRequest.bodyText(body, "application/json")),
    ).pipe(Effect.mapError(() => fail(server, `Couldn't reach ${server.name}'s sign-in server.`)));
    const clientId = stringOf(response.body?.client_id);
    if (clientId === undefined) {
      return yield* fail(server, `${server.name} didn't register Onicode as a client.`);
    }
    return { clientId, issuedClientSecret: stringOf(response.body?.client_secret) };
  });

  const start = Effect.fn("McpClientOAuth.start")(function* (rawServer: ResolvedMcpServer) {
    const server = yield* resolveServerClientSecret(rawServer);
    const key = yield* keyOf(server);
    const signOutsAtStart = signOuts.get(key) ?? 0;
    const url = urlOf(server);
    if (url === undefined) {
      return yield* fail(server, `${server.name} runs locally; it has no sign-in.`);
    }
    const discovery = yield* discover(url);
    if (discovery === null) {
      return yield* fail(server, `${server.name} doesn't offer an OAuth sign-in.`);
    }
    if (discovery === "untrusted") return yield* refuseAddress(server);
    if (!tokenEndpointTrusted(server, discovery.issuer, discovery.tokenEndpoint)) {
      return yield* refuseTrust(server);
    }
    // Nothing listens here: the user pastes back the address the browser was sent to. A client
    // registered with a fixed port is sent where Claude Code sends it, so one registration serves both.
    const callbackPort = configuredOAuth(server)?.callbackPort;
    // Through `URL`, so port 80 reads as the pasted address will: `URL` drops a default port.
    const redirectUri =
      callbackPort === undefined
        ? `http://127.0.0.1:${yield* random.intBetween(20_000, 60_000)}/callback`
        : new URL(`http://localhost:${callbackPort}/callback`).href;
    const registered = configuredOAuth(server)?.clientId;
    let client: { readonly clientId: string; readonly issuedClientSecret: string | undefined };
    if (registered !== undefined) {
      if (!configuredIssuerAllowed(server, discovery.issuer)) return yield* refuseTrust(server);
      client = { clientId: registered, issuedClientSecret: undefined };
    } else if (discovery.registrationEndpoint !== undefined) {
      client = yield* register(server, discovery.registrationEndpoint, redirectUri);
    } else if (discovery.registrationRefused) {
      return yield* refuseAddress(server);
    } else {
      return yield* fail(
        server,
        `${server.name} needs a client you register with it. Add its client ID (and secret) to the server.`,
      );
    }
    const verifier = yield* randomText(32);
    const state = yield* randomText(16);
    const challenge = Base64Url.encode(
      yield* digest.digest(Digest.sha256, new TextEncoder().encode(verifier)),
    );
    const authorization = new URL(discovery.authorizationEndpoint);
    const params = authorization.searchParams;
    params.set("response_type", "code");
    params.set("client_id", client.clientId);
    params.set("redirect_uri", redirectUri);
    params.set("state", state);
    params.set("code_challenge", challenge);
    params.set("code_challenge_method", "S256");
    params.set("resource", discovery.resource);
    if (discovery.scopes.length > 0) params.set("scope", discovery.scopes.join(" "));
    // Google issues a refresh token only when asked for offline access.
    if (authorization.hostname.endsWith("google.com")) {
      params.set("access_type", "offline");
      params.set("prompt", "consent");
    }
    const startedAt = yield* Clock.currentTimeMillis;
    // Checked and published with nothing in between, so a sign-out can't land between the two.
    if ((signOuts.get(key) ?? 0) !== signOutsAtStart) {
      return yield* fail(server, `Start the sign-in to ${server.name} again.`);
    }
    pending.set(key, {
      startedAt,
      configuredClient: registered !== undefined,
      state,
      verifier,
      redirectUri,
      clientId: client.clientId,
      issuedClientSecret: client.issuedClientSecret,
      discovery,
      url,
    });
    return { authorizationUrl: authorization.toString() };
  }, signInStage("started"));

  const complete = Effect.fn("McpClientOAuth.complete")(function* (
    rawServer: ResolvedMcpServer,
    callbackUrl: string,
  ) {
    const server = yield* resolveServerClientSecret(rawServer);
    const key = yield* keyOf(server);
    const attempt = pending.get(key);
    const now = yield* Clock.currentTimeMillis;
    // The attempt must still be fresh, for the same URL, client and trusted issuer.
    if (
      attempt === undefined ||
      now - attempt.startedAt > PENDING_TTL_MS ||
      attempt.url !== urlOf(server) ||
      !grantMatches(server, {
        configuredClient: attempt.configuredClient,
        clientId: attempt.clientId,
        issuer: attempt.discovery.issuer,
        tokenEndpoint: attempt.discovery.tokenEndpoint,
      })
    ) {
      // A newer attempt stored meanwhile stays: only this one is stale.
      if (pending.get(key) === attempt) pending.delete(key);
      return yield* fail(server, `Start the sign-in to ${server.name} again.`);
    }
    const callback = parsePasted(callbackUrl);
    if (callback === undefined) {
      return yield* fail(
        server,
        "That isn't an address. Paste the whole address from your browser.",
      );
    }
    // At most one of each: a redirect URI with a query of its own can carry a second `iss` or code,
    // and the first one read would win (RFC 9207 §2.1, RFC 6749 §3.1).
    const single = (name: string) => {
      const values = callback.searchParams.getAll(name);
      return values.length > 1 ? undefined : (values[0] ?? null);
    };
    // RFC 9207: a response another issuer sent would hand its code to this issuer's token endpoint.
    const iss = single("iss");
    const code = single("code");
    if (
      `${callback.origin}${callback.pathname}` !== attempt.redirectUri ||
      single("state") !== attempt.state ||
      code === undefined ||
      iss === undefined ||
      (iss === null
        ? attempt.discovery.issParameterSupported
        : iss !== attempt.discovery.issuerIdentifier)
    ) {
      return yield* fail(
        server,
        "That address isn't from this sign-in. Paste the address your browser went to after you approved.",
      );
    }
    if (code === null || code === "") {
      return yield* fail(
        server,
        callback.searchParams.get("error") === "access_denied"
          ? `The sign-in to ${server.name} was declined.`
          : `${server.name} didn't finish the sign-in. Start again.`,
      );
    }
    const granted = yield* tokenRequest(
      server,
      attempt.discovery.tokenEndpoint,
      {
        grant_type: "authorization_code",
        code,
        redirect_uri: attempt.redirectUri,
        code_verifier: attempt.verifier,
        resource: attempt.discovery.resource,
      },
      {
        id: attempt.clientId,
        secret:
          attempt.issuedClientSecret ??
          (attempt.configuredClient ? configuredSecret(server) : undefined),
      },
      attempt.discovery.basicAuthOnly,
    );
    const grant: StoredToken = {
      ...granted,
      tokenEndpoint: attempt.discovery.tokenEndpoint,
      clientId: attempt.clientId,
      issuer: attempt.discovery.issuer,
      ...(attempt.configuredClient ? { configuredClient: true } : {}),
      ...(attempt.discovery.basicAuthOnly ? { basicAuth: true } : {}),
      ...(attempt.issuedClientSecret === undefined
        ? {}
        : { issuedClientSecret: attempt.issuedClientSecret }),
      resource: attempt.discovery.resource,
      url: attempt.url,
    };
    // Under the refresh lock: a refresh already running must not overwrite the new grant, and
    // arming the background refresh atomically prevents a stale refresh from clobbering it.
    yield* refreshLock.withLock(
      key,
      Effect.gen(function* () {
        if (pending.get(key) !== attempt) {
          return yield* fail(server, `Start the sign-in to ${server.name} again.`);
        }
        yield* writeStored(server, grant).pipe(
          Effect.tapError((error) =>
            Effect.logError(
              `An MCP sign-in could not be saved: ${FeatureMetrics.errorTagOf(error)}`,
              { cause: error },
            ),
          ),
          Effect.mapError(() => fail(server, `Couldn't save the sign-in to ${server.name}.`)),
        );
        unsaved.delete(key);
        // A newer sign-in may have started while this one saved; leave its attempt alone.
        if (pending.get(key) === attempt) pending.delete(key);
        if (Option.isSome(syncCoordinatorOpt)) {
          yield* syncCoordinatorOpt.value.onGrantRefreshed(key, true).pipe(Effect.ignore);
        }
        yield* keepFreshLocked(key, server, grant, { replace: true, fromBackground: false });
      }),
    );
  }, signInStage("completed"));

  type TokenResolution =
    | {
        readonly _tag: "fresh";
        readonly token: StoredToken;
        readonly grantId: number | undefined;
      }
    | {
        readonly _tag: "refreshed";
        readonly token: StoredToken;
        readonly grantId: number | undefined;
      }
    | {
        readonly _tag: "transientFailure";
        readonly usable: StoredToken | undefined;
        readonly grantId: number | undefined;
      }
    | {
        readonly _tag: "none";
        readonly usable: StoredToken | undefined;
      };

  /**
   * Resolves a token good for a few more minutes, refreshing when it isn't or when the upstream
   * just refused it, while keeping background refresh state synchronized under `refreshLock`.
   */
  const resolveToken = (
    server: ResolvedMcpServer,
    refused: string | undefined,
    fromBackground: boolean,
  ): Effect.Effect<TokenResolution> =>
    keyOf(server).pipe(
      Effect.flatMap((key) =>
        refreshLock.withLock(
          key,
          Effect.gen(function* () {
            const stored = yield* readStored(server);
            if (Option.isNone(stored)) {
              yield* keepFreshLocked(key, server, undefined, { fromBackground });
              return { _tag: "none", usable: undefined } satisfies TokenResolution;
            }
            const token = stored.value;
            if (unsaved.has(key)) {
              yield* writeStored(server, token).pipe(
                Effect.tap(() => Effect.sync(() => unsaved.delete(key))),
                Effect.ignore,
              );
            }
            const now = yield* Clock.currentTimeMillis;
            const rejected = refused !== undefined && refused === token.accessToken;
            if (
              !rejected &&
              (token.expiresAt === undefined || token.expiresAt - now > REFRESH_MARGIN_MS)
            ) {
              const grantId = yield* keepFreshLocked(key, server, token, { fromBackground });
              return { _tag: "fresh", token, grantId } satisfies TokenResolution;
            }
            if (token.refreshToken === undefined) {
              // A token that still works lasts until it expires; then the user signs in again.
              if (!rejected && token.expiresAt !== undefined && token.expiresAt > now) {
                yield* keepFreshLocked(key, server, undefined, { fromBackground });
                return { _tag: "none", usable: token } satisfies TokenResolution;
              }
              yield* forget(server);
              yield* keepFreshLocked(key, server, undefined, { fromBackground });
              return { _tag: "none", usable: undefined } satisfies TokenResolution;
            }
            const refreshToken = token.refreshToken;
            let tookOverRefresh = false;
            if (Option.isSome(syncCoordinatorOpt)) {
              const isOwner = yield* syncCoordinatorOpt.value
                .shouldArmBackgroundRefresh(key)
                .pipe(Effect.orElseSucceed(() => true));
              if (!isOwner) {
                const expiredMsAgo =
                  token.expiresAt !== undefined ? Math.max(0, now - token.expiresAt) : 0;
                const decision = yield* syncCoordinatorOpt.value
                  .beforeOnDemandRefresh({
                    secretKey: key,
                    expiredMsAgo,
                    refused: rejected,
                  })
                  .pipe(Effect.orElseSucceed(() => "defer" as const));
                if (decision === "defer") {
                  const usable =
                    !rejected && token.expiresAt !== undefined && token.expiresAt > now
                      ? token
                      : undefined;
                  yield* keepFreshLocked(key, server, undefined, { fromBackground });
                  return {
                    _tag: "transientFailure",
                    usable,
                    grantId: undefined,
                  } satisfies TokenResolution;
                }
                tookOverRefresh = true;
              }
            }
            const resolvedServer = yield* resolveServerClientSecret(server);
            // A caller that stops must not abandon a refresh between the issuer rotating the
            // grant and its save. Waiting for the lock or secret resolver stays interruptible,
            // and each request still ends at its own timeout.
            return yield* Effect.gen(function* () {
              const refreshed = yield* tokenRequest(
                resolvedServer,
                token.tokenEndpoint,
                {
                  grant_type: "refresh_token",
                  refresh_token: refreshToken,
                  resource: token.resource,
                },
                { id: token.clientId, secret: clientSecretOf(resolvedServer, token) },
                token.basicAuth === true,
              ).pipe(Effect.result);
              if (refreshed._tag === "Failure") {
                // The request took time: the old token must still be good now, not when it began.
                const after = yield* Clock.currentTimeMillis;
                const usable =
                  !rejected && token.expiresAt !== undefined && token.expiresAt > after
                    ? token
                    : undefined;
                // Only a refused grant is forgotten; an outage keeps it for the next try.
                if (refreshed.failure.rejected === true) {
                  const allowForget = Option.isSome(syncCoordinatorOpt)
                    ? yield* syncCoordinatorOpt.value
                        .allowForgetOnRejectedRefresh(key)
                        .pipe(Effect.orElseSucceed(() => true))
                    : true;
                  if (!allowForget) {
                    yield* FeatureMetrics.count(FeatureMetrics.profileSyncGrantRefreshGuard, {
                      action: "invalid_grant_deferred",
                    });
                    yield* keepFreshLocked(key, server, undefined, { fromBackground });
                    return {
                      _tag: "transientFailure",
                      usable,
                      grantId: undefined,
                    } satisfies TokenResolution;
                  }
                  if (usable === undefined) {
                    yield* forget(server);
                  } else {
                    // Preserve the unexpired access token for its remaining lifetime, but retire
                    // the rejected refresh token so holdsToken() stops reporting signed-in after expiry.
                    const { refreshToken: _retired, ...accessOnly } = token;
                    yield* writeStored(server, accessOnly).pipe(
                      Effect.tap(() => Effect.sync(() => unsaved.delete(key))),
                      Effect.catch((error) =>
                        Effect.sync(() => unsaved.set(key, accessOnly)).pipe(
                          Effect.andThen(
                            Effect.logError(
                              `A retired MCP refresh token could not be cleared: ${FeatureMetrics.errorTagOf(error)}`,
                              { server: server.name, cause: error },
                            ),
                          ),
                        ),
                      ),
                    );
                  }
                  yield* keepFreshLocked(key, server, undefined, { fromBackground });
                  return { _tag: "none", usable } satisfies TokenResolution;
                }
                const grantId = yield* keepFreshLocked(key, server, token, {
                  refusedAccessToken: rejected ? token.accessToken : undefined,
                  initialFailures: 1,
                  fromBackground,
                });
                return { _tag: "transientFailure", usable, grantId } satisfies TokenResolution;
              }
              // A refresh without `expires_in` leaves no expiry, not the old token's.
              const { expiresAt: _previous, ...kept } = token;
              const next: StoredToken = {
                ...kept,
                ...refreshed.success,
                refreshToken: refreshed.success.refreshToken ?? token.refreshToken,
              };
              // The issuer may already have retired the old refresh token: until the new grant is
              // saved, it stays the one this process uses.
              yield* writeStored(server, next).pipe(
                Effect.tap(() => Effect.sync(() => unsaved.delete(key))),
                Effect.catch((error) =>
                  Effect.sync(() => unsaved.set(key, next)).pipe(
                    Effect.andThen(
                      Effect.logError(
                        `A refreshed MCP sign-in could not be saved: ${FeatureMetrics.errorTagOf(error)}`,
                        { server: server.name, cause: error },
                      ),
                    ),
                  ),
                ),
              );
              if (Option.isSome(syncCoordinatorOpt)) {
                yield* syncCoordinatorOpt.value
                  .onGrantRefreshed(key, tookOverRefresh)
                  .pipe(Effect.ignore);
              }
              const grantId = yield* keepFreshLocked(key, server, next, {
                replace: true,
                fromBackground,
              });
              return { _tag: "refreshed", token: next, grantId } satisfies TokenResolution;
            }).pipe(Effect.uninterruptible);
          }),
        ),
      ),
    );

  /**
   * A token good for a few more minutes, refreshed when it isn't or when the upstream just
   * refused it; none once it can't be.
   */
  const freshToken = (
    server: ResolvedMcpServer,
    refused?: string,
  ): Effect.Effect<StoredToken | undefined> =>
    resolveToken(server, refused, false).pipe(
      Effect.map((resolved) => {
        switch (resolved._tag) {
          case "fresh":
          case "refreshed":
            return resolved.token;
          case "transientFailure":
          case "none":
            return resolved.usable;
        }
      }),
    );

  /**
   * Refreshes a grant ahead of its expiry even while nothing calls the server, so a request
   * rarely waits on the issuer and an idle refresh token doesn't lapse. Always called under
   * `refreshLock` so state transitions cannot clobber a newer sign-in or refresh, and foreground
   * removals only interrupt sleeping or lock-waiting background fibers without stalling on HTTP.
   */
  const keepFreshLocked = (
    key: string,
    server: ResolvedMcpServer,
    token: StoredToken | undefined,
    options: {
      readonly replace?: boolean;
      readonly refusedAccessToken?: string | undefined;
      readonly initialFailures?: number;
      readonly fromBackground: boolean;
    },
  ): Effect.Effect<number | undefined> =>
    Effect.suspend(() => {
      const initialFailures = options.initialFailures ?? 0;
      const existing = backgroundGrants.get(key);
      const preserveNoExpiryRetry =
        !options.fromBackground &&
        !options.replace &&
        token !== undefined &&
        token.refreshToken !== undefined &&
        token.expiresAt === undefined &&
        existing !== undefined &&
        existing.retrying &&
        existing.expiresAt === undefined &&
        existing.refusedAccessToken === token.accessToken;
      const needsBackground =
        token?.refreshToken !== undefined &&
        (token.expiresAt !== undefined || initialFailures > 0 || preserveNoExpiryRetry);
      if (!needsBackground) {
        backgroundGrants.delete(key);
        return (
          options.fromBackground ? Effect.void : FiberMap.remove(backgroundRefreshes, key)
        ).pipe(Effect.as(undefined));
      }
      if (Option.isSome(syncCoordinatorOpt)) {
        return Effect.gen(function* () {
          const isOwner = yield* syncCoordinatorOpt.value
            .shouldArmBackgroundRefresh(key)
            .pipe(Effect.orElseSucceed(() => true));
          if (!isOwner) {
            backgroundGrants.delete(key);
            if (!options.fromBackground) {
              yield* FiberMap.remove(backgroundRefreshes, key);
            }
            yield* FeatureMetrics.count(FeatureMetrics.profileSyncGrantRefreshGuard, {
              action: "skipped_non_owner",
            });
            return undefined;
          }
          if (options.fromBackground) {
            const retrying = initialFailures > 0;
            if (
              existing !== undefined &&
              existing.expiresAt === token.expiresAt &&
              !options.replace
            ) {
              const refusedAccessToken = retrying
                ? (options.refusedAccessToken ?? existing.refusedAccessToken)
                : undefined;
              backgroundGrants.set(key, {
                server,
                expiresAt: existing.expiresAt,
                grantId: existing.grantId,
                retrying,
                ...(refusedAccessToken === undefined ? {} : { refusedAccessToken }),
              });
              return existing.grantId;
            }
            const grantId = ++nextGrantId;
            backgroundGrants.set(key, {
              server,
              expiresAt: token.expiresAt,
              grantId,
              retrying,
              ...(retrying && options.refusedAccessToken !== undefined
                ? { refusedAccessToken: options.refusedAccessToken }
                : {}),
            });
            return grantId;
          }
          const shouldRearmForRetry =
            initialFailures > 0 && existing !== undefined && !existing.retrying;
          if (
            existing !== undefined &&
            existing.expiresAt === token.expiresAt &&
            !options.replace &&
            !shouldRearmForRetry
          ) {
            const refusedAccessToken =
              options.refusedAccessToken ??
              (existing.refusedAccessToken === token.accessToken
                ? existing.refusedAccessToken
                : undefined);
            backgroundGrants.set(key, {
              server,
              expiresAt: existing.expiresAt,
              grantId: existing.grantId,
              retrying: existing.retrying,
              ...(refusedAccessToken === undefined ? {} : { refusedAccessToken }),
            });
            return existing.grantId;
          }
          const grantId = ++nextGrantId;
          const retrying = initialFailures > 0;
          backgroundGrants.set(key, {
            server,
            expiresAt: token.expiresAt,
            grantId,
            retrying,
            ...(retrying && options.refusedAccessToken !== undefined
              ? { refusedAccessToken: options.refusedAccessToken }
              : {}),
          });
          yield* FiberMap.run(
            backgroundRefreshes,
            key,
            refreshAhead(key, grantId, token.expiresAt, initialFailures),
          );
          return grantId;
        });
      }
      if (options.fromBackground) {
        const retrying = initialFailures > 0;
        if (existing !== undefined && existing.expiresAt === token.expiresAt && !options.replace) {
          const refusedAccessToken = retrying
            ? (options.refusedAccessToken ?? existing.refusedAccessToken)
            : undefined;
          backgroundGrants.set(key, {
            server,
            expiresAt: existing.expiresAt,
            grantId: existing.grantId,
            retrying,
            ...(refusedAccessToken === undefined ? {} : { refusedAccessToken }),
          });
          return Effect.succeed(existing.grantId);
        }
        const grantId = ++nextGrantId;
        backgroundGrants.set(key, {
          server,
          expiresAt: token.expiresAt,
          grantId,
          retrying,
          ...(retrying && options.refusedAccessToken !== undefined
            ? { refusedAccessToken: options.refusedAccessToken }
            : {}),
        });
        return Effect.succeed(grantId);
      }
      const shouldRearmForRetry =
        initialFailures > 0 && existing !== undefined && !existing.retrying;
      if (
        existing !== undefined &&
        existing.expiresAt === token.expiresAt &&
        !options.replace &&
        !shouldRearmForRetry
      ) {
        const refusedAccessToken =
          options.refusedAccessToken ??
          (existing.refusedAccessToken === token.accessToken
            ? existing.refusedAccessToken
            : undefined);
        backgroundGrants.set(key, {
          server,
          expiresAt: existing.expiresAt,
          grantId: existing.grantId,
          retrying: existing.retrying,
          ...(refusedAccessToken === undefined ? {} : { refusedAccessToken }),
        });
        return Effect.succeed(existing.grantId);
      }
      const grantId = ++nextGrantId;
      const retrying = initialFailures > 0;
      backgroundGrants.set(key, {
        server,
        expiresAt: token.expiresAt,
        grantId,
        retrying,
        ...(retrying && options.refusedAccessToken !== undefined
          ? { refusedAccessToken: options.refusedAccessToken }
          : {}),
      });
      return FiberMap.run(
        backgroundRefreshes,
        key,
        refreshAhead(key, grantId, token.expiresAt, initialFailures),
      ).pipe(Effect.as(grantId));
    });

  // Untraced: one span would last as long as the sign-in.
  const refreshAhead = Effect.fnUntraced(function* (
    key: string,
    initialGrantId: number,
    initialExpiresAt: number | undefined,
    initialFailures: number,
  ) {
    let grantId = initialGrantId;
    let expiresAt = initialExpiresAt;
    let failures = initialFailures;
    for (;;) {
      if (failures === 0 && expiresAt === undefined) return;
      const now = yield* Clock.currentTimeMillis;
      const delayMs =
        failures > 0
          ? backgroundRetryDelayMs(failures)
          : Math.max(expiresAt! - REFRESH_MARGIN_MS - now, BACKGROUND_RETRY_MS);
      yield* Effect.sleep(Duration.millis(delayMs));
      const grant = backgroundGrants.get(key);
      if (grant?.grantId !== grantId) return;
      const resolved = yield* resolveToken(grant.server, grant.refusedAccessToken, true);
      if (resolved._tag === "transientFailure") {
        if (resolved.grantId === undefined) return;
        const next = backgroundGrants.get(key);
        if (next?.grantId !== resolved.grantId) return;
        const changedGrant = next.grantId !== grantId;
        grantId = next.grantId;
        expiresAt = next.expiresAt;
        failures = changedGrant ? 1 : failures + 1;
        continue;
      }
      if (resolved._tag === "fresh") {
        if (resolved.grantId === undefined) return;
        const next = backgroundGrants.get(key);
        if (next?.grantId !== resolved.grantId) return;
        grantId = next.grantId;
        expiresAt = next.expiresAt;
        failures = 0;
        continue;
      }
      if (resolved._tag === "refreshed") {
        if (resolved.grantId === undefined) return;
        const next = backgroundGrants.get(key);
        if (next?.grantId !== resolved.grantId) return;
        grantId = next.grantId;
        expiresAt = next.expiresAt;
        failures = 0;
        continue;
      }
      // A removed or terminally rejected grant has no background refresh to continue.
      return;
    }
  });

  /**
   * Whether anything answers at the server's address, whatever the status. HEAD, since a GET to
   * an MCP endpoint may open an event stream nobody reads; even a 405 is an answer.
   */
  const answers = (url: string) =>
    http.execute(HttpClientRequest.head(url)).pipe(
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
      Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
      Effect.timeout(REQUEST_TIMEOUT),
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  const status = Effect.fn("McpClientOAuth.status")(function* (server: ResolvedMcpServer) {
    const url = urlOf(server);
    if (url === undefined || parseCredentialDestination(url) === undefined) return undefined;
    if ((yield* freshToken(server)) !== undefined) return "signedIn" as const;
    const discovery = yield* discover(url);
    // Refused before any sign-in starts, so prompting for one would only fail.
    if (
      discovery === "untrusted" ||
      (discovery?.registrationRefused === true && configuredOAuth(server) === undefined)
    ) {
      return "noSignIn" as const;
    }
    if (discovery !== null) return "signedOut" as const;
    if (yield* answers(url)) return "noSignIn" as const;
    // Asked again next time, rather than reporting a server that's back as having no sign-in.
    discovered.delete(url);
    return "unreachable" as const;
  });

  /** A token a request can carry now; one the upstream just refused is refreshed first. */
  const accessToken = Effect.fn("McpClientOAuth.accessToken")(function* (
    server: ResolvedMcpServer,
    refused?: string,
  ) {
    return (yield* freshToken(server, refused))?.accessToken;
  });

  /** Whether Onicode holds a sign-in for this server at its current URL; reads only the store. */
  const holdsToken = Effect.fn("McpClientOAuth.holdsToken")(function* (server: ResolvedMcpServer) {
    const stored = yield* readStored(server);
    if (Option.isNone(stored)) return false;
    const { expiresAt, refreshToken } = stored.value;
    return (
      refreshToken !== undefined ||
      expiresAt === undefined ||
      expiresAt > (yield* Clock.currentTimeMillis)
    );
  });

  const signOut = Effect.fn("McpClientOAuth.signOut")(function* (server: ResolvedMcpServer) {
    const key = yield* keyOf(server);
    yield* refreshLock.withLock(
      key,
      Effect.gen(function* () {
        signOuts.set(key, (signOuts.get(key) ?? 0) + 1);
        pending.delete(key);
        backgroundGrants.delete(key);
        yield* FiberMap.remove(backgroundRefreshes, key);
        // Unlike a lapsed grant's cleanup, a sign-out the user asked for must not pretend.
        yield* store
          .remove(key)
          .pipe(Effect.mapError(() => fail(server, `Couldn't sign out of ${server.name}.`)));
        // Only now: if the removal failed, a rotated grant held here is still the current one.
        unsaved.delete(key);
      }),
    );
  });

  return McpClientOAuth.of({ start, complete, status, accessToken, holdsToken, signOut });
});

export const layer = Layer.effect(McpClientOAuth, make);
