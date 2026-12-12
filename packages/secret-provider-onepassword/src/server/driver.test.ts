// oxlint-disable effecttsgo/node-builtin-import -- the fake `op` reads the template the driver wrote.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeFileSystem from "@effect/platform-node/NodeFileSystem";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";
import * as NodeFS from "node:fs";

import { OnePasswordAccount } from "../shared/definition.ts";
import { driver } from "./driver.ts";

const encoder = new TextEncoder();
const account = OnePasswordAccount.make("my.1password.com");
const ctx = { providerId: "personal", appDataDir: "/tmp/oni-secrets" } as const;

type OpResult = {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
  readonly hang?: boolean;
  readonly delay?: Duration.Input;
  readonly missingBinary?: boolean;
};

function fakeOp(answer: (args: ReadonlyArray<string>) => OpResult) {
  const invocations: Array<ReadonlyArray<string>> = [];
  const spawned = Deferred.makeUnsafe<void>();
  const layer = Layer.mergeAll(
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.suspend(() => {
          const { args } = command as unknown as { readonly args: ReadonlyArray<string> };
          invocations.push(args);
          Deferred.doneUnsafe(spawned, Effect.void);
          const result = answer(args);
          if (result.missingBinary) {
            return Effect.fail(
              PlatformError.systemError({
                _tag: "NotFound",
                module: "ChildProcess",
                method: "spawn",
                pathOrDescriptor: "op",
              }),
            );
          }
          const exitCode = result.hang
            ? Effect.never
            : Effect.sleep(result.delay ?? 0).pipe(
                Effect.as(ChildProcessSpawner.ExitCode(result.code ?? 0)),
              );
          return Effect.succeed(
            ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(1),
              exitCode,
              exitStatus: Effect.map(exitCode, (code) => ({ _tag: "Exited", code })),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              unref: Effect.succeed(Effect.void),
              stdin: Sink.drain,
              stdout: Stream.make(encoder.encode(result.stdout ?? "")),
              stderr: Stream.make(encoder.encode(result.stderr ?? "")),
              all: Stream.empty,
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
            }),
          );
        }),
      ),
    ),
    NodeFileSystem.layer,
    NodeCrypto.layer,
  );
  return { layer, invocations, spawned };
}

// Answers `op inject` by substituting each `{{ reference }}` in the template file it was handed.
const injectFrom =
  (secrets: Readonly<Record<string, string>>) =>
  (args: ReadonlyArray<string>): OpResult => {
    const template = NodeFS.readFileSync(args[args.indexOf("-i") + 1]!, "utf8");
    return { stdout: template.replace(/\{\{ (\S+) \}\}/g, (_, reference) => secrets[reference]!) };
  };

describe("1Password driver", () => {
  it.effect("reads one reference from the account", () => {
    const op = fakeOp(() => ({ stdout: "sk-live" }));
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* driver.read({ account }, ["op://Private/OpenAI/credential"]), [
        "sk-live",
      ]);
      assert.deepStrictEqual(op.invocations, [
        [
          "--cache=false",
          "read",
          "--account=my.1password.com",
          "--no-newline",
          "op://Private/OpenAI/credential",
        ],
      ]);
    }).pipe(Effect.provide(op.layer));
  });

  it.effect("reads a failed reference as undefined", () => {
    const op = fakeOp(() => ({ code: 1, stderr: "[ERROR] account is locked" }));
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* driver.read({ account }, ["op://Private/OpenAI/credential"]), [
        undefined,
      ]);
    }).pipe(Effect.provide(op.layer));
  });

  it.effect("reads every reference in a single call", () => {
    const op = fakeOp(
      injectFrom({
        "op://Private/OpenAI/credential": "sk-a",
        "op://Private/Anthropic/key": " sk-b\n",
      }),
    );
    return Effect.gen(function* () {
      const values = yield* driver.read({ account }, [
        "op://Private/OpenAI/credential",
        "op://Private/Anthropic/key",
      ]);

      assert.deepStrictEqual(values, ["sk-a", " sk-b\n"]);
      assert.strictEqual(op.invocations.length, 1);
      assert.deepStrictEqual(op.invocations[0]?.slice(0, 3), [
        "--cache=false",
        "inject",
        "--account=my.1password.com",
      ]);
    }).pipe(Effect.provide(op.layer));
  });

  it.effect("falls back to one read at a time when the batch fails", () => {
    const op = fakeOp((args) =>
      args.includes("inject")
        ? { code: 1, stderr: '[ERROR] could not resolve "op://Private/Gone/key"' }
        : args.at(-1) === "op://Private/Gone/key"
          ? { code: 1, stderr: "[ERROR] item not found" }
          : { stdout: "sk-a" },
    );
    return Effect.gen(function* () {
      const values = yield* driver.read({ account }, [
        "op://Private/OpenAI/credential",
        "op://Private/Gone/key",
      ]);

      assert.deepStrictEqual(values, ["sk-a", undefined]);
      assert.strictEqual(op.invocations.length, 3);
    }).pipe(Effect.provide(op.layer));
  });

  it.effect("does not read one at a time after the batch times out", () => {
    const op = fakeOp(() => ({ hang: true }));
    return Effect.gen(function* () {
      const reading = yield* driver
        .read({ account }, ["op://Private/OpenAI/credential", "op://Private/Anthropic/key"])
        .pipe(Effect.forkChild);
      yield* Deferred.await(op.spawned);
      yield* TestClock.adjust("1 minute");

      assert.deepStrictEqual(yield* Fiber.join(reading), [undefined, undefined]);
      assert.strictEqual(op.invocations.length, 1);
    }).pipe(Effect.provide(op.layer));
  });

  it.effect("reports ready, locked, unauthenticated, and cli_missing statuses", () =>
    Effect.gen(function* () {
      const ready = fakeOp(() => ({
        stdout: JSON.stringify({ url: "https://my.1password.com", email: "dev@example.test" }),
      }));
      assert.deepStrictEqual(
        yield* driver.status!({ account }, ctx).pipe(Effect.provide(ready.layer)),
        {
          state: "ready",
          account: "dev@example.test",
          serverUrl: "https://my.1password.com",
        },
      );

      const locked = fakeOp(() => ({ code: 1, stderr: "[ERROR] biometric unlock canceled" }));
      assert.strictEqual(
        (yield* driver.status!({ account }, ctx).pipe(Effect.provide(locked.layer))).state,
        "locked",
      );

      const unauth = fakeOp(() => ({ code: 1, stderr: "[ERROR] account is not signed in" }));
      assert.strictEqual(
        (yield* driver.status!({ account }, ctx).pipe(Effect.provide(unauth.layer))).state,
        "unauthenticated",
      );

      const missing = fakeOp(() => ({ missingBinary: true }));
      assert.strictEqual(
        (yield* driver.status!({ account }, ctx).pipe(Effect.provide(missing.layer))).state,
        "cli_missing",
      );
    }),
  );

  it.effect("searches items in TypeScript without ever passing query into CLI flags", () => {
    const op = fakeOp(() => ({
      stdout: JSON.stringify([
        {
          id: "item-openai",
          title: "OpenAI Production",
          category: "API_CREDENTIAL",
          vault: { id: "v1", name: "Engineering" },
        },
        {
          id: "item-github",
          title: "GitHub Token",
          category: "LOGIN",
          additional_information: "octocat@example.test",
          vault: { id: "v2", name: "Personal" },
        },
      ]),
    }));
    return Effect.gen(function* () {
      const results = yield* driver.searchItems!({ account }, "openai", ctx);
      assert.deepStrictEqual(results, [
        { id: "item-openai", name: "OpenAI Production", fields: ["credential"] },
      ]);
      // Flag-like queries never appear in spawned argv.
      const injected = yield* driver.searchItems!({ account }, "--vault=evil && rm -rf /", ctx);
      assert.deepStrictEqual(injected, []);
      for (const argv of op.invocations) {
        assert.deepStrictEqual(argv, [
          "--cache=false",
          "item",
          "list",
          "--account=my.1password.com",
          "--format=json",
        ]);
      }
    }).pipe(Effect.provide(op.layer));
  });
});
