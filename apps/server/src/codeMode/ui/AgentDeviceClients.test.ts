import {
  DeviceHostId,
  DeviceId,
  DeviceNotFoundError,
  ThreadId,
  type DeviceSession,
  OniError,
} from "@onicode/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as AgentDevice from "agent-device";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";

import { DeviceService } from "../../device/DeviceService.ts";
import * as AgentDeviceClients from "./AgentDeviceClients.ts";
import { AgentDeviceSdk, type AgentDeviceModule } from "./AgentDeviceSdk.ts";

type AgentDeviceDaemonTransport = NonNullable<
  NonNullable<Parameters<typeof AgentDevice.createAgentDeviceClient>[1]>["transport"]
>;
type Binding = AgentDeviceClients.AgentDeviceBinding;

const hostId = DeviceHostId.make("local");
const deviceId = DeviceId.make("U1");
const target = (thread = "t1"): AgentDeviceClients.AgentDeviceTarget => ({
  threadId: ThreadId.make(thread),
  hostId,
  deviceId,
  cwd: "/work",
});

const binding = (overrides: Partial<Binding> = {}): Binding => ({
  baseUrl: "http://127.0.0.1:4310",
  token: "token-1",
  agentDeviceId: "U1",
  session: "onicode-t1",
  platform: "ios",
  hostKind: "local",
  ...overrides,
});

interface Harness {
  /** What each `agentBinding` call returns, in order; the last repeats. */
  readonly bindings: Array<Binding>;
  bindCalls: number;
  open: boolean;
  readonly requests: Array<Parameters<AgentDeviceDaemonTransport>>;
  readonly clientDeps: Array<Parameters<typeof AgentDevice.createAgentDeviceClient>[1]>;
  respond: AgentDeviceDaemonTransport;
}

const harness = (bindings: Array<Binding>): Harness => ({
  bindings,
  bindCalls: 0,
  open: true,
  requests: [],
  clientDeps: [],
  respond: async () => ({ ok: true, data: {} }),
});

const layer = (h: Harness) =>
  AgentDeviceClients.layer.pipe(
    Layer.provide(
      Layer.mock(DeviceService)({
        agentBinding: (input) =>
          Effect.suspend(() => {
            if (!h.open)
              return Effect.fail(
                new DeviceNotFoundError({ hostId: input.hostId, deviceId: input.deviceId }),
              );
            const next = h.bindings[Math.min(h.bindCalls, h.bindings.length - 1)]!;
            h.bindCalls += 1;
            return Effect.succeed(next);
          }),
        locateSession: () =>
          Effect.sync(() =>
            h.open ? Option.some({ hostId, deviceId } as DeviceSession) : Option.none(),
          ),
      }),
    ),
    Layer.provide(
      Layer.succeed(AgentDeviceSdk, {
        load: Effect.succeed<AgentDeviceModule>({
          ...AgentDevice,
          createAgentDeviceClient: (config, deps) => {
            h.clientDeps.push(deps);
            return AgentDevice.createAgentDeviceClient(config, {
              ...deps,
              transport: (request, context) => {
                h.requests.push([request, context]);
                return h.respond(request, context);
              },
            });
          },
        }),
      }),
    ),
  );

const home = (thread?: string, access: AgentDeviceClients.AgentDeviceAccess = "read") =>
  Effect.gen(function* () {
    const clients = yield* AgentDeviceClients.AgentDeviceClients;
    return yield* clients.call(target(thread), access, (client, signal) =>
      client.command.home({ signal }),
    );
  });

const rejectToken =
  (token: string): AgentDeviceDaemonTransport =>
  async (_request, context) =>
    context?.authToken === token
      ? { ok: false, error: { code: "UNAUTHORIZED", message: "Invalid token" } }
      : { ok: true, data: {} };

describe("AgentDeviceClients", () => {
  it.effect("pins the device on a per-thread session and leaves a farm lease unpinned", () => {
    const h = harness([binding()]);
    return Effect.gen(function* () {
      yield* home();
      h.bindings.splice(
        0,
        1,
        binding({ agentDeviceId: null, session: "lease-7", hostKind: "farm" }),
      );
      yield* home("t2");
      const [[local, localContext], [farm]] = h.requests as [
        Parameters<AgentDeviceDaemonTransport>,
        Parameters<AgentDeviceDaemonTransport>,
      ];
      expect(local).toMatchObject({
        session: "onicode-t1",
        flags: { platform: "ios", udid: "U1" },
      });
      expect(local.meta).toMatchObject({ cwd: "/work", devicePin: { selector: { udid: "U1" } } });
      expect(localContext).toMatchObject({ authToken: "token-1" });
      expect(farm.session).toBe("lease-7");
      expect(farm.meta).not.toHaveProperty("devicePin");
      expect(farm.flags).not.toHaveProperty("udid");
    }).pipe(Effect.provide(layer(h)));
  });

  it.effect(
    "allows insecure transport only for plain-HTTP Device Farm bindings so tailnet HTTP hubs keep working on agent-device 0.22",
    () => {
      const h = harness([
        binding({
          hostKind: "farm",
          agentDeviceId: null,
          session: "lease-http",
          baseUrl: "http://100.64.0.1:8787/agent-device",
        }),
        binding({
          hostKind: "farm",
          agentDeviceId: null,
          session: "lease-https",
          baseUrl: "https://farm.example.com/agent-device",
        }),
        binding({
          hostKind: "local",
          baseUrl: "http://100.64.0.1:4310",
        }),
      ]);
      return Effect.gen(function* () {
        yield* home("t-farm-http");
        yield* home("t-farm-https");
        yield* home("t-local-http");
        expect(h.clientDeps[0]?.host?.env?.AGENT_DEVICE_ALLOW_INSECURE_TRANSPORT).toBe("1");
        expect(h.clientDeps[1]?.host).toBeUndefined();
        expect(h.clientDeps[2]?.host).toBeUndefined();
      }).pipe(Effect.provide(layer(h)));
    },
  );

  it.effect.each([
    ["a refused token", rejectToken("token-1")],
    [
      "an unreachable remote daemon",
      (async (_request, context) =>
        context?.authToken === "token-1"
          ? {
              ok: false,
              error: {
                code: "COMMAND_FAILED",
                message: "Remote daemon is unavailable",
                details: { reason: "remote_daemon_unavailable", dispatched: "no" },
              },
            }
          : { ok: true, data: {} }) satisfies AgentDeviceDaemonTransport,
    ],
    [
      "a refused connection",
      (async (_request, context) => {
        if (context?.authToken !== "token-1") return { ok: true, data: {} };
        throw Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:4310"), {
          code: "ECONNREFUSED",
        });
      }) satisfies AgentDeviceDaemonTransport,
    ],
  ] as const)("rebinds once on %s and retries a read", ([_why, respond]) => {
    const h = harness([binding(), binding({ baseUrl: "http://127.0.0.1:4999", token: "token-2" })]);
    h.respond = respond;
    return Effect.gen(function* () {
      yield* home();
      expect(h.bindCalls).toBe(2);
      expect(h.requests.map(([, context]) => context?.authToken)).toEqual(["token-1", "token-2"]);
    }).pipe(Effect.provide(layer(h)));
  });

  it.effect(
    "fails a write on a lost daemon with its dispatch disclosure, then uses the new binding",
    () => {
      const h = harness([binding(), binding({ token: "token-2" })]);
      h.respond = async (_request, context) =>
        context?.authToken === "token-1"
          ? {
              ok: false,
              error: {
                code: "COMMAND_FAILED",
                message: "Remote daemon is unavailable",
                details: { reason: "remote_daemon_unavailable", dispatched: "no" },
              },
            }
          : { ok: true, data: {} };
      return Effect.gen(function* () {
        const error = yield* home("t1", "write").pipe(Effect.flip);
        expect(error).toBeInstanceOf(OniError);
        expect(error).toMatchObject({
          code: "unavailable",
          reason: "device_unreachable",
          data: { dispatched: "no" },
        });
        expect(h.requests).toHaveLength(1);
        yield* home("t1", "write");
        expect(h.requests.map(([, context]) => context?.authToken)).toEqual(["token-1", "token-2"]);
        expect(h.bindCalls).toBe(2);
      }).pipe(Effect.provide(layer(h)));
    },
  );

  it.effect("fails a read whose rebound daemon is lost too", () => {
    const h = harness([binding()]);
    h.respond = rejectToken("token-1");
    return Effect.gen(function* () {
      const error = yield* home().pipe(Effect.flip);
      expect(error).toMatchObject({ code: "unavailable", reason: "device_unreachable" });
      expect(h.requests).toHaveLength(2);
    }).pipe(Effect.provide(layer(h)));
  });

  it.effect("passes other agent-device failures through with their details", () => {
    const h = harness([binding()]);
    h.respond = async () => ({
      ok: false,
      error: { code: "SESSION_NOT_FOUND", message: "No session", details: { dispatched: "no" } },
    });
    return Effect.gen(function* () {
      const error = yield* home().pipe(Effect.flip);
      expect(error).toMatchObject({
        _tag: "AgentDeviceCallError",
        code: "SESSION_NOT_FOUND",
        details: { dispatched: "no" },
      });
      expect(h.bindCalls).toBe(1);
    }).pipe(Effect.provide(layer(h)));
  });

  it.effect(
    "fails device_not_open once the session closed, and rebuilds the client after a reopen",
    () => {
      const h = harness([binding(), binding({ token: "token-2" })]);
      return Effect.gen(function* () {
        yield* home();
        h.open = false;
        expect(yield* home().pipe(Effect.flip)).toMatchObject({
          code: "not_found",
          reason: "device_not_open",
        });
        h.open = true;
        yield* home();
        expect(h.requests.map(([, context]) => context?.authToken)).toEqual(["token-1", "token-2"]);
      }).pipe(Effect.provide(layer(h)));
    },
  );

  it.effect("rebuilds the client after invalidate", () => {
    const h = harness([binding(), binding({ token: "token-2" })]);
    return Effect.gen(function* () {
      const clients = yield* AgentDeviceClients.AgentDeviceClients;
      yield* home();
      yield* home();
      expect(h.bindCalls).toBe(1);
      yield* clients.invalidate({ threadId: ThreadId.make("t1"), hostId, deviceId });
      yield* home();
      expect(h.requests.map(([, context]) => context?.authToken)).toEqual([
        "token-1",
        "token-1",
        "token-2",
      ]);
    }).pipe(Effect.provide(layer(h)));
  });

  it.effect("aborts the daemon request when the call is interrupted", () => {
    const h = harness([binding()]);
    return Effect.gen(function* () {
      const sent = yield* Deferred.make<AbortSignal>();
      h.respond = (_request, context) =>
        new Promise((_resolve, reject) => {
          const signal = context!.signal!;
          signal.addEventListener("abort", () => reject(new Error("aborted")));
          Deferred.doneUnsafe(sent, Effect.succeed(signal));
        });
      const fiber = yield* home().pipe(Effect.forkChild);
      const signal = yield* Deferred.await(sent);
      expect(signal.aborted).toBe(false);
      yield* Fiber.interrupt(fiber);
      expect(signal.aborted).toBe(true);
    }).pipe(Effect.provide(layer(h)));
  });
});
