// oxlint-disable effecttsgo/node-builtin-import -- Constant-time SHA-256 hex digest comparison via node:crypto and node:buffer.
import * as NodeBuffer from "node:buffer";
import * as NodeCrypto from "node:crypto";

import { AgentDeviceHeader } from "@onicode/devicefarm-contracts/agentDevice";
import {
  CurrentLeaseGrant,
  CurrentPrincipal,
  type FarmLeaseGrant,
  FarmLeaseAccessMiddleware,
  FarmPrincipalMiddleware,
} from "@onicode/devicefarm-contracts/api";
import {
  FarmForbidden,
  FarmGone,
  FarmNotFound,
  FarmUnauthorized,
} from "@onicode/devicefarm-contracts/errors";
import { TailscaleWhoisCache, type TailscaleWhoisResult } from "@onicode/tailscale/localApi";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { Audit } from "./Audit.ts";
import { FarmMetrics } from "./FarmMetrics.ts";
import { HandoverTokens } from "./HandoverTokens.ts";
import { HubConfig } from "./HubConfig.ts";
import { isLoopbackIp, isTailnetIp, unmapIp } from "./ip.ts";
import { LeaseStore } from "./LeaseStore.ts";
import { mayUse } from "./Limits.ts";
import type { LeaseRow, Principal } from "./model.ts";
import { formatPeerAddr, peerOf } from "./RequestPeer.ts";
import { eqIgnoreAsciiCase, globMatch, sha256Hex } from "./util.ts";

const DENY_WINDOW_MS = 60_000;
const MAX_DENY_SEEN = 10_000;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/** Constant-time comparison of two 64-character SHA-256 hex digests. */
export const timingSafeSha256Equal = (leftHex: string, rightHex: string): boolean => {
  const left = leftHex.toLowerCase();
  const right = rightHex.toLowerCase();
  if (!SHA256_HEX_RE.test(left) || !SHA256_HEX_RE.test(right)) return false;
  return NodeCrypto.timingSafeEqual(
    NodeBuffer.Buffer.from(left, "utf8"),
    NodeBuffer.Buffer.from(right, "utf8"),
  );
};

/** Extracts a `Bearer ` or `bearer ` token (case-sensitive prefix, matching the Rust hub). */
export const bearerToken = (
  headers: Readonly<Record<string, string | undefined>>,
): string | undefined => {
  const auth = headers.authorization;
  if (auth === undefined) return undefined;
  const raw = auth.startsWith("Bearer ")
    ? auth.slice("Bearer ".length)
    : auth.startsWith("bearer ")
      ? auth.slice("bearer ".length)
      : undefined;
  if (raw === undefined) return undefined;
  const trimmed = raw.trim();
  return trimmed === "" ? undefined : trimmed;
};

/** `Authorization: Bearer ...` first, then `x-agent-device-token`. */
export const agentDeviceToken = (
  headers: Readonly<Record<string, string | undefined>>,
): string | undefined => {
  const bearer = bearerToken(headers);
  if (bearer !== undefined) return bearer;
  const header = headers[AgentDeviceHeader.token]?.trim();
  return header === undefined || header === "" ? undefined : header;
};

/** `Bearer` -> `x-agent-device-token` -> `?token=` query parameter. */
export const leaseAccessToken = (
  headers: Readonly<Record<string, string | undefined>>,
  queryToken: string | undefined,
): string | undefined => {
  const fromHeaders = agentDeviceToken(headers);
  if (fromHeaders !== undefined) return fromHeaders;
  const trimmed = queryToken?.trim();
  return trimmed === undefined || trimmed === "" ? undefined : trimmed;
};

export const queryTokenFromRequest = (
  request: HttpServerRequest.HttpServerRequest,
): string | undefined => {
  const queryAt = request.url.indexOf("?");
  if (queryAt < 0) return undefined;
  const params = new URLSearchParams(request.url.slice(queryAt + 1));
  return params.get("token") ?? undefined;
};

export interface LeaseAccessResult {
  readonly lease: LeaseRow;
  readonly grant: FarmLeaseGrant;
}

/**
 * Shared authentication and authorization service used by both `HttpApi` middlewares and raw
 * `HttpRouter` / ADB / WebSocket handlers.
 */
export class FarmAuth extends Context.Service<
  FarmAuth,
  {
    readonly principal: (
      ip: string,
      token: string | undefined,
    ) => Effect.Effect<Principal, FarmUnauthorized | FarmForbidden>;
    readonly fromRequest: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<Principal, FarmUnauthorized | FarmForbidden>;
    readonly fromRequestWithAdToken: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<Principal, FarmUnauthorized | FarmForbidden>;
    readonly requireNoHandover: (principal: Principal) => Effect.Effect<void, FarmForbidden>;
    readonly requireAdmin: (principal: Principal) => Effect.Effect<void, FarmForbidden>;
    readonly leaseAccess: (
      request: HttpServerRequest.HttpServerRequest,
      leaseId: string,
      queryToken?: string,
    ) => Effect.Effect<
      LeaseAccessResult,
      FarmNotFound | FarmGone | FarmUnauthorized | FarmForbidden
    >;
    readonly leaseProxy: (
      request: HttpServerRequest.HttpServerRequest,
      leaseId: string,
    ) => Effect.Effect<LeaseRow, FarmNotFound | FarmGone | FarmUnauthorized>;
    readonly agentForToken: (token: string | undefined) => Effect.Effect<string | undefined>;
    readonly requireAgent: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<string, FarmUnauthorized>;
    /** True at most once every 60s per `(who, what)`, used to rate-limit deny/connect audit rows. */
    readonly firstDenial: (who: string, what: string) => Effect.Effect<boolean>;
  }
>()("@onicode/devicefarm-core/hub/Identity/FarmAuth") {
  static readonly layer = Layer.effect(
    FarmAuth,
    Effect.gen(function* () {
      const config = yield* HubConfig;
      const whoisCache = yield* TailscaleWhoisCache;
      const leases = yield* LeaseStore;
      const handovers = yield* HandoverTokens;
      const audit = yield* Audit;
      const metrics = yield* FarmMetrics;
      const denySeen = new Map<string, number>();

      const firstDenial = Effect.fn("FarmAuth.firstDenial")(function* (who: string, what: string) {
        const now = yield* Clock.currentTimeMillis;
        for (const [k, at] of denySeen) {
          if (now - at >= DENY_WINDOW_MS) denySeen.delete(k);
        }
        const composite = `${who}\u0000${what}`;
        if (denySeen.has(composite)) return false;
        while (denySeen.size >= MAX_DENY_SEEN) {
          const oldest = denySeen.keys().next();
          if (oldest.done) break;
          denySeen.delete(oldest.value);
        }
        denySeen.set(composite, now);
        return true;
      });

      const lookupWhois = Effect.fn("FarmAuth.lookupWhois")(function* (
        ip: string,
      ): Effect.fn.Return<TailscaleWhoisResult | undefined> {
        if (!isTailnetIp(ip)) return undefined;
        const result = yield* whoisCache.whois(ip).pipe(
          Effect.catchTags({
            TailscaleLocalApiError: (error) =>
              Effect.as(Effect.logWarning(`whois ${ip}: ${error.message}`), Option.none()),
          }),
        );
        return Option.getOrUndefined(result);
      });

      const principal = Effect.fn("FarmAuth.principal")(function* (
        rawIp: string,
        token: string | undefined,
      ): Effect.fn.Return<Principal, FarmUnauthorized | FarmForbidden> {
        const ip = unmapIp(rawIp);
        const whois = yield* lookupWhois(ip);
        const nodeFields =
          whois === undefined ? {} : { nodeId: whois.node.id, nodeName: whois.node.name };

        if (token !== undefined) {
          const hash = sha256Hex(token);
          const staticTok = config.tokens.find((entry) =>
            timingSafeSha256Equal(entry.sha256, hash),
          );
          if (staticTok !== undefined) {
            return {
              name: `token:${staticTok.name}`,
              kind: "token",
              ...nodeFields,
              tags: [],
              ip,
              admin: staticTok.admin,
              ...(staticTok.role !== undefined ? { role: staticTok.role } : {}),
              ...(staticTok.maxLeases !== undefined
                ? { maxLeasesOverride: staticTok.maxLeases }
                : {}),
              ...(staticTok.maxMinutes !== undefined
                ? { maxMinutesOverride: staticTok.maxMinutes }
                : {}),
            };
          }
          const handover = yield* handovers.lookup(hash);
          if (handover !== undefined) {
            const lease = yield* leases.get(handover.lease_id);
            if (lease !== undefined && lease.ended_at === null) {
              return {
                name: handover.principal,
                kind: "token",
                displayName: `handover:${handover.lease_id}`,
                ...nodeFields,
                tags: [],
                ip,
                admin: false,
                role: "handover",
                maxLeasesOverride: 0,
                handoverLeaseId: handover.lease_id,
              };
            }
          }
          return yield* new FarmUnauthorized({
            error: "unknown or expired token",
            code: "UNAUTHORIZED",
          });
        }

        if (whois !== undefined) {
          const login = whois.user?.loginName;
          if (login !== undefined && login !== "" && whois.node.tags.length === 0) {
            if (!config.allowUsers.some((pattern) => globMatch(pattern, login))) {
              return yield* new FarmForbidden({
                error: `${login} is not allowed on this farm`,
                code: "FORBIDDEN",
              });
            }
            return {
              name: login.toLowerCase(),
              kind: "user",
              ...(whois.user?.displayName !== undefined
                ? { displayName: whois.user.displayName }
                : {}),
              nodeId: whois.node.id,
              nodeName: whois.node.name,
              tags: [],
              ip,
              admin: config.admins.some((admin) => eqIgnoreAsciiCase(admin, login)),
            };
          }
          if (
            whois.node.tags.some((tag) =>
              config.allowTags.some((pattern) => globMatch(pattern, tag)),
            )
          ) {
            return {
              name: `node:${whois.node.name}`,
              kind: "tagged",
              displayName: whois.node.tags.join(","),
              nodeId: whois.node.id,
              nodeName: whois.node.name,
              tags: whois.node.tags,
              ip,
              admin: false,
            };
          }
          return yield* new FarmForbidden({
            error: `node ${whois.node.name} (${whois.node.tags.join(",")}) is not allowed on this farm`,
            code: "FORBIDDEN",
          });
        }

        if (isLoopbackIp(ip)) {
          return {
            name: "local",
            kind: "local",
            tags: [],
            ip,
            admin: true,
            role: "admin",
          };
        }

        return yield* new FarmUnauthorized({
          error: `${ip} is neither a tailnet member nor carries a token`,
          code: "UNAUTHORIZED",
        });
      });

      const fromRequest = Effect.fn("FarmAuth.fromRequest")(function* (
        request: HttpServerRequest.HttpServerRequest,
      ) {
        return yield* principal(peerOf(request).ip, bearerToken(request.headers));
      });

      const fromRequestWithAdToken = Effect.fn("FarmAuth.fromRequestWithAdToken")(function* (
        request: HttpServerRequest.HttpServerRequest,
      ) {
        return yield* principal(peerOf(request).ip, agentDeviceToken(request.headers));
      });

      const requireNoHandover = (p: Principal): Effect.Effect<void, FarmForbidden> =>
        p.handoverLeaseId !== undefined
          ? Effect.fail(
              new FarmForbidden({
                error: "handover token is scoped to a single lease",
                code: "HANDOVER_RESTRICTED",
              }),
            )
          : Effect.void;

      const requireAdmin = (p: Principal): Effect.Effect<void, FarmForbidden> =>
        Effect.andThen(
          requireNoHandover(p),
          p.admin
            ? Effect.void
            : Effect.fail(new FarmForbidden({ error: "admins only", code: "ADMIN_ONLY" })),
        );

      const leaseAccess = Effect.fn("FarmAuth.leaseAccess")(function* (
        request: HttpServerRequest.HttpServerRequest,
        leaseId: string,
        queryToken?: string,
      ): Effect.fn.Return<
        LeaseAccessResult,
        FarmNotFound | FarmGone | FarmUnauthorized | FarmForbidden
      > {
        const lease = yield* leases.get(leaseId);
        if (lease === undefined) {
          return yield* new FarmNotFound({ error: "no such lease", code: "LEASE_NOT_FOUND" });
        }
        if (lease.ended_at !== null) {
          return yield* new FarmGone({ error: "lease has ended", code: "LEASE_ENDED" });
        }
        const tok = leaseAccessToken(request.headers, queryToken ?? queryTokenFromRequest(request));
        if (
          tok !== undefined &&
          lease.agent_device_token !== null &&
          timingSafeSha256Equal(sha256Hex(tok), sha256Hex(lease.agent_device_token))
        ) {
          return {
            lease,
            grant: {
              leaseId: lease.id,
              deviceId: lease.device_id,
              holder: lease.principal,
              agentDeviceEnabled: true,
            },
          };
        }
        const caller = yield* principal(peerOf(request).ip, tok);
        if (!mayUse(lease, caller)) {
          return yield* new FarmForbidden({
            error: `lease ${leaseId} belongs to ${lease.principal}`,
            code: "FORBIDDEN",
          });
        }
        return {
          lease,
          grant: {
            leaseId: lease.id,
            deviceId: lease.device_id,
            holder: lease.principal,
            agentDeviceEnabled: lease.agent_device_token !== null,
            principal: caller,
          },
        };
      });

      const leaseProxy = Effect.fn("FarmAuth.leaseProxy")(function* (
        request: HttpServerRequest.HttpServerRequest,
        leaseId: string,
      ): Effect.fn.Return<LeaseRow, FarmNotFound | FarmGone | FarmUnauthorized> {
        const lease = yield* leases.get(leaseId);
        if (lease === undefined) {
          return yield* new FarmNotFound({ error: "no such lease", code: "LEASE_NOT_FOUND" });
        }
        if (lease.ended_at !== null) {
          return yield* new FarmGone({ error: "lease has ended", code: "LEASE_ENDED" });
        }
        const peer = peerOf(request);
        const sentRaw = agentDeviceToken(request.headers);
        const sentHash = sentRaw === undefined ? undefined : sha256Hex(sentRaw);
        const wantHash =
          lease.agent_device_token === null ? undefined : sha256Hex(lease.agent_device_token);
        const leaseTokenOk =
          sentHash !== undefined &&
          wantHash !== undefined &&
          timingSafeSha256Equal(sentHash, wantHash);
        let handoverOk = false;
        if (!leaseTokenOk && sentHash !== undefined) {
          const handover = yield* handovers.lookup(sentHash);
          handoverOk = handover !== undefined && handover.lease_id === lease.id;
        }
        if (!leaseTokenOk && !handoverOk) {
          yield* metrics.authDenied("agent_device");
          if (yield* firstDenial(peer.ip, `ad:${leaseId}`)) {
            yield* audit.system(
              "agent_device.denied",
              lease.device_id,
              leaseId,
              `${formatPeerAddr(peer)}: bad or missing lease token`,
            );
          }
          return yield* new FarmUnauthorized({
            error: "send the lease's agent-device or handover token as Bearer",
            code: "UNAUTHORIZED",
          });
        }
        if (yield* firstDenial(peer.ip, `ad-ok:${leaseId}`)) {
          const who = yield* principal(peer.ip, undefined).pipe(
            Effect.map((p) => p.name),
            Effect.orElseSucceed(() => `${lease.principal} by token`),
          );
          yield* audit.system(
            "agent_device.connect",
            lease.device_id,
            leaseId,
            `${who} from ${formatPeerAddr(peer)}`,
          );
        }
        return lease;
      });

      const agentForToken = (token: string | undefined): Effect.Effect<string | undefined> =>
        Effect.sync(() => {
          if (token === undefined) return undefined;
          const hash = sha256Hex(token);
          return config.agents.find((agent) => timingSafeSha256Equal(agent.tokenSha256, hash))?.id;
        });

      const requireAgent = Effect.fn("FarmAuth.requireAgent")(function* (
        request: HttpServerRequest.HttpServerRequest,
      ) {
        const agentId = yield* agentForToken(bearerToken(request.headers));
        if (agentId === undefined) {
          yield* metrics.authDenied("agent");
          return yield* new FarmUnauthorized({
            error: "unknown agent token",
            code: "UNAUTHORIZED",
          });
        }
        return agentId;
      });

      return FarmAuth.of({
        principal,
        fromRequest,
        fromRequestWithAdToken,
        requireNoHandover,
        requireAdmin,
        leaseAccess,
        leaseProxy,
        agentForToken,
        requireAgent,
        firstDenial,
      });
    }),
  );
}

export const FarmPrincipalMiddlewareLayer = Layer.effect(
  FarmPrincipalMiddleware,
  Effect.gen(function* () {
    const auth = yield* FarmAuth;
    return FarmPrincipalMiddleware.of((httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const caller = yield* auth.fromRequest(request);
        return yield* Effect.provideService(httpEffect, CurrentPrincipal, caller);
      }),
    );
  }),
);

export const FarmLeaseAccessMiddlewareLayer = Layer.effect(
  FarmLeaseAccessMiddleware,
  Effect.gen(function* () {
    const auth = yield* FarmAuth;
    return FarmLeaseAccessMiddleware.of((httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const params = yield* HttpRouter.params;
        const leaseId = params.id ?? "";
        const { grant } = yield* auth.leaseAccess(request, leaseId);
        return yield* Effect.provideService(httpEffect, CurrentLeaseGrant, grant);
      }),
    );
  }),
);
