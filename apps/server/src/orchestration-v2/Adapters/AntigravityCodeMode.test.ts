import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as CodeModeWithdrawals from "../../codeMode/CodeModeWithdrawals.ts";
import * as ServerConfig from "../../config.ts";
import { ServerSettingsService } from "../../serverSettings.ts";
import { antigravitySupportsCodeMode } from "./AntigravityCodeMode.ts";

const layer = CodeModeWithdrawals.layer.pipe(
  Layer.provide(ServerSettingsService.layerTest()),
  Layer.provideMerge(
    ServerConfig.layerTest(process.cwd(), { prefix: "agy-code-mode" }).pipe(
      Layer.provideMerge(NodeServices.layer),
    ),
  ),
);

describe("antigravitySupportsCodeMode", () => {
  it.effect("needs the plugin route, and a withdrawal turns it off for that version only", () =>
    Effect.gen(function* () {
      const withdrawals = yield* CodeModeWithdrawals.CodeModeWithdrawals;
      const supported = (delivery: "plugin" | "session", version: string | null) =>
        antigravitySupportsCodeMode({
          delivery: Effect.succeed(delivery),
          version: Effect.succeed(version),
          withdrawals,
        });
      assert.isFalse(yield* supported("session", "1.2.3"));
      assert.isTrue(yield* supported("plugin", "1.2.3"));
      // The run_code entry withdraws under the snapshot's version when agy skips a request.
      yield* withdrawals.withdraw({ driver: "antigravity", version: "1.2.3", reason: "test" });
      assert.isFalse(yield* supported("plugin", "1.2.3"));
      assert.isTrue(yield* supported("plugin", "1.2.4"));
      yield* withdrawals.withdraw({ driver: "antigravity", version: "unknown", reason: "test" });
      assert.isFalse(yield* supported("plugin", null));
    }).pipe(Effect.provide(layer)),
  );
});
