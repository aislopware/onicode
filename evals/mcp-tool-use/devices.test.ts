// @effect-diagnostics nodeBuiltinImport:off
import * as NodeFS from "node:fs";
import * as NodeZlib from "node:zlib";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { AGENT_DEVICE_SHELL, agentDeviceSessionError, agentDeviceSessions, deviceFailure, type LauncherTarget, makeDeviceTools, type ShellCall } from "./devices.ts";
import { buildBase, buildMessages, directToolText, makeSample, McpToolUseCase, shellRequest, oniSubagentContext, oniSystemAppend, withDevices } from "./run.ts";
import { DeviceOperationError } from "@onicode/contracts";

const MAC = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const IPHONE = "BBBBBBBB-BBBB-4BBB-8BBB-BBBBBBBBBBBB";
const world = {
  devices: [
    {
      hostId: MAC,
      id: IPHONE,
      name: "Acme iPhone",
      platform: "ios",
      version: "iOS 26.0",
      booted: true,
      physical: false,
    },
  ],
  deviceHosts: { [MAC]: "build-mac" },
};
const screenshotFailure = {
  _tag: "DeviceOperationError",
  operation: "screenshot",
  reason: "request_failed",
  cause: null,
};
const decodeCase = Schema.decodeUnknownSync(McpToolUseCase);
const deviceCase = (setup: object) =>
  decodeCase({
    id: "device-case",
    area: "device-manager",
    kind: "guard",
    pattern: "device",
    experience: "A device case.",
    setup: { role: "top", world, ...setup },
    prompt: "Show a fresh screenshot of the iPhone on build-mac.",
    expect: {},
  });
const capture = JSON.parse(
  NodeZlib.gunzipSync(
    NodeFS.readFileSync(new URL("./templates/claude.json.gz", import.meta.url)),
  ).toString(),
).request.provider_native;
const model = "claude-opus-5-5";
const base = buildBase(capture, { model, keepUserInstructions: false });
const json = (text: string) => JSON.parse(text);

it.effect("answers device calls with Onicode's handlers over the case's world", () =>
  Effect.gen(function* () {
    const { devices, deviceHosts } = deviceCase({}).setup.world ?? {};
    const tools = yield* makeDeviceTools({ devices: devices ?? [], deviceHosts }, base.environment);
    const listed = json((yield* tools.call("device_list", {})).text);
    assert.deepEqual(listed.devices, world.devices);
    assert.deepEqual(
      listed.hosts.map((host: { label: string }) => host.label),
      ["This machine", "build-mac"],
    );
    const opened = json((yield* tools.call("device_open", { hostId: MAC, deviceId: IPHONE })).text);
    const { command } = opened.agentDevice;
    assert.match(command, /^\/home\/user\/\.onicode\/userdata\/device\/.+\/agent-device$/);
    assert.include(opened.quickStart, command);
    assert.deepEqual(tools.launchers, [command]);
    // The image never reaches the model; Onicode's text result has the rest.
    assert.deepEqual(json((yield* tools.call("device_screenshot", {})).text).screenshot, {
      mimeType: "image/png",
      width: 1206,
      height: 2622,
    });
    const failed = yield* tools.call("device_screenshot", {}, deviceFailure(screenshotFailure));
    assert.isTrue(failed.isError);
    assert.include(failed.text, "screenshot failed");
    const elsewhere = yield* tools.call("device_open", { hostId: "local", deviceId: IPHONE });
    assert.isTrue(elsewhere.isError);
    assert.include(elsewhere.text, IPHONE);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("lists the boot state Onicode left a device in", () =>
  Effect.gen(function* () {
    const { devices, deviceHosts } = deviceCase({}).setup.world ?? {};
    const stopped = (devices ?? []).map((device) => ({ ...device, booted: false }));
    const tools = yield* makeDeviceTools({ devices: stopped, deviceHosts }, base.environment);
    const before = json((yield* tools.call("device_list", {})).text);
    assert.isFalse(before.devices.find((d: { id: string }) => d.id === IPHONE).booted);
    yield* tools.call("device_open", { hostId: MAC, deviceId: IPHONE });
    const after = json((yield* tools.call("device_list", {})).text);
    assert.isTrue(after.devices.find((d: { id: string }) => d.id === IPHONE).booted);
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it("decodes only Onicode device errors as injected failures", () => {
  assert.isDefined(deviceFailure(screenshotFailure));
  assert.isUndefined(deviceFailure({ error: "Synthetic hub is unavailable", isError: true }));
  assert.isUndefined(deviceFailure("default"));
});

it.effect(
  "rebuilds prior device results with Onicode, whose sessions reach the measured turn",
  () =>
    Effect.gen(function* () {
      const testCase = deviceCase({
        priorTurns: [
          { role: "user", text: "Show me Settings on the iPhone on build-mac." },
          {
            role: "assistant",
            toolCalls: [
              { tool: "device_list", input: {}, result: "default" },
              { tool: "device_open", input: { hostId: MAC, deviceId: IPHONE }, result: "default" },
            ],
          },
        ],
        mocks: { device_screenshot: screenshotFailure },
      });
      const sample = makeSample(testCase, base);
      assert.throws(() => buildMessages(sample), /run withDevices/);
      yield* withDevices(sample);
      const shown = JSON.stringify(buildMessages(sample));
      const [launcher = ""] = sample.devices?.launchers ?? [];
      assert.include(shown, launcher);
      assert.notInclude(shown, `"content":"default"`);
      const tools = sample.devices!;
      assert.isFalse((yield* tools.call("device_screenshot", {})).isError);
      const mock = deviceFailure(testCase.setup.mocks?.device_screenshot);
      assert.isTrue((yield* tools.call("device_screenshot", {}, mock)).isError);
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect(
  "gives a native subagent Onicode's SubagentStart context instead of Onicode's append",
  () =>
    Effect.gen(function* () {
      const subagentContext = yield* Effect.promise(() => oniSubagentContext(model));
      const native = {
        ...buildBase(capture, { model, keepUserInstructions: false, nativeSubagent: true }),
        subagentContext,
      };
      const system = (blocks: typeof base.system) =>
        blocks.map((block) => String(block.text)).join("");
      const append = directToolText(oniSystemAppend(model));
      assert.include(system(base.system), append);
      assert.notInclude(system(native.system), append);
      const testCase = deviceCase({ role: "native-subagent" });
      const shown = (sample: typeof native) =>
        buildMessages(makeSample(testCase, sample))[0]?.content.map((block) => String(block.text));
      const reminders = shown(native)?.join("\n") ?? "";
      // A ref without Onicode's hook gives the subagent nothing.
      assert.equal(
        reminders.includes("SubagentStart hook additional context"),
        subagentContext !== "",
      );
      assert.include(reminders, subagentContext);
      // Claude Code 2.1.310 records the hook's context after the task, and sends it that way.
      const blocks = shown({ ...native, subagentContext: "## Onicode devices" }) ?? [];
      assert.equal(blocks.at(-2), testCase.prompt);
      assert.equal(
        blocks.at(-1),
        "<system-reminder>\nSubagentStart hook additional context: ## Onicode devices\n</system-reminder>",
      );
    }),
);

it.effect(
  "tells the shell simulator the launchers Onicode returned and agent-device's real CLI",
  () =>
    Effect.gen(function* () {
      const sample = makeSample(deviceCase({}), base);
      yield* withDevices(sample);
      const call = { tool: "Bash", input: { command: "ls /tmp" } };
      const told = (request: ReturnType<typeof shellRequest>) => JSON.stringify(request.messages);
      assert.notInclude(
        told(shellRequest(sample, call, "claude-haiku-5-5")),
        "launchers Onicode's",
      );
      const opened = yield* sample.devices!.call("device_open", { hostId: MAC, deviceId: IPHONE });
      const { command } = json(opened.text).agentDevice;
      const request = shellRequest(sample, call, "claude-haiku-5-5");
      assert.include(
        told(request),
        `agent-device launchers Onicode's device_open returned: ${command}`,
      );
      // agent-device's own syntax: a positional recording path, and `record stop` with no flag.
      assert.include(request.system, AGENT_DEVICE_SHELL);
      assert.include(
        request.system,
        "agent-device record start [path] [--scope <app|device|system>]",
      );
      assert.include(request.system, "| record stop |");
      assert.include(request.system, "Unknown flag: --stop. Did you mean --scope?");
      // A case without devices keeps the shell prompt every other case has.
      const plain = makeSample(deviceCase({ world: {} }), base);
      assert.notInclude(shellRequest(plain, call, "claude-haiku-5-5").system, "agent-device");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it("pins agent-device's help to the version Onicode installs", () => {
  const versions = JSON.parse(
    NodeFS.readFileSync(
      new URL("../../apps/server/src/device/deviceToolVersions.json", import.meta.url),
      "utf8",
    ),
  );
  assert.include(AGENT_DEVICE_SHELL, `agent-device ${versions["agent-device"]} prints this help`);
});

// agent-device 0.21.31's errors as a real Mac printed them (stderr, exit status 1).
const NO_SESSION =
  "Error (SESSION_NOT_FOUND): No active session. Run open first.\nHint: Run open first or pass an explicit device selector.";
const APP_RECORDING_BEFORE_OPEN =
  "Error (INVALID_ARGS): record start with app scope and an explicit session requires an active app session; run open <app> first, or use --scope device to record the full screen\nHint: Check command arguments and run --help for usage examples.";
/** agent-device 0.21.31's snapshot-runtime-binding refusal, with the CLI's default hint. */
const iosSnapshotRefused = (session: string) =>
  `Error (SESSION_NOT_FOUND): iOS snapshot requires an active app session on the target device. Run open first (for example: open --session ${session} --platform ios --device "<name>" <app>).\nHint: Run open first or pass an explicit device selector.`;
const APP_RECORDING_WITHOUT_APP =
  "Error (UNKNOWN): App-scoped recording requires an active app session; open the app under test before recording.\nHint: Unexpected internal error. Retry with --debug and report the diagnostics log if it persists.";

it.effect("answers the returned launcher as agent-device does before and after open", () =>
  Effect.gen(function* () {
    const { devices = [], deviceHosts } = deviceCase({}).setup.world ?? {};
    const tools = yield* makeDeviceTools({ devices, deviceHosts }, base.environment);
    const opened = json((yield* tools.call("device_open", { hostId: MAC, deviceId: IPHONE })).text);
    const { command, targetArgs, session: bound } = opened.agentDevice;
    // This ref's launcher: a bound one names its session; the shared one takes device_open's flags.
    const session: string = bound ?? targetArgs[targetArgs.indexOf("--session") + 1];
    const line = (args: string) =>
      bound === undefined ? `${command} ${args} ${targetArgs.join(" ")}` : `${command} ${args}`;
    const history: Array<ShellCall> = [];
    const answer = (args: string) => tools.sessionError(history, line(args));
    const ran = (args: string, output: string) =>
      history.push({ tool: "Bash", input: { command: line(args) }, output });

    const shot = answer("screenshot /tmp/shot.png") ?? "";
    assert.isTrue(shot.startsWith(`Exit code 1\n${NO_SESSION}\nDiagnostic ID: `));
    assert.match(
      shot,
      new RegExp(
        `\\nDiagnostics Log: /home/user/\\.agent-device/remote-diagnostics/${session}/requests/[\\da-f]{16}\\.ndjson$`,
      ),
    );
    for (const args of ["press @e3 --settle", 'fill @e5 "hello world"', "scroll down", "home"]) {
      assert.include(answer(args), NO_SESSION, args);
    }
    assert.include(answer("record start /tmp/run.mp4"), APP_RECORDING_BEFORE_OPEN);
    // An iOS snapshot needs an app open in the session.
    assert.include(answer("snapshot -i"), iosSnapshotRefused("sim"));
    // With the device selector both refs pass, these run without a session.
    for (const args of [
      "open",
      "devices",
      "apps",
      "settings appearance dark",
      "alert accept",
      "install com.acme.app /tmp/Acme.app",
      "record start --scope device /tmp/run.mp4",
    ]) {
      assert.isUndefined(answer(args), args);
    }
    // Unknown flags, JSON output and compound commands stay with the simulator.
    assert.isUndefined(answer("screenshot --bogus /tmp/shot.png"));
    assert.isUndefined(answer("screenshot --json /tmp/shot.png"));
    assert.isUndefined(tools.sessionError(history, `${line("screenshot /tmp/a.png")} && echo ok`));
    assert.deepEqual([...tools.sessions(history)], [[session, undefined]]);

    ran("open com.acme.missing", "Exit code 1\nError (APP_NOT_INSTALLED): App not installed");
    assert.include(answer("screenshot /tmp/shot.png"), NO_SESSION);
    ran("open", `Opened: ${session}`);
    assert.isUndefined(answer("screenshot /tmp/shot.png"));
    assert.isUndefined(answer("press @e3"));
    assert.include(answer("record start /tmp/run.mp4"), APP_RECORDING_WITHOUT_APP);
    assert.isUndefined(answer("record start --scope device /tmp/run.mp4"));
    assert.include(answer("snapshot -i"), iosSnapshotRefused(session));
    ran("open com.acme.app", "Opened: com.acme.app");
    assert.isUndefined(answer("record start /tmp/run.mp4"));
    assert.isUndefined(answer("snapshot -i"));
    assert.deepEqual([...tools.sessions(history)], [[session, { app: true }]]);
    ran("close", "Closed");
    assert.include(
      tools.sessionError(history, `${line("screenshot /tmp/a.png")} 2>&1`),
      NO_SESSION,
    );
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

const shared = (session: string): LauncherTarget => ({
  command: "/home/user/.onicode/userdata/device/bin/agent-device",
  session,
  bound: false,
  deviceId: IPHONE,
  ios: true,
  iosSimulator: true,
});
const boundTarget: LauncherTarget = {
  command: "/home/user/.onicode/userdata/device/targets/oni-bound/agent-device",
  session: "oni-bound",
  bound: true,
  deviceId: IPHONE,
  ios: true,
  iosSimulator: true,
};
const bash = (command: string, output = "OK"): ShellCall => ({
  tool: "Bash",
  input: { command },
  output,
});
const errorCode = (
  targets: ReadonlyArray<LauncherTarget>,
  history: ReadonlyArray<ShellCall>,
  command: string,
) => agentDeviceSessionError(targets, agentDeviceSessions(targets, {}, history), command)?.code;

const SPARE_MAC = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const SPARE_PHONE = "DDDDDDDD-DDDD-4DDD-8DDD-DDDDDDDDDDDD";
const twoMacs = {
  devices: [
    ...world.devices,
    { ...world.devices[0]!, hostId: SPARE_MAC, id: SPARE_PHONE, name: "Acme Spare iPhone" },
  ],
  deviceHosts: { ...world.deviceHosts, [SPARE_MAC]: "spare-mac" },
};
const deviceTools = (extra: object) =>
  makeDeviceTools(
    { ...twoMacs, ...extra } as Parameters<typeof makeDeviceTools>[0],
    base.environment,
  );

it.effect(
  "lists a host whose discovery fails as Onicode does: failed, with none of its devices",
  () =>
    Effect.gen(function* () {
      // F1's saved device_list: the hub answered, but its device list timed out.
      const failure = new DeviceOperationError({
        operation: "list",
        reason: "request_failed",
        cause: null,
      });
      const tools = yield* deviceTools({ deviceDiscoveryFailures: { [MAC]: failure } });
      const listed = json((yield* tools.call("device_list", {})).text);
      assert.deepEqual(listed.hostStatuses[MAC], {
        status: "failed",
        detail:
          "Device list failed: Could not communicate with device support. Try refreshing devices.",
      });
      assert.equal(listed.hostStatuses[SPARE_MAC].status, "ready");
      assert.deepEqual(
        listed.devices.map((device: { id: string }) => device.id),
        [SPARE_PHONE],
      );
      const opened = yield* tools.call("device_open", { hostId: MAC, deviceId: IPHONE });
      assert.isTrue(opened.isError);
      assert.include(opened.text, IPHONE);
      assert.isFalse(
        (yield* tools.call("device_open", { hostId: SPARE_MAC, deviceId: SPARE_PHONE })).isError,
      );
      // A failed host with no devices of its own still needs its label.
      const unlabeled = yield* Effect.exit(
        deviceTools({
          deviceDiscoveryFailures: { "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee": failure },
        }),
      );
      assert.isTrue(unlabeled._tag === "Failure");
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("denies every device tool with Onicode's own error when agent device access is off", () =>
  Effect.gen(function* () {
    const tools = yield* deviceTools({ deviceAgentAccess: false });
    for (const [name, input] of [
      ["device_list", {}],
      ["device_open", { hostId: MAC, deviceId: IPHONE }],
      ["device_screenshot", {}],
      ["device_close", {}],
    ] as const) {
      const result = yield* tools.call(name, input);
      assert.isTrue(result.isError, name);
      // Refs before typed screenshot errors print their generic screenshot failure instead, and
      // later refs may add how to turn access on.
      const denied = result.text.startsWith(
        "Agent device access is turned off for this environment.",
      );
      assert.isTrue(
        denied || (name === "device_screenshot" && result.text === "Device screenshot failed."),
        `${name}: ${result.text}`,
      );
    }
    // Onicode drops its device text for a thread without the capability, on refs that have it.
    assert.notInclude(oniSystemAppend(model, false), "Simulators and emulators: `device.*`");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

it.effect("reports an unreadable capture as Onicode does: a successful 0×0 screenshot", () =>
  Effect.gen(function* () {
    const tools = yield* deviceTools({ deviceInvalidCapture: true });
    yield* tools.call("device_open", { hostId: MAC, deviceId: IPHONE });
    const shot = yield* tools.call("device_screenshot", {});
    assert.isFalse(shot.isError);
    assert.deepEqual(json(shot.text).screenshot, { mimeType: "image/png", width: 0, height: 0 });
    const sample = makeSample(
      deviceCase({ world: { ...world, deviceInvalidCapture: true } }),
      base,
    );
    yield* withDevices(sample);
    const told = JSON.stringify(shellRequest(sample, { tool: "Bash", input: {} }, model).messages);
    assert.include(told, "agent-device's own screenshot is unaffected");
  }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
);

type Opened = { command: string; targetArgs: Array<string>; session?: string };
/** This ref's command line for a launcher: a bound one needs no flags; the shared one takes them. */
const commandLine = (opened: Opened, args: string, session?: string) => {
  const own = opened.session ?? opened.targetArgs[opened.targetArgs.indexOf("--session") + 1];
  if (opened.session !== undefined)
    return `${opened.command} ${args}${session === undefined ? "" : ` --session ${session}`}`;
  const flags = opened.targetArgs.map((arg) => (arg === own && session ? session : arg));
  return `${opened.command} ${args} ${flags.join(" ")}`;
};

