// oxlint-disable effecttsgo/node-builtin-import -- Seed a local recording for the dev Replay agent.
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import { ProviderDriverKind, ProviderInstanceId } from "@onicode/contracts/providerInstance";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";

import { ONICODE_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./onicode.ts";

const recording = [
  { type: "expect_outbound", frame: { kind: "request", method: "session/prompt" } },
  {
    type: "emit_inbound",
    frame: {
      kind: "request",
      method: "elicitation/create",
      params: {
        sessionId: "demo-session",
        mode: "form",
        message: "Choose where to run the tests.",
        requestedSchema: {
          type: "object",
          properties: {
            targets: {
              type: "array",
              title: "Test targets",
              description: "Choose at least two targets.",
              items: { type: "string", enum: ["Web", "Desktop", "Mobile"] },
              minItems: 2,
            },
          },
          required: ["targets"],
        },
      },
    },
  },
  {
    type: "emit_inbound",
    frame: { kind: "response", method: "session/prompt", result: { stopReason: "end_turn" } },
  },
]
  .map((entry) => JSON.stringify(entry))
  .join("\n");

test(
  "An ACP question requires the requested number of choices",
  WEB,
  async ({ onicode, app, screen }) => {
    const replayAgent = await NodeFSP.readFile(
      new URL("../../apps/server/scripts/dev-replay-agent.ts", import.meta.url),
      "utf8",
    );
    const project = await onicode.project("Test targets demo", {
      "replay/dev-replay-agent.ts": replayAgent,
      "replay/dev-replay/showcase_transcript.ndjson": recording,
    });
    const instanceId = ProviderInstanceId.make("scenario-choice-agent");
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
                displayName: "Choice fixture",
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
        cli(
          [
            "thread",
            "start",
            project,
            "Ask me where to run the tests.",
            "--title",
            "Choose test targets",
            "--provider",
            instanceId,
            "--model",
            "showcase",
            "--wait",
            "--json",
          ],
          [2],
        ),
      );
      const { threadId } = JSON.parse(started.stdout) as { threadId: string };
      await onicode.open({ threadId });

      const web = screen.getByRole("button", { name: /^Web\b/ });
      const submit = screen.getByRole("button", { name: "Submit", exact: true });
      await web.tap();
      await expect(web).toHaveAttribute("aria-pressed", "true");
      await app.screenshot("one-of-two-required-targets");
      await expect(submit).toBeDisabled();
      await screen.getByRole("button", { name: /^Mobile\b/ }).tap();
      await expect(submit).toBeEnabled();
    } finally {
      await removeProvider();
    }
  },
);
