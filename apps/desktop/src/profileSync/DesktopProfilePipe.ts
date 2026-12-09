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
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as DesktopManagedPolicy from "../app/DesktopManagedPolicy.ts";

const MAX_PIPES_PER_ENVIRONMENT = 2;
const MAX_TOTAL_PIPES = 6;
const MAX_FRAME_BYTES = 1024 * 1024;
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

function validatePipeUrl(raw: string): URL | null {
  try {
    const url = new URL(raw);
    if (url.protocol !== "ws:" && url.protocol !== "wss:") return null;
    if (!url.pathname.endsWith("/profile-sync/pipe")) return null;
    if (!url.searchParams.get("wsTicket") || !url.searchParams.get("peerMemberId")) return null;
    return url;
  } catch {
    return null;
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

function openBinaryWebSocket(url: URL): Effect.Effect<NodeWS.WebSocket, DesktopProfilePipeError> {
  return Effect.callback<NodeWS.WebSocket, DesktopProfilePipeError>((resume) => {
    const ws = new NodeWS.WebSocket(url, {
      perMessageDeflate: false,
      maxPayload: MAX_FRAME_BYTES,
    });
    let settled = false;
    const onOpen = () => {
      if (settled) return;
      settled = true;
      resume(Effect.succeed(ws));
    };
    const onError = (error: unknown) => {
      if (settled) return;
      settled = true;
      resume(
        Effect.fail(
          new DesktopProfilePipeError({
            reason: "connect_failed",
            detail: error instanceof Error ? error.message : String(error),
          }),
        ),
      );
    };
    const onClose = (code: number) => {
      if (settled) return;
      settled = true;
      resume(
        Effect.fail(
          new DesktopProfilePipeError({
            reason: "connect_failed",
            detail: `Profile pipe closed before open (code ${code}).`,
          }),
        ),
      );
    };
    ws.once("open", onOpen);
    ws.once("error", onError);
    ws.once("close", onClose);
    return Effect.sync(() => {
      ws.off("open", onOpen);
      ws.off("error", onError);
      ws.off("close", onClose);
      if (!settled) {
        settled = true;
        ws.terminate();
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

export const make = Effect.gen(function* () {
  const managedPolicy = yield* DesktopManagedPolicy.DesktopManagedPolicy;
  const random = yield* SecureRandom.SecureRandom;
  const clock = yield* Clock.Clock;
  const serviceScope = yield* Scope.Scope;
  const activePipes = new Map<string, ActivePipe>();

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
    const policy = yield* managedPolicy.read.pipe(Effect.orElseSucceed(() => undefined));
    const limits = policy?.document.limits;
    const remoteDisabled = limits?.clients !== undefined && !limits.clients.includes("remote");
    if (remoteDisabled || limits?.sync?.enabled === false) {
      return yield* new DesktopProfilePipeError({
        reason: "policy_denied",
        detail: "Managed policy disables cross-environment profile sync pipes on this machine.",
      });
    }

    if (input.endpointA.environmentId === input.endpointB.environmentId) {
      return yield* new DesktopProfilePipeError({
        reason: "invalid_url",
        detail: "A profile pipe requires two distinct environments.",
      });
    }

    const urlA = validatePipeUrl(input.endpointA.wsUrl);
    const urlB = validatePipeUrl(input.endpointB.wsUrl);
    if (urlA === null || urlB === null) {
      return yield* new DesktopProfilePipeError({
        reason: "invalid_url",
        detail: "Both pipe endpoints must be authenticated /profile-sync/pipe WebSocket URLs.",
      });
    }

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

    const [socketA, socketB] = yield* Effect.all(
      [openBinaryWebSocket(urlA), openBinaryWebSocket(urlB)],
      { concurrency: 2 },
    );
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
      try {
        if (
          socketA.readyState === NodeWS.WebSocket.OPEN ||
          socketA.readyState === NodeWS.WebSocket.CONNECTING
        ) {
          socketA.close(1000, "pipe closed");
        }
      } catch {}
      try {
        if (
          socketB.readyState === NodeWS.WebSocket.OPEN ||
          socketB.readyState === NodeWS.WebSocket.CONNECTING
        ) {
          socketB.close(1000, "pipe closed");
        }
      } catch {}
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
    const wireForward = (from: NodeWS.WebSocket, to: NodeWS.WebSocket) => {
      from.on("message", (data, isBinary) => {
        if (closed || !isBinary) return;
        const payload = rawDataToBuffer(data);
        if (payload === null || payload.byteLength > MAX_FRAME_BYTES) {
          cleanup();
          return;
        }
        const now = clock.currentTimeMillisUnsafe();
        if (now - windowStart >= 1_000) {
          windowStart = now;
          windowBytes = 0;
        }
        windowBytes += payload.byteLength;
        if (windowBytes > MAX_BYTES_PER_SECOND || to.bufferedAmount > MAX_BUFFERED_BYTES) {
          cleanup();
          return;
        }
        if (to.readyState !== NodeWS.WebSocket.OPEN) {
          cleanup();
          return;
        }
        lastActivityMs = now;
        record.framesForwarded += 1;
        record.bytesForwarded += payload.byteLength;
        to.send(payload, { binary: true });
      });
      from.on("close", cleanup);
      from.on("error", cleanup);
    };

    activePipes.set(pipeId, record);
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
