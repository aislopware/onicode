import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { DEFAULT_SERVER_SETTINGS, type ServerSettings } from "@onicode/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { codeModeRoots } from "./codeModePaths.ts";
import * as CodeModeWithdrawals from "./CodeModeWithdrawals.ts";

/** Settings whose change stream replays `changes` as the layer subscribes. */
const settingsWith = (changes: ReadonlyArray<Partial<ServerSettings>>) =>
  Layer.effect(
    ServerSettingsService,
    Effect.gen(function* () {
      const base = yield* ServerSettingsService;
      return ServerSettingsService.of({
        ...base,
        subscribeChanges: Effect.succeed(
          Stream.fromIterable(changes.map((change) => ({ ...DEFAULT_SERVER_SETTINGS, ...change }))),
        ),
      });
    }),
  ).pipe(Layer.provide(ServerSettingsService.layerTest()));

const withdrawals = (changes: ReadonlyArray<Partial<ServerSettings>>) =>
  CodeModeWithdrawals.layer.pipe(Layer.provide(settingsWith(changes)));

const key = (version: string) => ({ driver: "antigravity" as const, version });

const config = ServerConfig.layerTest(process.cwd(), { prefix: "code-mode-withdrawals" }).pipe(
  Layer.provideMerge(NodeServices.layer),
);

describe("CodeModeWithdrawals", () => {
  it.effect(
    "persists a withdrawal that a fresh layer reads back; another version is not withdrawn",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        yield* Effect.gen(function* () {
          const store = yield* CodeModeWithdrawals.CodeModeWithdrawals;
          yield* store.withdraw({ ...key("1.2.0"), reason: "test" });
        }).pipe(Effect.provide(withdrawals([])));
        assert.include(yield* fs.readFileString(codeModeRoots(stateDir).withdrawals), "1.2.0");
        const fresh = yield* CodeModeWithdrawals.CodeModeWithdrawals.pipe(
          Effect.provide(withdrawals([])),
        );
        assert.isTrue(yield* fresh.isWithdrawn(key("1.2.0")));
        assert.isFalse(yield* fresh.isWithdrawn(key("1.3.0")));
      }).pipe(Effect.provide(config)),
  );

  it.effect(
    "turning code mode off clears every withdrawal; a change that keeps it on keeps them",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const { stateDir } = yield* ServerConfig.ServerConfig;
        yield* CodeModeWithdrawals.CodeModeWithdrawals.pipe(
          Effect.flatMap((store) => store.withdraw({ ...key("1.2.0"), reason: "test" })),
          Effect.provide(withdrawals([])),
        );
        yield* CodeModeWithdrawals.CodeModeWithdrawals.pipe(
          Effect.flatMap((kept) => kept.isWithdrawn(key("1.2.0"))),
          Effect.map((withdrawn) => assert.isTrue(withdrawn)),
          Effect.provide(withdrawals([{ codeMode: true }])),
        );
        yield* Effect.gen(function* () {
          const cleared = yield* CodeModeWithdrawals.CodeModeWithdrawals;
          assert.isFalse(yield* cleared.isWithdrawn(key("1.2.0")));
          assert.notInclude(yield* fs.readFileString(codeModeRoots(stateDir).withdrawals), "1.2.0");
        }).pipe(Effect.provide(withdrawals([{ codeMode: false }])));
      }).pipe(Effect.provide(config)),
  );
});
