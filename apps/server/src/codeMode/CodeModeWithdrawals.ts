import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import { codeModeRoots } from "./codeModePaths.ts";

export interface WithdrawalKey {
  readonly driver: "antigravity";
  readonly version: string;
}

/**
 * agy versions whose `run_code` approval requests Onicode stopped recognising. A new version is
 * tried again; turning code mode off in Labs clears the list.
 */
export class CodeModeWithdrawals extends Context.Service<
  CodeModeWithdrawals,
  {
    readonly withdraw: (input: WithdrawalKey & { readonly reason: string }) => Effect.Effect<void>;
    readonly isWithdrawn: (input: WithdrawalKey) => Effect.Effect<boolean>;
    readonly clear: () => Effect.Effect<void>;
  }
>()("onicode/codeMode/CodeModeWithdrawals") {}

const WithdrawnFile = Schema.Struct({
  antigravity: Schema.optional(Schema.Array(Schema.String)),
});
const WithdrawnJson = Schema.fromJsonString(WithdrawnFile);
const decodeFile = Schema.decodeUnknownEffect(WithdrawnJson);
const encodeFile = Schema.encodeEffect(WithdrawnJson);

const make = Effect.gen(function* () {
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const settings = yield* ServerSettingsService;
  const file = codeModeRoots(config.stateDir).withdrawals;

  const loaded = yield* fs.readFileString(file).pipe(
    Effect.flatMap(decodeFile),
    Effect.map((parsed) => parsed.antigravity ?? []),
    Effect.orElseSucceed((): ReadonlyArray<string> => []),
  );
  const withdrawn = new Set<string>(loaded);
  // Reads wait for a write in progress, so a cleared version reads cleared once the file says so.
  const lock = yield* Semaphore.make(1);

  const save = Effect.gen(function* () {
    const temp = `${file}.${process.pid}.tmp`;
    yield* fs.makeDirectory(config.stateDir, { recursive: true });
    yield* fs.writeFileString(temp, yield* encodeFile({ antigravity: [...withdrawn].toSorted() }));
    yield* fs.rename(temp, file);
  }).pipe(
    Effect.catch((error) =>
      Effect.logWarning("code mode withdrawals could not be saved", { error: String(error) }),
    ),
  );

  const clear = Effect.fn("CodeModeWithdrawals.clear")(function* () {
    yield* lock.withPermits(1)(
      Effect.suspend(() => {
        if (withdrawn.size === 0) return Effect.void;
        withdrawn.clear();
        return save;
      }),
    );
  });

  const changes = yield* settings.subscribeChanges;
  yield* changes.pipe(
    Stream.filter((next) => !next.codeMode),
    Stream.runForEach(() => clear()),
    Effect.forkScoped({ startImmediately: true }),
  );

  return CodeModeWithdrawals.of({
    withdraw: Effect.fn("CodeModeWithdrawals.withdraw")(function* (input) {
      yield* Effect.logError("code mode withdrawn for a provider version", input);
      yield* lock.withPermits(1)(
        Effect.suspend(() => {
          if (withdrawn.has(input.version)) return Effect.void;
          withdrawn.add(input.version);
          return save;
        }),
      );
    }),
    isWithdrawn: Effect.fn("CodeModeWithdrawals.isWithdrawn")(function* (input: WithdrawalKey) {
      return yield* lock.withPermits(1)(Effect.sync(() => withdrawn.has(input.version)));
    }),
    clear,
  });
});

export const layer = Layer.effect(CodeModeWithdrawals, make);
