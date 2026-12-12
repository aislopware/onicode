import {
  oniError,
  type DeviceHostId,
  type DeviceId,
  type OniError,
  type ThreadId,
} from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import type { AgentDeviceClient } from "agent-device";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as RcMap from "effect/RcMap";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import { DeviceService } from "../../device/DeviceService.ts";
import { AgentDeviceSdk, type AgentDeviceModule } from "./AgentDeviceSdk.ts";

export interface AgentDeviceTarget {
  readonly threadId: ThreadId;
  readonly hostId: DeviceHostId;
  readonly deviceId: DeviceId;
  /** The exec's workspace root: the client's cwd unless the host opened the session elsewhere. */
  readonly cwd: string;
}

export type AgentDeviceBinding = Effect.Success<
  ReturnType<DeviceService["Service"]["agentBinding"]>
>;

/** An agent-device failure other than a lost daemon, for the driver to map. */
export class AgentDeviceCallError extends Schema.TaggedError<AgentDeviceCallError>()(
  "AgentDeviceCallError",
  {
    code: Schema.String,
    message: Schema.String,
    hint: Schema.optional(Schema.String),
    details: Schema.Record(Schema.String, Schema.Unknown),
  },
) {}

class DaemonLost extends Schema.TaggedError<DaemonLost>()("DaemonLost", {
  message: Schema.String,
  dispatched: Schema.optional(Schema.String),
}) {}

interface Bound {
  readonly sdk: AgentDeviceModule;
  readonly binding: AgentDeviceBinding;
  readonly client: AgentDeviceClient;
}

export type AgentDeviceAccess = "read" | "write";

export class AgentDeviceClients extends Context.Service<
  AgentDeviceClients,
  {
    /**
     * Runs one SDK call on the thread's client for the device. A daemon that moved or restarted
     * rebinds the client once: a read retries, a write fails `device_unreachable`.
     */
    readonly call: <A>(
      target: AgentDeviceTarget,
      access: AgentDeviceAccess,
      run: (client: AgentDeviceClient, signal: AbortSignal) => Promise<A>,
    ) => Effect.Effect<A, OniError | AgentDeviceCallError>;
    readonly binding: (target: AgentDeviceTarget) => Effect.Effect<AgentDeviceBinding, OniError>;
    /** Drops the thread's clients for the device, so the next call builds a fresh one. */
    readonly invalidate: (target: Omit<AgentDeviceTarget, "cwd">) => Effect.Effect<void>;
  }
>()("onicode/codeMode/ui/AgentDeviceClients") {}

const IDLE_TIME_TO_LIVE = "10 minutes";

const notOpen = (target: Omit<AgentDeviceTarget, "cwd">) =>
  oniError("not_found", `Device ${target.deviceId} is not open in this thread.`, {
    reason: "device_not_open",
    hint: "call device.open() first",
  });

const unreachable = (lost: DaemonLost) =>
  oniError("unavailable", `The device's agent-device daemon is unreachable: ${lost.message}`, {
    reason: "device_unreachable",
    ...(lost.dispatched === undefined ? {} : { data: { dispatched: lost.dispatched } }),
  });

const refusedConnection = (value: unknown, depth = 0): boolean => {
  if (depth > 4 || typeof value !== "object" || value === null) return false;
  if ("code" in value && value.code === "ECONNREFUSED") return true;
  if (value instanceof AggregateError)
    return value.errors.some((error) => refusedConnection(error, depth + 1));
  return "cause" in value && refusedConnection(value.cause, depth + 1);
};

type NormalizedError = ReturnType<AgentDeviceModule["normalizeAgentDeviceError"]>;

// A 401 is a token the daemon no longer accepts: the local daemon restarted, or an SSH forward
// now reaches another one.
const daemonLost = (error: unknown, normalized: NormalizedError) =>
  normalized.details?.["reason"] === "remote_daemon_unavailable" ||
  normalized.code === "UNAUTHORIZED" ||
  refusedConnection(error);

const classify = (sdk: AgentDeviceModule, error: unknown) => {
  const normalized = sdk.normalizeAgentDeviceError(error);
  return daemonLost(error, normalized)
    ? new DaemonLost({
        message: normalized.message,
        ...(normalized.details?.dispatched === undefined
          ? {}
          : { dispatched: normalized.details.dispatched }),
      })
    : new AgentDeviceCallError({
        code: normalized.code,
        message: normalized.message,
        ...(normalized.hint === undefined ? {} : { hint: normalized.hint }),
        details: normalized.details ?? {},
      });
};

const make = Effect.gen(function* () {
  const devices = yield* DeviceService;
  const sdkLoader = yield* AgentDeviceSdk;

  const bind = Effect.fn("AgentDeviceClients.bind")(function* (target: AgentDeviceTarget) {
    const sdk = yield* sdkLoader.load.pipe(
      Effect.mapError((error) =>
        oniError("unavailable", error.message, { reason: "device_unreachable" }),
      ),
    );
    const binding = yield* devices
      .agentBinding({ threadId: target.threadId, hostId: target.hostId, deviceId: target.deviceId })
      .pipe(
        Effect.mapError((error) =>
          error._tag === "DeviceNotFoundError"
            ? notOpen(target)
            : oniError("unavailable", error.message, { reason: "device_unreachable" }),
        ),
      );
    const cwd = binding.installDirectory ?? target.cwd;
    const allowInsecureFarmHttp =
      binding.hostKind === "farm" && URL.parse(binding.baseUrl)?.protocol === "http:";
    const hostEnv = allowInsecureFarmHttp ? yield* HostProcess.Environment : undefined;
    const client = sdk.createAgentDeviceClient(
      {
        daemonBaseUrl: binding.baseUrl,
        daemonAuthToken: binding.token,
        daemonLifecycle: "attach",
        session: binding.session,
        cwd,
        ...(binding.stateDir === undefined ? {} : { stateDir: binding.stateDir }),
      },
      {
        ...(hostEnv === undefined
          ? {}
          : {
              // User-configured plain-HTTP Device Farm hubs (for example over Tailscale) are
              // explicitly allowed; agent-device 0.22 refuses non-loopback http:// otherwise.
              host: {
                cwd,
                env: { ...hostEnv, AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT: "1" },
              },
            }),
        ...(binding.agentDeviceId === null
          ? {}
          : {
              devicePin: {
                selector:
                  binding.platform === "ios"
                    ? { platform: "ios", udid: binding.agentDeviceId }
                    : { platform: "android", serial: binding.agentDeviceId },
                source: { kind: "explicit", path: "onicode:device-session" },
              },
            }),
      },
    );
    return { sdk, binding, client } satisfies Bound;
  });

  const clients = yield* RcMap.make({
    lookup: (target: AgentDeviceTarget) => bind(target).pipe(Effect.flatMap(Ref.make)),
    idleTimeToLive: IDLE_TIME_TO_LIVE,
  });

  const invalidate = Effect.fn("AgentDeviceClients.invalidate")(function* (
    target: Omit<AgentDeviceTarget, "cwd">,
  ) {
    for (const key of Array.from(yield* RcMap.keys(clients)))
      if (
        key.threadId === target.threadId &&
        key.hostId === target.hostId &&
        key.deviceId === target.deviceId
      )
        yield* RcMap.invalidate(clients, key);
  });

  // Every acquire checks the session first, so a client left after the device closed (archive,
  // delete, another client's close) fails here and ages out.
  const acquire = Effect.fn("AgentDeviceClients.acquire")(function* (target: AgentDeviceTarget) {
    const session = yield* devices
      .locateSession({
        threadId: target.threadId,
        hostId: target.hostId,
        deviceId: target.deviceId,
      })
      .pipe(Effect.orElseSucceed(() => Option.none()));
    if (Option.isNone(session)) {
      yield* invalidate(target);
      return yield* notOpen(target);
    }
    return yield* RcMap.get(clients, target);
  });

  const attempt = <A>(
    bound: Bound,
    run: (client: AgentDeviceClient, signal: AbortSignal) => Promise<A>,
  ) =>
    Effect.tryPromise({
      try: (signal) => run(bound.client, signal),
      catch: (error) => classify(bound.sdk, error),
    });

  const rebind = Effect.fn("AgentDeviceClients.rebind")(function* <A>(
    target: AgentDeviceTarget,
    entry: Ref.Ref<Bound>,
    access: AgentDeviceAccess,
    lost: DaemonLost,
    run: (client: AgentDeviceClient, signal: AbortSignal) => Promise<A>,
  ) {
    const rebound = yield* bind(target);
    yield* Ref.set(entry, rebound);
    if (access === "write") return yield* unreachable(lost);
    return yield* attempt(rebound, run).pipe(
      Effect.catchTags({ DaemonLost: (again) => Effect.fail(unreachable(again)) }),
    );
  });

  const call = Effect.fn("AgentDeviceClients.call")(function* <A>(
    target: AgentDeviceTarget,
    access: AgentDeviceAccess,
    run: (client: AgentDeviceClient, signal: AbortSignal) => Promise<A>,
  ) {
    const entry = yield* acquire(target);
    return yield* attempt(yield* Ref.get(entry), run).pipe(
      Effect.catchTags({ DaemonLost: (lost) => rebind(target, entry, access, lost, run) }),
    );
  }, Effect.scoped);

  const binding = Effect.fn("AgentDeviceClients.binding")(function* (target: AgentDeviceTarget) {
    const entry = yield* acquire(target);
    return (yield* Ref.get(entry)).binding;
  }, Effect.scoped);

  return AgentDeviceClients.of({ call, binding, invalidate });
});

export const layer = Layer.effect(AgentDeviceClients, make);
