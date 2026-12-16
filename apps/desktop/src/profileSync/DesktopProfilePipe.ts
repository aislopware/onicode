import { ClientCapabilities } from "@onicode/client-runtime/platform";
import { CLIENT_VERSION_HEADER } from "@onicode/contracts";
import * as NodeWS from "@effect/platform-node/NodeWS";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Semaphore from "effect/Semaphore";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";

const MAX_PIPES_PER_ENVIRONMENT = 2;
const MAX_TOTAL_PIPES = 6;
const MAX_FRAME_BYTES = 1024 * 1024;
const MAX_EARLY_FRAMES = 16;
const MAX_EARLY_BUFFERED_BYTES = 2 * 1024 * 1024;
const IDLE_TIMEOUT_MS = 60_000;
const MAX_SESSION_MS = 5 * 60_000;
const MAX_BYTES_PER_SECOND = 16 * 1024 * 1024;
const MAX_BUFFERED_BYTES = 4 * 1024 * 1024;
const CONNECT_TIMEOUT_MS = 10_000;

export const DesktopProfilePipeEndpointSchema = Schema.Struct({
  environmentId: Schema.String,
  memberId: Schema.String,
  wsUrl: Schema.String,
});

export const DesktopProfilePipeConnectInputSchema = Schema.Struct({
  profileId: Schema.String,
  endpointA: DesktopProfilePipeEndpointSchema,
  endpointB: DesktopProfilePipeEndpointSchema,
});
export type DesktopProfilePipeConnectInput = typeof DesktopProfilePipeConnectInputSchema.Type;

export const DesktopProfilePipeStatusSchema = Schema.Struct({
  pipeId: Schema.String,
  profileId: Schema.String,
  environmentIdA: Schema.String,
  environmentIdB: Schema.String,
  connectedAt: Schema.String,
  framesForwarded: Schema.Int,
  bytesForwarded: Schema.Int,
});
export type DesktopProfilePipeStatus = typeof DesktopProfilePipeStatusSchema.Type;

export class DesktopProfilePipeError extends Schema.TaggedError<DesktopProfilePipeError>()(
  "DesktopProfilePipeError",
  {
    reason: Schema.Literals([
      "policy_denied",
      "invalid_url",
      "capacity_exceeded",
      "connect_failed",
    ]),
    detail: Schema.String,
  },
) {
  override get message(): string {
    return this.detail;
  }
}

interface ActivePipe {
  readonly pipeId: string;
  readonly profileId: string;
  readonly environmentIdA: string;
  readonly environmentIdB: string;
  readonly connectedAt: string;
  framesForwarded: number;
  bytesForwarded: number;
  readonly close: () => void;
}

export class DesktopProfilePipe extends Context.Service<
  DesktopProfilePipe,
  {
    readonly connect: (
      input: DesktopProfilePipeConnectInput,
    ) => Effect.Effect<DesktopProfilePipeStatus, DesktopProfilePipeError>;
    readonly disconnect: (pipeId: string) => Effect.Effect<void>;
    readonly list: Effect.Effect<ReadonlyArray<DesktopProfilePipeStatus>>;
  }
>()("@onicode/desktop/profileSync/DesktopProfilePipe") {}

function validatePipeUrl(raw: string, expectedPeerMemberId: string): URL | null {
  if (expectedPeerMemberId.length === 0) return null;
  try {
    const url = new URL(raw);
    if (url.protocol !== "ws:" && url.protocol !== "wss:") return null;
    if (!url.pathname.endsWith("/profile-sync/pipe")) return null;
    const wsTicket = url.searchParams.get("wsTicket");
    const peerMemberId = url.searchParams.get("peerMemberId");
    if (!wsTicket || !peerMemberId || peerMemberId !== expectedPeerMemberId) return null;
    return url;
  } catch {
    return null;
  }
}

function closeSocket(ws: NodeWS.WebSocket): void {
  try {
    if (ws.readyState === NodeWS.WebSocket.CONNECTING) {
      ws.terminate();
    } else if (ws.readyState === NodeWS.WebSocket.OPEN) {
      ws.close(1000, "pipe closed");
    }
  } catch {
    try {
      ws.terminate();
    } catch {}
  }
}

function rawDataToBuffer(data: unknown): Buffer | null {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) {
    return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  }
  if (Array.isArray(data)) {
    const parts = data.filter((chunk): chunk is Buffer => Buffer.isBuffer(chunk));
    return parts.length === data.length ? Buffer.concat(parts) : null;
  }
  return null;
}

interface OpenedPipeSocket {
  readonly ws: NodeWS.WebSocket;
  closed: boolean;
  overflowed: boolean;
  handedOff: boolean;
  readonly attachForwarder: (forward: (payload: Buffer) => void, onClosed: () => void) => void;
  readonly close: () => void;
}

function openBinaryWebSocket(
  url: URL,
  clientVersion: string,
): Effect.Effect<OpenedPipeSocket, DesktopProfilePipeError> {
  return Effect.callback<OpenedPipeSocket, DesktopProfilePipeError>((resume) => {
    const ws = new NodeWS.WebSocket(url, {
      perMessageDeflate: false,
      maxPayload: MAX_FRAME_BYTES,
      headers: { [CLIENT_VERSION_HEADER]: clientVersion },
    });
    let settled = false;
    const bufferedFrames: Array<Buffer> = [];
    let bufferedBytes = 0;
    let forwarder: ((payload: Buffer) => void) | null = null;
    let onClosedCallback: (() => void) | null = null;

    const handle: OpenedPipeSocket = {
      ws,
      closed: false,
      overflowed: false,
      handedOff: false,
      attachForwarder: (forward, onClosed) => {
        onClosedCallback = onClosed;
        if (handle.closed || handle.overflowed || ws.readyState !== NodeWS.WebSocket.OPEN) {
          onClosed();
          return;
        }
        forwarder = forward;
        const queued = bufferedFrames.splice(0);
        bufferedBytes = 0;
        for (const frame of queued) {
          if (handle.closed) break;
          forward(frame);
        }
      },
      close: () => {
        handle.closed = true;
        bufferedFrames.length = 0;
        bufferedBytes = 0;
        closeSocket(ws);
      },
    };

    // Attach message/error/close immediately so early SIGMA-I hello frames buffer and errors never go uncaught.
    ws.on("message", (data, isBinary) => {
      if (handle.closed || !isBinary) return;
      const payload = rawDataToBuffer(data);
      if (payload === null || payload.byteLength > MAX_FRAME_BYTES) {
        handle.overflowed = true;
        handle.close();
        onClosedCallback?.();
        return;
      }
      if (forwarder !== null) {
        forwarder(payload);
        return;
      }
      if (
        bufferedFrames.length >= MAX_EARLY_FRAMES ||
        bufferedBytes + payload.byteLength > MAX_EARLY_BUFFERED_BYTES
      ) {
        handle.overflowed = true;
        handle.close();
        onClosedCallback?.();
        return;
      }
      bufferedFrames.push(payload);
      bufferedBytes += payload.byteLength;
    });

    const onOpen = () => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(handle));
    };
    ws.once("open", onOpen);
    ws.on("error", (error: unknown) => {
      handle.closed = true;
      if (!settled) {
        settled = true;
        closeSocket(ws);
        resume(
          Effect.fail(
            new DesktopProfilePipeError({
              reason: "connect_failed",
              detail: error instanceof Error ? error.message : String(error),
            }),
          ),
        );
        return;
      }
      closeSocket(ws);
      onClosedCallback?.();
    });
    ws.on("close", (code: number) => {
      handle.closed = true;
      if (!settled) {
        settled = true;
        resume(
          Effect.fail(
            new DesktopProfilePipeError({
              reason: "connect_failed",
              detail: `Profile pipe closed before open (code ${code}).`,
            }),
          ),
        );
        return;
      }
      onClosedCallback?.();
    });

    return Effect.sync(() => {
      ws.off("open", onOpen);
      if (!settled) {
        settled = true;
        handle.close();
      }
    });
  }).pipe(
    Effect.timeoutOrElse({
      duration: CONNECT_TIMEOUT_MS,
      orElse: () =>
        Effect.fail(
          new DesktopProfilePipeError({
            reason: "connect_failed",
            detail: `Timed out opening profile pipe to ${url.host}.`,
          }),
        ),
    }),
  );
}

function toStatus(pipe: ActivePipe): DesktopProfilePipeStatus {
  return {
    pipeId: pipe.pipeId,
    profileId: pipe.profileId,
    environmentIdA: pipe.environmentIdA,
    environmentIdB: pipe.environmentIdB,
    connectedAt: pipe.connectedAt,
    framesForwarded: pipe.framesForwarded,
    bytesForwarded: pipe.bytesForwarded,
  };
}

const make = Effect.gen(function* () {
  const managedPolicy = yield* DesktopManagedPolicy.DesktopManagedPolicy;
  const random = yield* SecureRandom.SecureRandom;
  const clock = yield* Clock.Clock;
  const serviceScope = yield* Scope.Scope;
  const activePipes = new Map<string, ActivePipe>();
  const connectSemaphore = Semaphore.makeUnsafe(1);

  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const pipe of activePipes.values()) {
        pipe.close();
      }
      activePipes.clear();
    }),
  );

  const countForEnvironment = (environmentId: string): number => {
    let count = 0;
    for (const pipe of activePipes.values()) {
      if (pipe.environmentIdA === environmentId || pipe.environmentIdB === environmentId) {
        count += 1;
      }
    }
    return count;
  };

  const connect = Effect.fn("desktop.profilePipe.connect")(function* (
    input: DesktopProfilePipeConnectInput,
  ) {
    const policy = yield* managedPolicy.read.pipe(
      Effect.tapError((cause) =>
        Effect.logWarning("desktop.profilePipe.managed_policy_unreadable", { cause }),
      ),
      Effect.mapError(
        () =>
          new DesktopProfilePipeError({
            reason: "policy_denied",
            detail: "Managed policy file is unreadable.",
          }),
      ),
    );
    const limits = policy?.document.limits;
    const remoteDisabled = limits?.clients !== undefined && !limits.clients.includes("remote");
    if (remoteDisabled || limits?.sync?.enabled === false) {
      return yield* new DesktopProfilePipeError({
        reason: "policy_denied",
        detail: "Managed policy disables cross-environment profile sync pipes on this machine.",
      });
    }

    if (
      input.endpointA.environmentId === input.endpointB.environmentId ||
      input.endpointA.memberId === input.endpointB.memberId
    ) {
      return yield* new DesktopProfilePipeError({
        reason: "invalid_url",
        detail: "A profile pipe requires two distinct environments.",
      });
    }

    const urlA = validatePipeUrl(input.endpointA.wsUrl, input.endpointB.memberId);
    const urlB = validatePipeUrl(input.endpointB.wsUrl, input.endpointA.memberId);
    if (urlA === null || urlB === null) {
      return yield* new DesktopProfilePipeError({
        reason: "invalid_url",
        detail:
          "Both pipe endpoints must be authenticated /profile-sync/pipe WebSocket URLs matching the peer member ID.",
      });
    }

    return yield* connectSemaphore.withPermit(
      Effect.gen(function* () {
        // Reuse an existing live pipe for the same pair if already established.
        for (const existing of activePipes.values()) {
          const samePair =
            existing.profileId === input.profileId &&
            ((existing.environmentIdA === input.endpointA.environmentId &&
              existing.environmentIdB === input.endpointB.environmentId) ||
              (existing.environmentIdA === input.endpointB.environmentId &&
                existing.environmentIdB === input.endpointA.environmentId));
          if (samePair) return toStatus(existing);
        }

        if (
          activePipes.size >= MAX_TOTAL_PIPES ||
          countForEnvironment(input.endpointA.environmentId) >= MAX_PIPES_PER_ENVIRONMENT ||
          countForEnvironment(input.endpointB.environmentId) >= MAX_PIPES_PER_ENVIRONMENT
        ) {
          return yield* new DesktopProfilePipeError({
            reason: "capacity_exceeded",
            detail: "Active profile pipe limit reached.",
          });
        }

        const clientVersion = yield* ClientCapabilities.ClientAppVersion;
        const openManagedSocket = (url: URL) =>
          Effect.acquireRelease(openBinaryWebSocket(url, clientVersion), (socket) =>
            Effect.sync(() => {
              if (!socket.handedOff) {
                socket.close();
              }
            }),
          );

        return yield* Effect.scoped(
          Effect.gen(function* () {
            const [socketA, socketB] = yield* Effect.all(
              [openManagedSocket(urlA), openManagedSocket(urlB)],
              { concurrency: 2 },
            );
            if (
              socketA.closed ||
              socketA.overflowed ||
              socketB.closed ||
              socketB.overflowed ||
              socketA.ws.readyState !== NodeWS.WebSocket.OPEN ||
              socketB.ws.readyState !== NodeWS.WebSocket.OPEN
            ) {
              return yield* new DesktopProfilePipeError({
                reason: "connect_failed",
                detail: "Profile pipe endpoint closed before both sockets were ready.",
              });
            }

            const pipeId = (yield* random.uuidV4()).replace(/-/g, "");
            const startedAtMs = yield* Clock.currentTimeMillis;
            const connectedAt = DateTime.formatIso(yield* DateTime.now);

            let closed = false;
            let windowStart = startedAtMs;
            let windowBytes = 0;
            let lastActivityMs = startedAtMs;
            const closedSignal = yield* Deferred.make<void>();

            const cleanup = () => {
              if (closed) return;
              closed = true;
              Deferred.doneUnsafe(closedSignal, Exit.void);
              activePipes.delete(pipeId);
              socketA.close();
              socketB.close();
            };

            const record: ActivePipe = {
              pipeId,
              profileId: input.profileId,
              environmentIdA: input.endpointA.environmentId,
              environmentIdB: input.endpointB.environmentId,
              connectedAt,
              framesForwarded: 0,
              bytesForwarded: 0,
              close: cleanup,
            };

            // Opaque blind relay: never inspect or decode SIGMA-I ciphertext frames.
            const wireForward = (from: OpenedPipeSocket, to: OpenedPipeSocket) => {
              from.attachForwarder((payload) => {
                if (closed) return;
                if (payload.byteLength > MAX_FRAME_BYTES) {
                  cleanup();
                  return;
                }
                const now = clock.currentTimeMillisUnsafe();
                if (now - windowStart >= 1_000) {
                  windowStart = now;
                  windowBytes = 0;
                }
                windowBytes += payload.byteLength;
                if (
                  windowBytes > MAX_BYTES_PER_SECOND ||
                  to.ws.bufferedAmount > MAX_BUFFERED_BYTES
                ) {
                  cleanup();
                  return;
                }
                if (to.ws.readyState !== NodeWS.WebSocket.OPEN) {
                  cleanup();
                  return;
                }
                lastActivityMs = now;
                record.framesForwarded += 1;
                record.bytesForwarded += payload.byteLength;
                to.ws.send(payload, { binary: true });
              }, cleanup);
            };

            activePipes.set(pipeId, record);
            socketA.handedOff = true;
            socketB.handedOff = true;
            wireForward(socketA, socketB);
            wireForward(socketB, socketA);

            yield* Effect.gen(function* () {
              while (!(yield* Deferred.isDone(closedSignal))) {
                const now = yield* Clock.currentTimeMillis;
                const idleRemaining = IDLE_TIMEOUT_MS - (now - lastActivityMs);
                const maxRemaining = MAX_SESSION_MS - (now - startedAtMs);
                const waitMs = Math.min(idleRemaining, maxRemaining);
                if (waitMs <= 0) {
                  cleanup();
                  return;
                }
                yield* Deferred.await(closedSignal).pipe(Effect.timeoutOption(waitMs));
              }
            }).pipe(Effect.forkIn(serviceScope));

            return toStatus(record);
          }),
        );
      }),
    );
  });

  return DesktopProfilePipe.of({
    connect,
    disconnect: Effect.fn("desktop.profilePipe.disconnect")(function* (pipeId: string) {
      yield* Effect.sync(() => {
        const pipe = activePipes.get(pipeId);
        if (pipe !== undefined) {
          pipe.close();
        }
      });
    }),
    list: Effect.sync(() => [...activePipes.values()].map(toStatus)),
  });
});

export const layer = Layer.effect(DesktopProfilePipe, make);
