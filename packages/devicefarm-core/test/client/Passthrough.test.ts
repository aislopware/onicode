import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as Passthrough from "../../src/client/Passthrough.ts";

interface FakeInvocation {
  readonly command: string;
  readonly args: Array<string>;
}

const makeFakeSpawner = (
  responses: ReadonlyArray<{
    readonly exitCode: number;
    readonly stdout?: string;
    readonly stderr?: string;
  }>,
) => {
  const recorded: Array<FakeInvocation> = [];
  let idx = 0;
  const layer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((cmd) => {
      if (cmd._tag === "StandardCommand") {
        recorded.push({
          command: cmd.command,
          args: cmd.args.map((a) => (typeof a === "string" ? a : Redacted.value(a))),
        });
      }
      const next = responses[idx] ?? { exitCode: 0, stdout: "", stderr: "" };
      idx += 1;
      const outBytes = new TextEncoder().encode(next.stdout ?? "");
      const errBytes = new TextEncoder().encode(next.stderr ?? "");
      return Effect.succeed(
        ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(100 + idx),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(next.exitCode)),
          exitStatus: Effect.succeed({
            _tag: "Exited",
            code: ChildProcessSpawner.ExitCode(next.exitCode),
          }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          stdin: Sink.drain,
          stdout: outBytes.length > 0 ? Stream.make(outBytes) : Stream.empty,
          stderr: errBytes.length > 0 ? Stream.make(errBytes) : Stream.empty,
          all: outBytes.length > 0 ? Stream.make(outBytes) : Stream.empty,
          getInputFd: () => Sink.drain,
          getOutputFd: () => Stream.empty,
          unref: Effect.succeed(Effect.void),
        }),
      );
    }),
  );
  return { recorded, layer };
};

describe("Passthrough.buildSimctlArgs", () => {
  const udid = "11111111-2222-3333-4444-555555555555";
  const otherUdid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

  it("injects --set and lease UDID after subcommand option prefixes", () => {
    const res = Passthrough.buildSimctlArgs(udid, "/tmp/farm-ios", [
      "launch",
      "--console",
      "--stdout",
      "/tmp/out.log",
      "com.example.app",
    ]);
    expect(Result.isSuccess(res)).toBe(true);
    if (Result.isSuccess(res)) {
      expect(res.success).toStrictEqual([
        "--set",
        "/tmp/farm-ios",
        "launch",
        "--console",
        "--stdout",
        "/tmp/out.log",
        udid,
        "com.example.app",
      ]);
    }

    const dedup = Passthrough.buildSimctlArgs(udid, undefined, ["openurl", udid, "myapp://home"]);
    expect(Result.isSuccess(dedup)).toBe(true);
    if (Result.isSuccess(dedup)) {
      expect(dedup.success).toStrictEqual(["openurl", udid, "myapp://home"]);
    }
  });

  it("blocks destructive subcommands, --set overrides, all/booted, and foreign UDIDs", () => {
    const blockedCases: ReadonlyArray<ReadonlyArray<string>> = [
      ["erase", "all"],
      ["delete", udid],
      ["create", "iPhone"],
      ["list", "devices"],
      ["--set", "/other", "openurl", "https://example.com"],
      ["openurl", "--set=/other", "https://example.com"],
      ["shutdown", "all"],
      ["boot", "booted"],
      ["openurl", "booted", "https://example.com"],
      ["openurl", otherUdid, "https://example.com"],
      ["launch", "--", "com.example.app"],
    ];
    for (const args of blockedCases) {
      const res = Passthrough.buildSimctlArgs(udid, undefined, args);
      expect(Result.isFailure(res), args.join(" ")).toBe(true);
      if (Result.isFailure(res)) {
        expect(res.failure.code).toBe("PASSTHROUGH_BLOCKED");
      }
    }
  });
});

describe("Passthrough.buildAdbArgs", () => {
  it("injects optional -P port and -s serial before allowed subcommands", () => {
    const withPort = Passthrough.buildAdbArgs("emulator-5554", 5038, ["shell", "getprop"]);
    expect(Result.isSuccess(withPort)).toBe(true);
    if (Result.isSuccess(withPort)) {
      expect(withPort.success).toStrictEqual([
        "-P",
        "5038",
        "-s",
        "emulator-5554",
        "shell",
        "getprop",
      ]);
    }

    const emuLoad = Passthrough.buildAdbArgs("emulator-5554", undefined, [
      "emu",
      "avd",
      "snapshot",
      "load",
      "clean",
    ]);
    expect(Result.isSuccess(emuLoad)).toBe(true);
  });

  it("blocks server lifecycle, targeting flags, emu kill, and snapshot mutation verbs", () => {
    const blockedCases: ReadonlyArray<ReadonlyArray<string>> = [
      ["kill-server"],
      ["start-server"],
      ["connect", "10.0.0.1:5555"],
      ["disconnect"],
      ["devices"],
      ["-s", "other", "shell", "id"],
      ["-P5037", "shell", "id"],
      ["--serial=other", "shell", "id"],
      ["emu", "kill"],
      ["emu", "avd", "snapshot", "save", "snap"],
      ["emu", "avd", "snapshot", "delete", "snap"],
      ["emu", "avd", "snapshot", "del", "snap"],
    ];
    for (const args of blockedCases) {
      const res = Passthrough.buildAdbArgs("emulator-5554", 5038, args);
      expect(Result.isFailure(res), args.join(" ")).toBe(true);
      if (Result.isFailure(res)) {
        expect(res.failure.code).toBe("PASSTHROUGH_BLOCKED");
      }
    }
  });
});

describe("Passthrough.buildAdArgs", () => {
  it("injects --session and --state-dir and stops flag scanning after --", () => {
    const ok = Passthrough.buildAdArgs("lease-7", "/tmp/ad-7", [
      "snapshot",
      "--json",
      "--",
      "--udid",
      "literal-arg",
    ]);
    expect(Result.isSuccess(ok)).toBe(true);
    if (Result.isSuccess(ok)) {
      expect(ok.success).toStrictEqual([
        "--session",
        "farm-lease-7",
        "--state-dir",
        "/tmp/ad-7",
        "snapshot",
        "--json",
        "--",
        "--udid",
        "literal-arg",
      ]);
    }
  });

  it("blocks every shared contract subcommand and flag spelling", () => {
    for (const sub of Passthrough.AD_BLOCKED_SUBCOMMANDS) {
      const res = Passthrough.buildAdArgs("l-1", "/tmp/s", [sub]);
      expect(Result.isFailure(res), sub).toBe(true);
    }
    const blockedFlags: ReadonlyArray<ReadonlyArray<string>> = [
      ["--session", "other", "snapshot"],
      ["snapshot", "--UDID=abc"],
      ["snapshot", "--daemon-auth-token=secret"],
      ["snapshot", "--state-dir", "/tmp/other"],
      ["snapshot", "-s", "other"],
      ["snapshot", "-uOTHER"],
      ["--", "snapshot"],
    ];
    for (const args of blockedFlags) {
      const res = Passthrough.buildAdArgs("l-1", "/tmp/s", args);
      expect(Result.isFailure(res), args.join(" ")).toBe(true);
      if (Result.isFailure(res)) {
        expect(res.failure.code).toBe("PASSTHROUGH_BLOCKED");
      }
    }
  });
});

describe("Passthrough ADB bridge connect/disconnect", () => {
  it.effect("ensureAdbConnected fails on refusal text even when exit code is 0", () => {
    const fake = makeFakeSpawner([
      { exitCode: 0, stdout: "connected to 100.64.0.9:15001\n" },
      { exitCode: 0, stdout: "cannot connect to 100.64.0.9:15002: Connection refused\n" },
      { exitCode: 0, stdout: "disconnected 100.64.0.9:15001\n" },
    ]);
    return Effect.gen(function* () {
      yield* Passthrough.ensureAdbConnected("100.64.0.9:15001");
      const failed = yield* Passthrough.ensureAdbConnected("100.64.0.9:15002").pipe(Effect.result);
      expect(Result.isFailure(failed)).toBe(true);

      yield* Passthrough.disconnectAdb("emulator-5554");
      yield* Passthrough.disconnectAdb("100.64.0.9:15001");
      expect(fake.recorded).toStrictEqual([
        { command: "adb", args: ["connect", "100.64.0.9:15001"] },
        { command: "adb", args: ["connect", "100.64.0.9:15002"] },
        { command: "adb", args: ["disconnect", "100.64.0.9:15001"] },
      ]);
    }).pipe(Effect.provide(fake.layer));
  });
});
