// oxlint-disable effecttsgo/node-builtin-import -- Seed a local recording for the dev Replay agent.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { ONICODE_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./onicode.ts";

const answer = "Let me be clear: no files were changed, and the original data is intact.";
const followUp =
  "I also checked the backup schedule. It runs each night after the reporting job finishes, and the dashboard lists the last seven successful runs. The latest backup finished this morning. If you need older copies, they are listed separately in the archive.";

const textUpdate = (sessionUpdate: string, text: string) => ({
  type: "emit_inbound",
  frame: {
    kind: "notification",
    method: "session/update",
    params: {
      sessionId: "<session-id>",
      update: { sessionUpdate, content: { type: "text", text } },
    },
  },
});

const transcript = [
  { type: "expect_outbound", frame: { kind: "request", method: "session/prompt" } },
  textUpdate("agent_message_chunk", answer),
  textUpdate("agent_thought_chunk", "Add the requested details on the backup schedule."),
  textUpdate("agent_message_chunk", followUp),
  {
    type: "emit_inbound",
    frame: { kind: "response", method: "session/prompt", result: { stopReason: "end_turn" } },
  },
]
  .map((entry) => JSON.stringify(entry))
  .join("\n");

test(
  "An ACP answer still shows after the agent continues and the turn collapses",
  WEB,
  async ({ onicode, app, screen }) => {
    const replayAgent = await NodeFSP.readFile(
      new URL("../../apps/server/scripts/dev-replay-agent.ts", import.meta.url),
      "utf8",
    );
    const project = await onicode.project("demo", {
      "replay/dev-replay-agent.ts": replayAgent,
      "replay/dev-replay/showcase_transcript.ndjson": transcript,
    });
    const instanceId = ProviderInstanceId.make("scenario-short-answer-agent");
    const removeProvider = () =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(ONICODE_HOME, app.baseUrl ?? "");
          yield* client["server.updateSettings"]({
            patch: {},
            providerInstanceMutation: { operation: "remove", instanceId },
          });
        }).pipe(Effect.scoped, Effect.ignore),
      );
    try {
      await runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(ONICODE_HOME, app.baseUrl ?? "");
          yield* client["server.updateSettings"]({
            patch: {},
            providerInstanceMutation: {
              operation: "upsert",
              instanceId,
              instance: {
                driver: ProviderDriverKind.make("acpRegistry"),
                displayName: "Short answer fixture",
                enabled: true,
                config: {
                  source: "local",
                  commandPath: process.execPath,
                  commandArgs: [NodePath.join(project, "replay/dev-replay-agent.ts")],
                },
              },
            },
          });
          yield* client.subscribeServerConfig({}).pipe(
            Stream.filter((event) => {
              const providers =
                event.type === "snapshot"
                  ? event.config.providers
                  : event.type === "providerStatuses"
                    ? event.payload.providers
                    : [];
              return providers.some(
                (provider) =>
                  provider.instanceId === instanceId &&
                  provider.models.some((model) => model.slug === "showcase"),
              );
            }),
            Stream.runHead,
          );
        }).pipe(Effect.scoped, Effect.timeout("30 seconds")),
      );
      const { cli } = makeState(ONICODE_HOME);
      const started = await runPromise(
        cli([
          "thread",
          "start",
          project,
          "Were any files changed? Also check the backup schedule.",
          "--title",
          "File integrity and backups",
          "--provider",
          instanceId,
          "--model",
          "showcase",
          "--wait",
          "--json",
        ]),
      );
      const { threadId } = JSON.parse(started.stdout) as { threadId: string };
      await onicode.open({ threadId });

      await screen.getByText(followUp, { exact: true }).waitFor();
      const fold = screen.getByRole("button", /^Worked/);
      await fold.tap();
      const firstAnswer = screen.getByText(answer, { exact: true });
      await firstAnswer.waitFor();
      await fold.tap();
      await expect(fold).toHaveAttribute("aria-expanded", "false");

      await app.screenshot("collapsed-turn");
      await expect(firstAnswer).toBeVisible();
    } finally {
      await removeProvider();
    }
  },
);
