// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synchronous mock spawner reads the temp password file inline before cleanup.
import * as NodeFS from "node:fs";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@onicode/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { ChildProcessSpawner } from "effect/process";

import {
  assertSecureBitwardenUnlockTransport,
  bitwardenAppDataDir,
  makeBitwardenDriver,
} from "./driver.ts";

const encoder = new TextEncoder();
const ITEM_A = "11111111-2222-4333-8444-555555555555";
const ITEM_B = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

interface RecordedInvocation {
  readonly args: ReadonlyArray<string>;
  readonly env: Readonly<Record<string, string | undefined>>;
}

interface BwResult {
  readonly stdout?: string;
  readonly stderr?: string;
  readonly code?: number;
  readonly missingBinary?: boolean;
  readonly gate?: Effect.Effect<void>;
}

function unwrapEnv(
  raw: Readonly<Record<string, string | Redacted.Redacted<string> | undefined>> | undefined,
): Record<string, string | undefined> {
  if (raw === undefined) return {};
  return Object.fromEntries(
    Object.entries(raw).map(([key, value]) => [
      key,
      Redacted.isRedacted(value) ? Redacted.value(value) : value,
    ]),
  );
}

function fakeBw(answer: (invocation: RecordedInvocation) => BwResult) {
  const invocations: Array<RecordedInvocation> = [];
  const layer = Layer.mergeAll(
    NodeServices.layer,
    NodeCrypto.layer,
    Layer.succeed(
      ChildProcessSpawner.ChildProcessSpawner,
      ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          const standard = command as unknown as {
            readonly args: ReadonlyArray<string>;
            readonly options: {
              readonly env?: Record<string, string | Redacted.Redacted<string> | undefined>;
            };
          };
          const record: RecordedInvocation = {
            args: standard.args,
            env: unwrapEnv(standard.options.env),
          };
          invocations.push(record);
          const result = answer(record);
          if (result.gate !== undefined) yield* result.gate;
          if (result.missingBinary) {
            return yield* PlatformError.systemError({
              _tag: "NotFound",
              module: "ChildProcess",
              method: "spawn",
              pathOrDescriptor: "bw",
            });
          }
          const exitCode = Effect.succeed(ChildProcessSpawner.ExitCode(result.code ?? 0));
          return ChildProcessSpawner.makeHandle({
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
          });
        }),
      ),
    ),
  );
  return { layer, invocations };
}

describe("Bitwarden driver", () => {
  it.effect(
    "authenticates via --apikey in isolated appdata, unlocks via 0600 --passwordfile (no password in env), reads individual items, and locks",
    () => {
      let synced = 0;
      let observedPasswordFile: string | undefined;
      const bw = fakeBw(({ args, env }) => {
        if (args[0] === "config" && args[1] === "server") return { stdout: "Saved setting." };
        if (args[0] === "login" && args[1] === "--apikey") {
          return env.BW_CLIENTID === "user.client-id" && env.BW_CLIENTSECRET === "client-secret"
            ? { stdout: "Logged in." }
            : { code: 1, stderr: "Invalid API key." };
        }
        if (args[0] === "unlock" && args[1] === "--passwordfile" && typeof args[2] === "string") {
          observedPasswordFile = args[2];
          const passwordFromFile = NodeFS.readFileSync(args[2], "utf8");
          return passwordFromFile === "correct-horse-battery-staple"
            ? { stdout: "session-token-xyz\n" }
            : { code: 1, stderr: "Invalid master password." };
        }
        if (args[0] === "sync") {
          synced += 1;
          return env.BW_SESSION === "session-token-xyz"
            ? { stdout: "Syncing complete." }
            : { code: 1, stderr: "Vault is locked." };
        }
        if (args[0] === "status") {
          return {
            stdout: JSON.stringify({
              status: env.BW_SESSION === "session-token-xyz" ? "unlocked" : "locked",
              userEmail: "dev@example.test",
              serverUrl: "https://vault.example.test",
            }),
          };
        }
        if (args[0] === "get" && args[1] === "item" && args[2] === ITEM_A) {
          if (env.BW_SESSION !== "session-token-xyz")
            return { code: 1, stderr: "Vault is locked." };
          return {
            stdout: JSON.stringify({
              id: ITEM_A,
              name: "OpenAI",
              notes: "note-secret",
              login: { username: "api-user", password: "sk-live-password" },
              fields: [{ name: "Org ID", value: "org-123" }],
            }),
          };
        }
        if (args[0] === "lock") return { stdout: "Your vault is locked." };
        return { code: 1, stderr: "Not found." };
      });

      const driver = makeBitwardenDriver();
      const config = { account: "dev@example.test", serverUrl: "https://vault.example.test" };

      return Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const appDataDir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-bw-driver-" });
        const ctx = { providerId: "corp-bw", appDataDir };
        const expectedIsolatedDir = yield* bitwardenAppDataDir(appDataDir, ctx.providerId);

        // Locked read returns undefined immediately without invoking `bw`.
        assert.deepStrictEqual(yield* driver.read(config, [`bw://${ITEM_A}/password`], ctx), [
          undefined,
        ]);
        assert.strictEqual(bw.invocations.length, 0);

        yield* driver.authenticate!(
          config,
          { clientId: "user.client-id", clientSecret: "client-secret" },
          ctx,
        );
        assert.deepStrictEqual(
          bw.invocations.map((call) => call.args),
          [
            ["config", "server", "https://vault.example.test"],
            ["login", "--apikey"],
          ],
        );
        // API credentials appear only in the login invocation's env, never in argv.
        assert.isFalse(JSON.stringify(bw.invocations[1]?.args).includes("client-secret"));
        assert.strictEqual(bw.invocations[0]?.env.BITWARDENCLI_APPDATA_DIR, expectedIsolatedDir);
        assert.isUndefined(bw.invocations[0]?.env.BW_SESSION);

        if ((yield* HostProcess.Platform) !== "win32") {
          assert.strictEqual((yield* fs.stat(expectedIsolatedDir)).mode & 0o777, 0o700);
        }

        yield* driver.unlock!(config, "correct-horse-battery-staple", ctx);
        const unlockCall = bw.invocations[2]!;
        assert.strictEqual(unlockCall.args[0], "unlock");
        assert.strictEqual(unlockCall.args[1], "--passwordfile");
        assert.strictEqual(unlockCall.args[3], "--raw");
        assert.isUndefined(unlockCall.env.ONICODE_BW_PASSWORD);
        assert.isUndefined(unlockCall.env.BW_PASSWORD);
        assert.isFalse(JSON.stringify(unlockCall.args).includes("correct-horse-battery-staple"));
        assert.isDefined(observedPasswordFile);
        // Temp password file is zeroed and removed immediately after unlock.
        assert.isFalse(yield* fs.exists(observedPasswordFile!));
        assert.strictEqual(synced, 1);

        assert.deepStrictEqual(yield* driver.status!(config, ctx), {
          state: "ready",
          account: "dev@example.test",
          serverUrl: "https://vault.example.test",
        });

        // Deduplicates multiple selectors against one item UUID via `bw get item`, never `bw list items`.
        const values = yield* driver.read(
          config,
          [
            `bw://${ITEM_A}/password`,
            `bw://${ITEM_A}/username`,
            `bw://${ITEM_A}/notes`,
            `bw://${ITEM_A}/field:Org ID`,
          ],
          ctx,
        );
        assert.deepStrictEqual(values, ["sk-live-password", "api-user", "note-secret", "org-123"]);
        const getCalls = bw.invocations.filter((call) => call.args[0] === "get");
        assert.strictEqual(getCalls.length, 1);
        assert.deepStrictEqual(getCalls[0]?.args, ["get", "item", ITEM_A]);
        assert.isFalse(bw.invocations.some((call) => call.args[0] === "list"));

        yield* driver.lock!(config, ctx);
        assert.strictEqual((yield* driver.status!(config, ctx)).state, "locked");
        assert.deepStrictEqual(yield* driver.read(config, [`bw://${ITEM_A}/password`], ctx), [
          undefined,
        ]);
      }).pipe(Effect.provide(bw.layer));
    },
  );

  it.effect("throttles bw sync to 60s on cache-miss retries", () => {
    let syncCount = 0;
    const bw = fakeBw(({ args }) => {
      if (args[0] === "unlock") return { stdout: "sess-1" };
      if (args[0] === "sync") {
        syncCount += 1;
        return { stdout: "synced" };
      }
      if (args[0] === "get" && args[2] === ITEM_B) {
        return syncCount >= 2
          ? { stdout: JSON.stringify({ id: ITEM_B, login: { password: "rotated-after-sync" } }) }
          : { code: 1, stderr: "Not found." };
      }
      return { code: 1, stderr: "Not found." };
    });

    const driver = makeBitwardenDriver();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const appDataDir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-bw-sync-" });
      const ctx = { providerId: "sync-test", appDataDir };

      yield* driver.unlock!({}, "pw", ctx);
      assert.strictEqual(syncCount, 1);

      // Within 60s of unlock sync, a missing item does not re-run `bw sync`.
      assert.deepStrictEqual(yield* driver.read({}, [`bw://${ITEM_B}/password`], ctx), [undefined]);
      assert.strictEqual(syncCount, 1);

      // After 60s, a miss triggers one sync and retries `bw get item`.
      yield* TestClock.adjust("61 seconds");
      assert.deepStrictEqual(yield* driver.read({}, [`bw://${ITEM_B}/password`], ctx), [
        "rotated-after-sync",
      ]);
      assert.strictEqual(syncCount, 2);
    }).pipe(Effect.provide(bw.layer));
  });

  it.effect("searchItems discards secrets immediately and filters in TypeScript", () => {
    const bw = fakeBw(({ args }) => {
      if (args[0] === "unlock") return { stdout: "sess-search" };
      if (args[0] === "sync") return { stdout: "synced" };
      if (args[0] === "list" && args[1] === "items") {
        return {
          stdout: JSON.stringify([
            {
              id: ITEM_A,
              name: "Production API",
              notes: "TOP-SECRET-NOTE",
              login: { username: "bot@example.test", password: "TOP-SECRET-PASSWORD" },
              fields: [{ name: "API Token", value: "TOP-SECRET-FIELD" }],
            },
            {
              id: ITEM_B,
              name: "Personal Notes",
              notes: "ANOTHER-SECRET",
            },
          ]),
        };
      }
      return { code: 1, stderr: "unexpected" };
    });

    const driver = makeBitwardenDriver();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const appDataDir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-bw-search-" });
      const ctx = { providerId: "search-test", appDataDir };

      yield* driver.unlock!({}, "pw", ctx);
      const found = yield* driver.searchItems!({}, "production", ctx);
      assert.deepStrictEqual(found, [
        {
          id: ITEM_A,
          name: "Production API",
          username: "bot@example.test",
          fields: ["password", "username", "notes", "field:API Token"],
        },
      ]);
      assert.notInclude(JSON.stringify(found), "TOP-SECRET");

      // Shell/flag metacharacters never reach CLI args.
      assert.deepStrictEqual(yield* driver.searchItems!({}, "--search=evil & calc", ctx), []);
      const listCalls = bw.invocations.filter((call) => call.args[0] === "list");
      assert.deepStrictEqual(
        listCalls.map((call) => call.args),
        [
          ["list", "items"],
          ["list", "items"],
        ],
      );
    }).pipe(Effect.provide(bw.layer));
  });

  it.effect("serializes concurrent CLI invocations per providerId via semaphore", () => {
    const firstEntered = Deferred.makeUnsafe<void>();
    const releaseFirst = Deferred.makeUnsafe<void>();
    let inFlight = 0;
    let maxConcurrent = 0;
    let getCalls = 0;

    const bw = fakeBw(({ args }) => {
      if (args[0] === "unlock") return { stdout: "sess-serial" };
      if (args[0] === "sync") return { stdout: "synced" };
      if (args[0] === "get") {
        getCalls += 1;
        const isFirst = getCalls === 1;
        return {
          stdout: JSON.stringify({ id: args[2], login: { password: `pw-${args[2]}` } }),
          gate: Effect.gen(function* () {
            inFlight += 1;
            maxConcurrent = Math.max(maxConcurrent, inFlight);
            if (isFirst) {
              yield* Deferred.succeed(firstEntered, undefined);
              yield* Deferred.await(releaseFirst);
            }
            inFlight -= 1;
          }),
        };
      }
      return { code: 1, stderr: "unexpected" };
    });

    const driver = makeBitwardenDriver();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const appDataDir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-bw-serial-" });
      const ctx = { providerId: "serial-test", appDataDir };

      yield* driver.unlock!({}, "pw", ctx);
      const first = yield* driver.read({}, [`bw://${ITEM_A}/password`], ctx).pipe(Effect.forkChild);
      yield* Deferred.await(firstEntered);
      const second = yield* driver
        .read({}, [`bw://${ITEM_B}/password`], ctx)
        .pipe(Effect.forkChild);
      yield* Deferred.succeed(releaseFirst, undefined);

      assert.deepStrictEqual(yield* Fiber.join(first), [`pw-${ITEM_A}`]);
      assert.deepStrictEqual(yield* Fiber.join(second), [`pw-${ITEM_B}`]);
      assert.strictEqual(maxConcurrent, 1);
    }).pipe(Effect.provide(bw.layer));
  });

  it.effect(
    "refuses plaintext LAN transport for Bitwarden unlock and allows loopback/TLS/Tailscale",
    () =>
      Effect.gen(function* () {
        const refused = yield* assertSecureBitwardenUnlockTransport({
          isLoopback: false,
          isTls: false,
          isTailscale: false,
          providerId: "corp-bw",
        }).pipe(Effect.flip);
        assert.strictEqual(refused.reason, "insecure_transport");
        assert.strictEqual(refused.operation, "unlock");

        const refusedAuth = yield* assertSecureBitwardenUnlockTransport({
          isLoopback: false,
          isTls: false,
          isTailscale: false,
          providerId: "corp-bw",
          operation: "authenticate",
        }).pipe(Effect.flip);
        assert.strictEqual(refusedAuth.reason, "insecure_transport");
        assert.strictEqual(refusedAuth.operation, "authenticate");

        yield* assertSecureBitwardenUnlockTransport({
          isLoopback: true,
          isTls: false,
          isTailscale: false,
        });
        yield* assertSecureBitwardenUnlockTransport({
          isLoopback: false,
          isTls: true,
          isTailscale: false,
        });
        yield* assertSecureBitwardenUnlockTransport({
          isLoopback: false,
          isTls: false,
          isTailscale: true,
        });
      }),
  );

  it.effect("auto-locks and clears session after idle TTL expires", () => {
    let lockCalls = 0;
    const bw = fakeBw(({ args, env }) => {
      if (args[0] === "unlock") return { stdout: "sess-ttl" };
      if (args[0] === "sync") return { stdout: "synced" };
      if (args[0] === "lock") {
        lockCalls += 1;
        return { stdout: "locked" };
      }
      if (args[0] === "status") {
        return {
          stdout: JSON.stringify({
            status: env.BW_SESSION === "sess-ttl" ? "unlocked" : "locked",
          }),
        };
      }
      if (args[0] === "get" && args[2] === ITEM_A) {
        return env.BW_SESSION === "sess-ttl"
          ? { stdout: JSON.stringify({ id: ITEM_A, login: { password: "pw-ttl" } }) }
          : { code: 1, stderr: "Vault is locked." };
      }
      return { code: 1, stderr: "unexpected" };
    });

    const driver = makeBitwardenDriver({ sessionIdleTtlMs: 60_000 });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const appDataDir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-bw-ttl-" });
      const ctx = { providerId: "ttl-test", appDataDir };

      yield* driver.unlock!({}, "pw", ctx);
      assert.deepStrictEqual(yield* driver.read({}, [`bw://${ITEM_A}/password`], ctx), ["pw-ttl"]);

      yield* TestClock.adjust("61 seconds");
      assert.deepStrictEqual(yield* driver.read({}, [`bw://${ITEM_A}/password`], ctx), [undefined]);
      assert.strictEqual(lockCalls, 1);
      assert.strictEqual((yield* driver.status!({}, ctx)).state, "locked");
    }).pipe(Effect.provide(bw.layer));
  });

  it.effect("reports cli_missing when bw binary is absent", () => {
    const bw = fakeBw(() => ({ missingBinary: true }));
    const driver = makeBitwardenDriver();
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const appDataDir = yield* fs.makeTempDirectoryScoped({ prefix: "oni-bw-missing-" });
      const status = yield* driver.status!({}, { providerId: "missing", appDataDir });
      assert.strictEqual(status.state, "cli_missing");
    }).pipe(Effect.provide(bw.layer));
  });
});
