import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import {
  type SecretBrokerCatalogListResult,
  type SecretBrokerGrantsListResult,
  type SecretBrokerOvernightPassResult,
  type SecretBrokerRevokeAllResult,
  type SecretBrokerRevokeGrantResult,
  SecretBrokerRpcError,
  type SecretBrokerShredOvernightPassResult,
  type SecretBrokerStatusResult,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as BrokerSupervisor from "./BrokerSupervisor.ts";

const MAX_RESPONSE_BYTES = 24 * 1024 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 10_000;
const SEALED_FETCH_TIMEOUT_MS = 60_000;

export interface BrokerGrantRequestInput {
  readonly threadId: string;
  readonly runId: string;
  readonly scheduledTaskId?: string | undefined;
  readonly itemLabel: string;
  readonly reason: string;
  readonly fields?: ReadonlyArray<string> | undefined;
  readonly targetHosts?: ReadonlyArray<string> | undefined;
  readonly exposure?: number | undefined;
  readonly lifetimeMode?: number | undefined;
  readonly ttlSecs?: number | undefined;
}

export interface BrokerGrantRequestOutput {
  readonly requestId: string;
  readonly signedDescriptorB64: string;
  readonly descHashHex: string;
}

export interface BrokerPushDecisionInput {
  readonly requestId: string;
  readonly signedDecisionB64: string;
  readonly itemLabel?: string | undefined;
}

export interface BrokerPushDecisionOutput {
  readonly status: "granted" | "declined";
  readonly grantId?: string | undefined;
  readonly expiresAt?: number | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly proxyPort?: number | undefined;
  readonly caBundlePath?: string | undefined;
}

export interface BrokerSealedFetchInput {
  readonly grant_id: string;
  readonly method: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body_b64?: string | undefined;
}

export interface BrokerSealedFetchOutput {
  readonly status: number;
  readonly headers: Readonly<Record<string, string>>;
  readonly body_b64: string;
  readonly scrubbed: boolean;
}

export class BrokerClient extends Context.Service<
  BrokerClient,
  {
    readonly status: Effect.Effect<SecretBrokerStatusResult>;
    readonly listGrants: Effect.Effect<SecretBrokerGrantsListResult, SecretBrokerRpcError>;
    readonly listCatalog: (
      query?: string,
    ) => Effect.Effect<SecretBrokerCatalogListResult, SecretBrokerRpcError>;
    readonly requestDescriptor: (
      input: BrokerGrantRequestInput,
    ) => Effect.Effect<BrokerGrantRequestOutput, SecretBrokerRpcError>;
    readonly pushDecision: (
      input: BrokerPushDecisionInput,
    ) => Effect.Effect<BrokerPushDecisionOutput, SecretBrokerRpcError>;
    readonly revokeGrant: (
      grantId: string,
    ) => Effect.Effect<SecretBrokerRevokeGrantResult, SecretBrokerRpcError>;
    readonly revokeAll: Effect.Effect<SecretBrokerRevokeAllResult, SecretBrokerRpcError>;
    readonly createOvernightPass: (
      maxSecs: number,
    ) => Effect.Effect<SecretBrokerOvernightPassResult, SecretBrokerRpcError>;
    readonly shredOvernightPass: (
      passId: string,
    ) => Effect.Effect<SecretBrokerShredOvernightPassResult, SecretBrokerRpcError>;
    readonly fetchSealed: (
      input: BrokerSealedFetchInput,
    ) => Effect.Effect<BrokerSealedFetchOutput, SecretBrokerRpcError>;
  }
>()("onicode/secrets/BrokerClient") {}

const isSecretBrokerRpcError = Schema.is(SecretBrokerRpcError);

function resolveIsolatedBrokerSocketPaths(platform: NodeJS.Platform): ReadonlyArray<string> {
  if (platform === "darwin") {
    return ["/var/db/onicode-broker/run/control.sock", "/var/run/onicode-broker/control.sock"];
  }
  if (platform === "linux") {
    return ["/run/onicode-broker/control.sock"];
  }
  return [];
}

function sendUdsRpc(
  socketPath: string,
  method: string,
  params: Record<string, unknown>,
  signal: AbortSignal,
): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = NodeNet.createConnection(socketPath);
    let settled = false;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      signal.removeEventListener("abort", onAbort);
      socket.destroy();
      fn();
    };
    const onAbort = () => {
      finish(() =>
        reject(
          new SecretBrokerRpcError({
            code: "timeout",
            detail: `Secret broker timed out calling ${method}.`,
          }),
        ),
      );
    };
    signal.addEventListener("abort", onAbort, { once: true });

    socket.on("error", (err) => {
      finish(() =>
        reject(
          new SecretBrokerRpcError({
            code: "broker_unavailable",
            detail: `Secret broker socket unreachable: ${err.message}`,
          }),
        ),
      );
    });

    socket.on("close", () => {
      finish(() =>
        reject(
          new SecretBrokerRpcError({
            code: "broker_unavailable",
            detail: `Secret broker closed connection before responding to ${method}.`,
          }),
        ),
      );
    });

    socket.on("connect", () => {
      const payload = Buffer.from(JSON.stringify({ v: 1, id: 1, method, params }), "utf8");
      const frame = Buffer.allocUnsafe(4 + payload.byteLength);
      frame.writeUInt32BE(payload.byteLength, 0);
      payload.copy(frame, 4);
      socket.write(frame);
    });

    let buffer = Buffer.alloc(0);
    socket.on("data", (chunk: Buffer) => {
      buffer = Buffer.concat([buffer, chunk]);
      if (buffer.byteLength < 4) return;
      const expected = buffer.readUInt32BE(0);
      if (expected === 0 || expected > MAX_RESPONSE_BYTES) {
        finish(() =>
          reject(
            new SecretBrokerRpcError({
              code: "protocol_error",
              detail: `Broker frame length ${expected} out of bounds.`,
            }),
          ),
        );
        return;
      }
      if (buffer.byteLength < 4 + expected) return;
      const body = buffer.subarray(4, 4 + expected).toString("utf8");
      finish(() => {
        try {
          const parsed = JSON.parse(body) as {
            readonly ok?: unknown;
            readonly err?: { readonly code?: string; readonly message?: string };
          };
          if (parsed.err !== undefined) {
            reject(
              new SecretBrokerRpcError({
                code: parsed.err.code ?? "broker_error",
                detail: parsed.err.message ?? "Secret broker rejected the request.",
              }),
            );
            return;
          }
          resolve(parsed.ok);
        } catch {
          reject(
            new SecretBrokerRpcError({
              code: "protocol_error",
              detail: "Secret broker returned unreadable JSON.",
            }),
          );
        }
      });
    });
  });
}

const makeWithSocket = Effect.fn("BrokerClient.make")(function* (overrideSocketPath?: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const supervisorOpt = yield* Effect.serviceOption(BrokerSupervisor.BrokerSupervisor);

  const findSocket = Effect.fn("BrokerClient.findSocket")(function* () {
    if (overrideSocketPath !== undefined) {
      return (yield* fs.exists(overrideSocketPath).pipe(Effect.orElseSucceed(() => false)))
        ? overrideSocketPath
        : undefined;
    }
    const explicitSocket = env.ONICODE_BROKER_SOCKET?.trim();
    if (explicitSocket) {
      if (yield* fs.exists(explicitSocket).pipe(Effect.orElseSucceed(() => false))) {
        return explicitSocket;
      }
      if (env.ONICODE_BROKER_DEV?.trim() !== "1") {
        return undefined;
      }
    }
    if (Option.isSome(supervisorOpt)) {
      const supervisedSocket = yield* supervisorOpt.value.preferredSocketPath;
      if (supervisedSocket !== undefined) {
        return supervisedSocket;
      }
    }
    for (const candidate of resolveIsolatedBrokerSocketPaths(platform)) {
      if (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
        return candidate;
      }
    }
    // Never silently fall back to a user-writable $TMPDIR socket unless explicitly opting into dev mode.
    if (env.ONICODE_BROKER_DEV?.trim() === "1") {
      const uid = typeof process.getuid === "function" ? process.getuid() : 0;
      const dev = path.join(NodeOS.tmpdir(), `onicode-broker-dev-${uid}`, "control.sock");
      if (yield* fs.exists(dev).pipe(Effect.orElseSucceed(() => false))) {
        return dev;
      }
    }
    return undefined;
  });

  const call = Effect.fnUntraced(function* <T>(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number = DEFAULT_RPC_TIMEOUT_MS,
  ): Effect.fn.Return<T, SecretBrokerRpcError> {
    const sock = yield* findSocket();
    if (sock === undefined) {
      return yield* new SecretBrokerRpcError({
        code: "broker_unavailable",
        detail:
          "Onicode Zero-Exposure Secret Broker (_onicode-broker) is not running. Install with `sudo onicode-broker install` or run `onicode-broker serve --dev` with `ONICODE_BROKER_DEV=1`.",
      });
    }
    return yield* Effect.tryPromise({
      try: (signal) => sendUdsRpc(sock, method, params, signal) as Promise<T>,
      catch: (error) =>
        isSecretBrokerRpcError(error)
          ? error
          : new SecretBrokerRpcError({
              code: "broker_unavailable",
              detail: error instanceof Error ? error.message : String(error),
            }),
    }).pipe(
      Effect.tapError((error) =>
        error.code === "broker_unavailable" && Option.isSome(supervisorOpt)
          ? supervisorOpt.value.invalidateCachedEndpoint
          : Effect.void,
      ),
      Effect.timeoutOrElse({
        duration: Duration.millis(timeoutMs),
        orElse: () =>
          Effect.fail(
            new SecretBrokerRpcError({
              code: "timeout",
              detail: `Secret broker timed out calling ${method}.`,
            }),
          ),
      }),
      Effect.withSpan(`BrokerClient.${method}`),
    );
  });

  const status: BrokerClient["Service"]["status"] = call<{
    readonly version?: string;
    readonly devMode?: boolean;
    readonly brokerId?: string;
    readonly brokerEd25519Pk?: string;
    readonly brokerKemPk?: string;
    readonly proxyPort?: number;
    readonly activeLeaseCount?: number;
    readonly overnightPassCount?: number;
    readonly overnightPassIds?: ReadonlyArray<string>;
    readonly unattendedSuspended?: boolean;
    readonly approverCount?: number;
    readonly auditCount?: number;
    readonly auditHeadHex?: string;
  }>("status", {}).pipe(
    Effect.map((res): SecretBrokerStatusResult => ({
      available: true,
      ...(res.devMode === undefined ? {} : { devMode: res.devMode }),
      ...(res.version === undefined ? {} : { version: res.version }),
      ...(res.brokerId === undefined ? {} : { brokerId: res.brokerId }),
      ...(res.brokerEd25519Pk === undefined ? {} : { brokerEd25519Pk: res.brokerEd25519Pk }),
      ...(res.brokerKemPk === undefined ? {} : { brokerKemPk: res.brokerKemPk }),
      ...(res.proxyPort === undefined ? {} : { proxyPort: res.proxyPort }),
      activeLeaseCount: res.activeLeaseCount ?? 0,
      overnightPassCount: res.overnightPassCount ?? 0,
      ...(res.overnightPassIds === undefined ? {} : { overnightPassIds: res.overnightPassIds }),
      unattendedSuspended: res.unattendedSuspended ?? false,
      approverCount: res.approverCount ?? 0,
      auditCount: res.auditCount ?? 0,
      ...(res.auditHeadHex === undefined ? {} : { auditHeadHex: res.auditHeadHex }),
    })),
    Effect.catch((error) =>
      Effect.succeed({
        available: false,
        activeLeaseCount: 0,
        overnightPassCount: 0,
        unattendedSuspended: false,
        approverCount: 0,
        auditCount: 0,
        detail: error.detail,
      } satisfies SecretBrokerStatusResult),
    ),
  );

  const listGrants = call<SecretBrokerGrantsListResult>("lease.list", {}).pipe(
    Effect.map((res) => ({
      grants: (res.grants ?? []).map((g) => ({
        grantId: g.grantId,
        itemLabel: g.itemLabel,
        threadId: g.threadId,
        unattended: g.unattended,
        hosts: [...g.hosts],
        fieldNames: [...g.fieldNames],
        createdAt: g.createdAt,
        expiresAt: g.expiresAt,
        requestsUsed: g.requestsUsed,
        maxRequests: g.maxRequests,
      })),
    })),
  );

  const listCatalog = (query?: string) =>
    call<SecretBrokerCatalogListResult>("catalog.list", query === undefined ? {} : { query });

  const requestDescriptor = (input: BrokerGrantRequestInput) =>
    call<BrokerGrantRequestOutput>("grant.request", {
      threadId: input.threadId,
      runId: input.runId,
      ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
      itemLabel: input.itemLabel,
      reason: input.reason,
      items: [
        {
          vault: 0,
          org_id: null,
          cipher_id: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
          fields: (input.fields && input.fields.length > 0 ? input.fields : [input.itemLabel]).map(
            (name) => ({ kind: 3, name }),
          ),
        },
      ],
      ...(input.exposure === undefined ? {} : { exposure: input.exposure }),
      ...(input.lifetimeMode === undefined ? {} : { lifetimeMode: input.lifetimeMode }),
      ...(input.ttlSecs === undefined ? {} : { ttlSecs: input.ttlSecs }),
      routes: (input.targetHosts ?? []).map((host) => ({
        host: host.trim().toLowerCase(),
        port: 443,
        methods: ["GET", "POST", "PUT", "PATCH"],
        path_globs: ["/**"],
        template: "default",
        tier: 1,
      })),
    });

  const pushDecision = (input: BrokerPushDecisionInput) =>
    call<BrokerPushDecisionOutput>("relay.push_decision", {
      requestId: input.requestId,
      signedDecisionB64: input.signedDecisionB64,
      ...(input.itemLabel === undefined ? {} : { itemLabel: input.itemLabel }),
    });

  const revokeGrant = (grantId: string) =>
    call<SecretBrokerRevokeGrantResult>("lease.revoke", { grantId });

  const revokeAll = call<SecretBrokerRevokeAllResult>("lease.revoke_all", {});

  const createOvernightPass = (maxSecs: number) =>
    call<SecretBrokerOvernightPassResult>("overnight.create_pass", { maxSecs });

  const shredOvernightPass = (passId: string) =>
    call<SecretBrokerShredOvernightPassResult>("overnight.shred_pass", { passId });

  const fetchSealed = (input: BrokerSealedFetchInput) =>
    call<BrokerSealedFetchOutput>(
      "fetch",
      {
        grant_id: input.grant_id,
        method: input.method,
        url: input.url,
        ...(input.headers === undefined ? {} : { headers: input.headers }),
        ...(input.body_b64 === undefined ? {} : { body_b64: input.body_b64 }),
      },
      SEALED_FETCH_TIMEOUT_MS,
    );

  return BrokerClient.of({
    status,
    listGrants,
    listCatalog,
    requestDescriptor,
    pushDecision,
    revokeGrant,
    revokeAll,
    createOvernightPass,
    shredOvernightPass,
    fetchSealed,
  });
});

export const layer = Layer.effect(BrokerClient, makeWithSocket());
export const layerForSocket = (socketPath: string) =>
  Layer.effect(BrokerClient, makeWithSocket(socketPath));
