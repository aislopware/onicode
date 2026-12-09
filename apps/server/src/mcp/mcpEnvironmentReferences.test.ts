import { assert, it } from "@effect/vitest";
import { type ResolvedMcpServer, SecretProviderId } from "@onicode/contracts";
import * as SecretResolver from "@onicode/secret-provider-core/server/SecretResolver";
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

it.effect("resolves MCP SecretReferences through SecretResolver even with no ${ENV} vars", () =>
  Effect.gen(function* () {
    const provider = SecretProviderId.make("corp_bw");
    const secretServer: ResolvedMcpServer = {
      name: "linear",
      transport: {
        type: "http",
        url: "https://mcp.linear.app/mcp",
        headers: [
          {
            name: "Authorization",
            value: "",
            sensitive: true,
            secret: { provider, reference: "bw://linear/token" },
          },
        ],
      },
    };
    const resolver = SecretResolver.SecretResolver.of({
      read: (references) =>
        Effect.succeed(
          references.map((r) =>
            r.reference === "bw://linear/token" ? "Bearer live-tok" : undefined,
          ),
        ),
      invalidate: () => Effect.void,
      label: () => Effect.succeed("Bitwarden"),
    });

    const result = yield* resolveEnvironmentReferences([secretServer], Option.none()).pipe(
      Effect.provideService(SecretResolver.SecretResolver, resolver),
    );
    assert.deepEqual(result.leftOut, []);
    const resolvedTransport = result.servers[0]?.transport;
    assert.equal(resolvedTransport?.type, "http");
    if (resolvedTransport?.type === "http") {
      assert.equal(resolvedTransport.headers[0]?.value, "Bearer live-tok");
    }
  }),
);
