import { CommandId, ThreadId } from "@onicode/contracts/baseSchemas";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

import { ONICODE_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./onicode.ts";

const decodeStarted = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ threadId: Schema.String })),
);

test(
  "A queued message shows its @-file mention by name, not as a raw link",
  WEB,
  async ({ onicode, app, screen, browser }) => {
    const project = await onicode.project("demo", { "src/foo.ts": "export {};\n" });
    const { cli } = makeState(ONICODE_HOME);
    // bench-stream runs for minutes without a pending approval (which composer send declines),
    // keeping the turn active deterministically while the follow-up sits in the queue.
    const started = await runPromise(
      cli([
        "thread",
        "start",
        project,
        "Keep working",
        "--title",
        "Long work",
        "--provider",
        "devReplay",
        "--model",
        "bench-stream",
        "--json",
      ]),
    );
    const { threadId } = await runPromise(decodeStarted(started.stdout));
    try {
      await onicode.open({ threadId });
      await screen.getByText("Working for", { exact: false }).waitFor();

      const composer = screen.getByRole("textbox");
      await composer.pressSequentially("Review @foo");
      await screen.getByRole("option", "foo.ts", { exact: false }).tap();
      await expect(composer).toContainText("foo.ts");
      // Enter steers by default; the alternate send queues.
      await browser.keyboard.press("ControlOrMeta+Enter");

      const queued = screen.getByRole("listitem", "Queued message 1 of 1, not sent");
      await expect(queued).toContainText("Review foo.ts");
      await app.screenshot("queued-row");
    } finally {
      // Stop the long stream so background replay frames do not leak into later scenarios.
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(ONICODE_HOME, app.baseUrl ?? "");
          yield* client["orchestration.dispatchCommand"]({
            type: "thread.stop",
            commandId: CommandId.make(`stop-${threadId}`),
            threadId: ThreadId.make(threadId),
          });
        }).pipe(Effect.scoped, Effect.ignore),
      );
    }
  },
);
