import * as NodeNet from "node:net";
import * as NodeOS from "node:os";

import {
  type SecretBrokerAdminActionResult,
  type SecretBrokerApproversListResult,
  type SecretBrokerCatalogListResult,
  type SecretBrokerGrantsListResult,
  type SecretBrokerMode,
  type SecretBrokerOvernightPassResult,
  type SecretBrokerPairConfirmResult,
  type SecretBrokerPairStartResult,
  type SecretBrokerPairSubmitResult,
  type SecretBrokerPublishCatalogResult,
  type SecretBrokerRevokeAllResult,
  type SecretBrokerRevokeGrantResult,
  SecretBrokerRpcError,
  type SecretBrokerShredOvernightPassResult,
  type SecretBrokerStatusResult,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as FeatureMetrics from "../observability/FeatureMetrics.ts";
import * as BrokerSupervisor from "./BrokerSupervisor.ts";
import * as SecretBrokerBinary from "./SecretBrokerBinary.ts";

const MAX_RESPONSE_BYTES = 24 * 1024 * 1024;
const DEFAULT_RPC_TIMEOUT_MS = 10_000;
const SEALED_FETCH_TIMEOUT_MS = 60_000;

export interface BrokerGrantRouteInput {
  readonly host: string;
  readonly port?: number | undefined;
  readonly methods?: ReadonlyArray<string> | undefined;
  readonly pathGlobs?: ReadonlyArray<string> | undefined;
  readonly template?: string | undefined;
  readonly tier?: number | undefined;
}

export interface BrokerGrantRequestInput {
  readonly threadId: string;
  readonly runId: string;
  readonly scheduledTaskId?: string | undefined;
  readonly itemId?: string | undefined;
  readonly orgId?: string | undefined;
  readonly itemLabel: string;
  readonly reason: string;
  readonly fields?: ReadonlyArray<string> | undefined;
  readonly targetHosts?: ReadonlyArray<string> | undefined;
  readonly routes?: ReadonlyArray<BrokerGrantRouteInput> | undefined;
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
  readonly callerToken?: string | undefined;
  readonly expiresAt?: number | undefined;
  readonly env?: Readonly<Record<string, string>> | undefined;
  readonly proxyPort?: number | undefined;
  readonly caBundlePath?: string | undefined;
  readonly sshAuthSock?: string | undefined;
}

export interface BrokerSealedFetchInput {
  readonly grant_id: string;
  readonly method: string;
  readonly url: string;
  readonly headers?: Readonly<Record<string, string>> | undefined;
  readonly body_b64?: string | undefined;
  readonly thread_id?: string | undefined;
  readonly caller_token?: string | undefined;
  readonly scheduled_task_id?: string | undefined;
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
    readonly ensureReady: Effect.Effect<void>;
    readonly activeSocketPath: Effect.Effect<string | undefined>;
    readonly listGrants: (
      threadId?: string,
    ) => Effect.Effect<SecretBrokerGrantsListResult, SecretBrokerRpcError>;
    readonly listApprovers: Effect.Effect<SecretBrokerApproversListResult, SecretBrokerRpcError>;
    readonly pairStart: Effect.Effect<SecretBrokerPairStartResult, SecretBrokerRpcError>;
    readonly pairSubmit: (input: {
      readonly pairingId: string;
      readonly signedRegistrationB64: string;
    }) => Effect.Effect<SecretBrokerPairSubmitResult, SecretBrokerRpcError>;
    readonly pairInspect: (pairingId: string) => Effect.Effect<
      {
        readonly pairingId: string;
        readonly hasSubmitted: boolean;
        readonly apprKeyIdB64?: string | undefined;
        readonly deviceLabel?: string | undefined;
      },
      SecretBrokerRpcError
    >;
    readonly pairConfirm: (input: {
      readonly pairingId: string;
      readonly sas: string;
      readonly signedAuthB64?: string | undefined;
    }) => Effect.Effect<SecretBrokerPairConfirmResult, SecretBrokerRpcError>;
    readonly listCatalog: (
      query?: string,
    ) => Effect.Effect<SecretBrokerCatalogListResult, SecretBrokerRpcError>;
    readonly publishCatalogSigned: (
      signedCatalogB64: string,
    ) => Effect.Effect<SecretBrokerPublishCatalogResult, SecretBrokerRpcError>;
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
    readonly createOvernightPassSigned: (
      signedRequestB64: string,
    ) => Effect.Effect<SecretBrokerOvernightPassResult, SecretBrokerRpcError>;
    readonly shredOvernightPass: (
      passId: string,
    ) => Effect.Effect<SecretBrokerShredOvernightPassResult, SecretBrokerRpcError>;
    readonly adminActionSigned: (
      signedActionB64: string,
    ) => Effect.Effect<SecretBrokerAdminActionResult, SecretBrokerRpcError>;
    readonly fetchSealed: (
      input: BrokerSealedFetchInput,
    ) => Effect.Effect<BrokerSealedFetchOutput, SecretBrokerRpcError>;
  }
>()("onicode/secrets/BrokerClient") {}

const isSecretBrokerRpcError = Schema.is(SecretBrokerRpcError);

function parseUuidOrHex16Bytes(raw: string | undefined): ReadonlyArray<number> | null {
  if (!raw) return null;
  const cleaned = raw.trim().replaceAll("-", "");
  if (!/^[0-9a-fA-F]{32}$/.test(cleaned)) return null;
  const out: number[] = [];
  for (let i = 0; i < 32; i += 2) {
    out.push(Number.parseInt(cleaned.slice(i, i + 2), 16));
  }
  return out;
}

function normalizeBrokerMode(
  raw: string | undefined,
  devMode: boolean | undefined,
): SecretBrokerMode {
  if (raw === "isolated" || raw === "managed" || raw === "dev") return raw;
  if (devMode === true) return "dev";
  return "isolated";
}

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

function classifyErrorOutcome(code: string): "denied" | "unavailable" | "failed" {
  if (code === "broker_unavailable" || code === "timeout") return "unavailable";
  if (
    code === "policy_denied" ||
    code === "host_not_granted" ||
    code === "unauthorized" ||
    code === "authorization_required" ||
    code === "sas_mismatch" ||
    code === "lease_expired"
  ) {
    return "denied";
  }
  return "failed";
}

const makeWithSocket = Effect.fn("BrokerClient.make")(function* (overrideSocketPath?: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const env = yield* HostProcess.Environment;
  const supervisorOpt = yield* Effect.serviceOption(BrokerSupervisor.BrokerSupervisor);
  const binariesOpt = yield* Effect.serviceOption(SecretBrokerBinary.SecretBrokerBinary);

  const findSocket = Effect.fn("BrokerClient.findSocket")(function* () {
    if (overrideSocketPath !== undefined) {
      return (yield* fs.exists(overrideSocketPath).pipe(Effect.orElseSucceed(() => false)))
        ? overrideSocketPath
        : undefined;
    }
    if (env.ONICODE_SECRET_BROKER_ENABLED?.trim() === "0") {
      return undefined;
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

  const currentMode = Effect.gen(function* () {
    if (Option.isSome(supervisorOpt)) {
      const snap = yield* supervisorOpt.value.snapshot;
      if (snap.mode === "isolated" || snap.mode === "managed") return snap.mode;
    }
    return env.ONICODE_BROKER_DEV?.trim() === "1" ? ("dev" as const) : ("unavailable" as const);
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
          "Onicode Zero-Exposure Secret Broker is not running. Check Settings -> Secrets or install the isolated daemon with `sudo onicode-broker install --client-uid $(id -u)`.",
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

  const ensureReady: BrokerClient["Service"]["ensureReady"] = Option.isSome(supervisorOpt)
    ? supervisorOpt.value.ensureReady.pipe(Effect.asVoid, Effect.ignore)
    : Effect.void;

  const status: BrokerClient["Service"]["status"] = Effect.gen(function* () {
    const supervisorSnapshot = Option.isSome(supervisorOpt)
      ? yield* supervisorOpt.value.snapshot
      : null;
    const sock = yield* findSocket();
    const supervisorApproverAvailable =
      supervisorSnapshot?.approverBinaryPath !== null &&
      supervisorSnapshot?.approverBinaryPath !== undefined;
    const approverAvailable =
      supervisorApproverAvailable ||
      (Option.isSome(binariesOpt)
        ? Option.isSome(yield* binariesOpt.value.resolveApprover.pipe(Effect.option))
        : false);

    return yield* call<{
      readonly version?: string;
      readonly mode?: string;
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
      Effect.map((res): SecretBrokerStatusResult => {
        const mode = normalizeBrokerMode(res.mode, res.devMode);
        return {
          available: true,
          mode,
          ...(res.devMode === undefined ? {} : { devMode: res.devMode }),
          ...(res.version === undefined ? {} : { version: res.version }),
          ...(res.brokerId === undefined ? {} : { brokerId: res.brokerId }),
          ...(res.brokerEd25519Pk === undefined ? {} : { brokerEd25519Pk: res.brokerEd25519Pk }),
          ...(res.brokerKemPk === undefined ? {} : { brokerKemPk: res.brokerKemPk }),
          ...(res.proxyPort === undefined ? {} : { proxyPort: res.proxyPort }),
          ...(sock === undefined ? {} : { socketPath: sock }),
          ...(supervisorSnapshot?.upgradeRecommended
            ? { upgradeRecommended: true }
            : { upgradeRecommended: false }),
          approverAvailable,
          activeLeaseCount: res.activeLeaseCount ?? 0,
          overnightPassCount: res.overnightPassCount ?? 0,
          ...(res.overnightPassIds === undefined ? {} : { overnightPassIds: res.overnightPassIds }),
          unattendedSuspended: res.unattendedSuspended ?? false,
          approverCount: res.approverCount ?? 0,
          auditCount: res.auditCount ?? 0,
          ...(res.auditHeadHex === undefined ? {} : { auditHeadHex: res.auditHeadHex }),
        };
      }),
      Effect.tap((res) =>
        FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
          op: "status",
          outcome: "ok",
          mode: res.mode ?? "unavailable",
        }),
      ),
      Effect.catch((error) =>
        FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
          op: "status",
          outcome: classifyErrorOutcome(error.code),
          mode: "unavailable",
        }).pipe(
          Effect.as({
            available: false,
            mode: "unavailable",
            approverAvailable,
            activeLeaseCount: 0,
            overnightPassCount: 0,
            unattendedSuspended: false,
            approverCount: 0,
            auditCount: 0,
            detail: supervisorSnapshot?.lastError ?? error.detail,
          } satisfies SecretBrokerStatusResult),
        ),
      ),
    );
  });

  const listGrants: BrokerClient["Service"]["listGrants"] = Effect.fn("BrokerClient.listGrants")(
    function* (threadId?: string) {
      const mode = yield* currentMode;
      return yield* call<SecretBrokerGrantsListResult>(
        "lease.list",
        threadId === undefined ? {} : { threadId },
      ).pipe(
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
        Effect.tap(() =>
          FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
            op: "list_grants",
            outcome: "ok",
            mode,
          }),
        ),
        Effect.tapError((error) =>
          FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
            op: "list_grants",
            outcome: classifyErrorOutcome(error.code),
            mode,
          }),
        ),
      );
    },
  );

  const listApprovers: BrokerClient["Service"]["listApprovers"] =
    call<SecretBrokerApproversListResult>("approver.list", {}).pipe(
      Effect.map((res) => ({
        approvers: (res.approvers ?? []).map((a) => ({
          apprKeyIdB64: a.apprKeyIdB64,
          deviceLabel: a.deviceLabel,
          lastCounter: a.lastCounter,
          revoked: a.revoked,
          pairedAt: a.pairedAt,
        })),
      })),
    );

  const pairStart: BrokerClient["Service"]["pairStart"] = Effect.gen(function* () {
    const mode = yield* currentMode;
    return yield* call<SecretBrokerPairStartResult>("approver.pair_start", {}).pipe(
      Effect.tap(() =>
        FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
          op: "pair_start",
          outcome: "ok",
          mode,
        }),
      ),
      Effect.tapError((error) =>
        FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
          op: "pair_start",
          outcome: classifyErrorOutcome(error.code),
          mode,
        }),
      ),
    );
  });

  const pairSubmit: BrokerClient["Service"]["pairSubmit"] = Effect.fn("BrokerClient.pairSubmit")(
    function* (input) {
      const mode = yield* currentMode;
      return yield* call<SecretBrokerPairSubmitResult>("approver.pair_submit", {
        pairingId: input.pairingId,
        signedRegistrationB64: input.signedRegistrationB64,
      }).pipe(
        Effect.tap(() =>
          FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
            op: "pair_submit",
            outcome: "ok",
            mode,
          }),
        ),
        Effect.tapError((error) =>
          FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
            op: "pair_submit",
            outcome: classifyErrorOutcome(error.code),
            mode,
          }),
        ),
      );
    },
  );

  const pairInspect: BrokerClient["Service"]["pairInspect"] = Effect.fn("BrokerClient.pairInspect")(
    function* (pairingId: string) {
      return yield* call<{
        readonly pairingId: string;
        readonly hasSubmitted: boolean;
        readonly apprKeyIdB64?: string;
        readonly deviceLabel?: string;
      }>("approver.pair_inspect", { pairingId });
    },
  );

  const pairConfirm: BrokerClient["Service"]["pairConfirm"] = Effect.fn("BrokerClient.pairConfirm")(
    function* (input) {
      const mode = yield* currentMode;
      return yield* call<SecretBrokerPairConfirmResult>("approver.pair_confirm", {
        pairingId: input.pairingId,
        sas: input.sas,
        ...(input.signedAuthB64 === undefined ? {} : { signedAuthB64: input.signedAuthB64 }),
      }).pipe(
        Effect.tap(() =>
          FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
            op: "pair_confirm",
            outcome: "ok",
            mode,
          }),
        ),
        Effect.tapError((error) =>
          FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
            op: "pair_confirm",
            outcome: classifyErrorOutcome(error.code),
            mode,
          }),
        ),
      );
    },
  );

  const listCatalog = (query?: string) =>
    call<SecretBrokerCatalogListResult>("catalog.list", query === undefined ? {} : { query });

  const publishCatalogSigned: BrokerClient["Service"]["publishCatalogSigned"] = Effect.fn(
    "BrokerClient.publishCatalogSigned",
  )(function* (signedCatalogB64) {
    const mode = yield* currentMode;
    return yield* call<SecretBrokerPublishCatalogResult>("catalog.publish_signed", {
      signedCatalogB64,
    }).pipe(
      Effect.tap(() =>
        FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
          op: "publish_catalog",
          outcome: "ok",
          mode,
        }),
      ),
      Effect.tapError((error) =>
        FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
          op: "publish_catalog",
          outcome: classifyErrorOutcome(error.code),
          mode,
        }),
      ),
    );
  });

  const requestDescriptor = (input: BrokerGrantRequestInput) => {
    const cipherBytes = parseUuidOrHex16Bytes(input.itemId) ?? [
      0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    ];
    const orgBytes = parseUuidOrHex16Bytes(input.orgId);
    // Preserve empty fields when none were explicitly requested so approver sealing matches
    // the real Bitwarden item fields instead of a bogus `[itemLabel]` placeholder.
    const explicitFields = (input.fields ?? [])
      .map((name) => name.trim())
      .filter((name) => name.length > 0)
      .map((name) => ({ kind: 3, name }));
    const routes =
      input.routes && input.routes.length > 0
        ? input.routes.map((route) => ({
            host: route.host.trim().toLowerCase(),
            port: route.port ?? 443,
            methods: [...(route.methods ?? ["GET", "POST", "PUT", "PATCH"])],
            path_globs: [...(route.pathGlobs ?? ["/**"])],
            template: route.template ?? "default",
            tier: route.tier ?? 1,
          }))
        : (input.targetHosts ?? []).map((host) => ({
            host: host.trim().toLowerCase(),
            port: 443,
            methods: ["GET", "POST", "PUT", "PATCH"],
            path_globs: ["/**"],
            template: "default",
            tier: 1,
          }));
    return call<BrokerGrantRequestOutput>("grant.request", {
      threadId: input.threadId,
      runId: input.runId,
      ...(input.scheduledTaskId === undefined ? {} : { scheduledTaskId: input.scheduledTaskId }),
      itemLabel: input.itemLabel,
      reason: input.reason,
      items: [
        {
          vault: orgBytes === null ? 0 : 1,
          org_id: orgBytes,
          cipher_id: cipherBytes,
          fields: explicitFields,
        },
      ],
      ...(input.exposure === undefined ? {} : { exposure: input.exposure }),
      ...(input.lifetimeMode === undefined ? {} : { lifetimeMode: input.lifetimeMode }),
      ...(input.ttlSecs === undefined ? {} : { ttlSecs: input.ttlSecs }),
      routes,
    });
  };

  const pushDecision = (input: BrokerPushDecisionInput) =>
    call<BrokerPushDecisionOutput>("relay.push_decision", {
      requestId: input.requestId,
      signedDecisionB64: input.signedDecisionB64,
      ...(input.itemLabel === undefined ? {} : { itemLabel: input.itemLabel }),
    });

  const revokeGrant = Effect.fn("BrokerClient.revokeGrant")(function* (grantId: string) {
    const mode = yield* currentMode;
    return yield* call<SecretBrokerRevokeGrantResult>("lease.revoke", { grantId }).pipe(
      Effect.tap(() =>
        FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
          op: "revoke_grant",
          outcome: "ok",
          mode,
        }),
      ),
      Effect.tapError((error) =>
        FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
          op: "revoke_grant",
          outcome: classifyErrorOutcome(error.code),
          mode,
        }),
      ),
    );
  });

  const revokeAll = Effect.gen(function* () {
    const mode = yield* currentMode;
    return yield* call<SecretBrokerRevokeAllResult>("lease.revoke_all", {}).pipe(
      Effect.tap(() =>
        FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
          op: "revoke_all",
          outcome: "ok",
          mode,
        }),
      ),
      Effect.tapError((error) =>
        FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
          op: "revoke_all",
          outcome: classifyErrorOutcome(error.code),
          mode,
        }),
      ),
    );
  });

  const createOvernightPass = Effect.fn("BrokerClient.createOvernightPass")(function* (
    maxSecs: number,
  ) {
    const mode = yield* currentMode;
    return yield* call<SecretBrokerOvernightPassResult>("overnight.create_pass", { maxSecs }).pipe(
      Effect.tap(() =>
        FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
          op: "overnight_pass",
          outcome: "ok",
          mode,
        }),
      ),
      Effect.tapError((error) =>
        FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
          op: "overnight_pass",
          outcome: classifyErrorOutcome(error.code),
          mode,
        }),
      ),
    );
  });

  const createOvernightPassSigned = Effect.fn("BrokerClient.createOvernightPassSigned")(function* (
    signedRequestB64: string,
  ) {
    const mode = yield* currentMode;
    return yield* call<SecretBrokerOvernightPassResult>("overnight.create_pass_signed", {
      signedRequestB64,
    }).pipe(
      Effect.tap(() =>
        FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
          op: "overnight_pass",
          outcome: "ok",
          mode,
        }),
      ),
      Effect.tapError((error) =>
        FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
          op: "overnight_pass",
          outcome: classifyErrorOutcome(error.code),
          mode,
        }),
      ),
    );
  });

  const shredOvernightPass = Effect.fn("BrokerClient.shredOvernightPass")(function* (
    passId: string,
  ) {
    const mode = yield* currentMode;
    return yield* call<SecretBrokerShredOvernightPassResult>("overnight.shred_pass", {
      passId,
    }).pipe(
      Effect.tap(() =>
        FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
          op: "shred_pass",
          outcome: "ok",
          mode,
        }),
      ),
      Effect.tapError((error) =>
        FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
          op: "shred_pass",
          outcome: classifyErrorOutcome(error.code),
          mode,
        }),
      ),
    );
  });

  const adminActionSigned = Effect.fn("BrokerClient.adminActionSigned")(function* (
    signedActionB64: string,
  ) {
    const mode = yield* currentMode;
    return yield* call<SecretBrokerAdminActionResult>("admin.action_signed", {
      signedActionB64,
    }).pipe(
      Effect.tap(() =>
        FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
          op: "admin_action",
          outcome: "ok",
          mode,
        }),
      ),
      Effect.tapError((error) =>
        FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
          op: "admin_action",
          outcome: classifyErrorOutcome(error.code),
          mode,
        }),
      ),
    );
  });

  const fetchSealed = Effect.fn("BrokerClient.fetchSealed")(function* (
    input: BrokerSealedFetchInput,
  ) {
    const startedAt = yield* Clock.currentTimeMillis;
    const mode = yield* currentMode;
    return yield* call<BrokerSealedFetchOutput>(
      "fetch",
      {
        grant_id: input.grant_id,
        method: input.method,
        url: input.url,
        ...(input.headers === undefined ? {} : { headers: input.headers }),
        ...(input.body_b64 === undefined ? {} : { body_b64: input.body_b64 }),
        ...(input.thread_id === undefined ? {} : { thread_id: input.thread_id }),
        ...(input.caller_token === undefined ? {} : { caller_token: input.caller_token }),
        ...(input.scheduled_task_id === undefined
          ? {}
          : { scheduled_task_id: input.scheduled_task_id }),
      },
      SEALED_FETCH_TIMEOUT_MS,
    ).pipe(
      Effect.tap((res) =>
        Effect.gen(function* () {
          const elapsed = Math.max(0, (yield* Clock.currentTimeMillis) - startedAt);
          yield* FeatureMetrics.sample(FeatureMetrics.vaultBrokerFetchDuration, elapsed, {
            outcome: "ok",
            scrubbed: res.scrubbed,
          });
          yield* FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
            op: "fetch_sealed",
            outcome: "ok",
            mode,
          });
        }),
      ),
      Effect.tapError((error) =>
        Effect.gen(function* () {
          const elapsed = Math.max(0, (yield* Clock.currentTimeMillis) - startedAt);
          const outcome = classifyErrorOutcome(error.code);
          yield* FeatureMetrics.sample(FeatureMetrics.vaultBrokerFetchDuration, elapsed, {
            outcome,
            scrubbed: false,
          });
          yield* FeatureMetrics.count(FeatureMetrics.vaultBrokerOperations, {
            op: "fetch_sealed",
            outcome,
            mode,
          });
        }),
      ),
    );
  });

  return BrokerClient.of({
    status,
    ensureReady,
    activeSocketPath: findSocket(),
    listGrants,
    listApprovers,
    pairStart,
    pairSubmit,
    pairInspect,
    pairConfirm,
    listCatalog,
    publishCatalogSigned,
    requestDescriptor,
    pushDecision,
    revokeGrant,
    revokeAll,
    createOvernightPass,
    createOvernightPassSigned,
    shredOvernightPass,
    adminActionSigned,
    fetchSealed,
  });
});

export const layer = Layer.effect(BrokerClient, makeWithSocket());
export const layerForSocket = (socketPath: string) =>
  Layer.effect(BrokerClient, makeWithSocket(socketPath));
