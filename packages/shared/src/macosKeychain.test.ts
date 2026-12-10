import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";
import * as TestClock from "effect/testing/TestClock";

import * as HostProcess from "./HostProcess.ts";
import * as MacOsKeychain from "./macosKeychain.ts";

const makeSpawner = (
  handler: (
    command: string,
    args: ReadonlyArray<string>,
  ) => Effect.Effect<{ readonly exitCode: number; readonly stdout: string }>,
) =>
  Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) => {
      if (command._tag !== "StandardCommand") {
        return Effect.die("unexpected command");
      }
      return handler(
        command.command,
        command.args.map((arg) => String(arg)),
      ).pipe(
        Effect.map(({ exitCode, stdout }) =>
          ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(1),
            exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(exitCode)),
            exitStatus: Effect.succeed({
              _tag: "Exited" as const,
              code: ChildProcessSpawner.ExitCode(exitCode),
            }),
            isRunning: Effect.succeed(false),
            kill: () => Effect.void,
            unref: Effect.succeed(Effect.void),
            stdin: undefined as never,
            stdout: Stream.succeed(new TextEncoder().encode(stdout)),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => undefined as never,
            getOutputFd: () => Stream.empty,
          }),
        ),
      );
    }),
  );

describe("MacOsKeychain", () => {
  it("parses unlocked, locked, and unexpected outputs safely", () => {
    expect(MacOsKeychain.parseMacOsKeychainStatus("unlocked\n")).toBe("unlocked");
    expect(MacOsKeychain.parseMacOsKeychainStatus("  locked \n")).toBe("locked");
    expect(MacOsKeychain.parseMacOsKeychainStatus("")).toBe("unavailable");
    expect(MacOsKeychain.parseMacOsKeychainStatus("error")).toBe("unavailable");
  });

  it.effect("returns unlocked without spawning on non-darwin platforms", () => {
    let spawned = 0;
    const layer = MacOsKeychain.layer.pipe(
      Layer.provide(Layer.succeed(HostProcess.Platform, "linux")),
      Layer.provide(
        makeSpawner(() => {
          spawned += 1;
          return Effect.succeed({ exitCode: 0, stdout: "locked\n" });
        }),
      ),
    );
    return Effect.gen(function* () {
      const readStatus = yield* MacOsKeychain.captureDefaultKeychainStatus;
      expect(yield* readStatus).toBe("unlocked");
      expect(spawned).toBe(0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("caches unlocked status for 5s and locked status for 2s on darwin", () => {
    let calls = 0;
    let answer = "locked\n";
    const layer = MacOsKeychain.layer.pipe(
      Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
      Layer.provide(
        makeSpawner((command, args) => {
          calls += 1;
          expect(command).toBe("/usr/bin/osascript");
          expect(args.slice(0, 3)).toEqual(["-l", "JavaScript", "-e"]);
          return Effect.succeed({ exitCode: 0, stdout: answer });
        }),
      ),
    );
    return Effect.gen(function* () {
      const readStatus = yield* MacOsKeychain.captureDefaultKeychainStatus;
      expect(yield* readStatus).toBe("locked");
      expect(yield* readStatus).toBe("locked");
      expect(calls).toBe(1);

      answer = "unlocked\n";
      yield* TestClock.adjust("2 seconds");
      expect(yield* readStatus).toBe("unlocked");
      expect(calls).toBe(2);

      yield* TestClock.adjust("4 seconds");
      expect(yield* readStatus).toBe("unlocked");
      expect(calls).toBe(2);

      yield* TestClock.adjust("1 second");
      answer = "locked\n";
      expect(yield* readStatus).toBe("locked");
      expect(calls).toBe(3);
    }).pipe(Effect.provide(layer));
  });

  it.effect("returns unavailable on non-zero exit without throwing", () => {
    const layer = MacOsKeychain.layer.pipe(
      Layer.provide(Layer.succeed(HostProcess.Platform, "darwin")),
      Layer.provide(makeSpawner(() => Effect.succeed({ exitCode: 1, stdout: "unlocked\n" }))),
    );
    return Effect.gen(function* () {
      const readStatus = yield* MacOsKeychain.captureDefaultKeychainStatus;
      expect(yield* readStatus).toBe("unavailable");
    }).pipe(Effect.provide(layer));
  });
});
