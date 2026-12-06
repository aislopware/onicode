import { assert, it } from "@effect/vitest";
import type { ResolvedMcpServer } from "@onicode/contracts";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";

import { resolveEnvironmentReferences, withLoginShellMemo } from "./mcpEnvironmentReferences.ts";

const server = (name: string, token: string): ResolvedMcpServer => ({
  name,
  transport: {
    type: "http",
    url: "https://mcp.example.test/mcp",
    headers: [{ name: "Authorization", value: `Bearer \${${token}}`, sensitive: true }],
  },
});

/** A login shell that prints nothing: every variable it is asked for stays unset. */
const countingShell = () => {
  const spawns = { count: 0 };
  const spawner = ChildProcessSpawner.make(() =>
    Effect.sync(() => {
      spawns.count += 1;
      const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(0));
      return ChildProcessSpawner.makeHandle({
        pid: ChildProcessSpawner.ProcessId(1),
        exitCode,
        exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited" as const, code })),
        isRunning: Effect.succeed(false),
        kill: () => Effect.void,
        unref: Effect.succeed(Effect.void),
        stdin: Sink.drain,
        stdout: Stream.empty,
        stderr: Stream.empty,
        all: Stream.empty,
        getInputFd: () => Sink.drain,
        getOutputFd: () => Stream.empty,
      });
    }),
  );
  return { spawns, spawner: Option.some(spawner) };
};

it.effect("one pass reads each variable from the login shell once, across threads", () =>
  Effect.gen(function* () {
    const { spawns, spawner } = countingShell();
    const resolveBoth = Effect.gen(function* () {
      const first = yield* resolveEnvironmentReferences([server("a", "TOKEN_A")], spawner);
      const second = yield* resolveEnvironmentReferences([server("b", "TOKEN_A")], spawner);
      return [first, second];
    });

    yield* withLoginShellMemo(resolveBoth);
    assert.equal(spawns.count, 1);
    // Outside a pass every read starts a shell, so a rotated token counts.
    const [first] = yield* resolveBoth;
    assert.equal(spawns.count, 3);
    assert.deepEqual(first?.leftOut, [{ name: "a", missingVariables: ["TOKEN_A"] }]);
  }).pipe(
    Effect.provideService(HostProcess.Platform, "linux"),
    Effect.provideService(HostProcess.Environment, { SHELL: "/bin/bash" }),
  ),
);
